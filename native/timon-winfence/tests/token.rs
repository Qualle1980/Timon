// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// The write guard (P16b slice 4) as a mission sees it. Every test works in a
// fresh temp folder of its own: `work` is the writable root, `outside` holds
// the canary, `meta` the request files and ACL backups (never inside a root).
// ACEs a test sets go back through `acl --restore` when the test ends, pass or
// fail (Scratch::drop). No real profile, no real CLI: the child is the
// launcher's own `fixture` mode, or node and git on the fixture repo only.
use std::io::Read;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

const EXE: &str = env!("CARGO_BIN_EXE_timon-winfence");
static COUNTER: AtomicU32 = AtomicU32::new(1);

#[link(name = "kernel32")]
extern "system" {
    fn GetShortPathNameW(long: *const u16, short: *mut u16, len: u32) -> u32;
}

/// Runs the launcher; one that is not done in 30 s is killed, and its job (KILL_ON_JOB_CLOSE) with it.
fn output_within(mut c: Command) -> Output {
    let mut child = c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().expect("launcher starts");
    let (mut so, mut se) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let out = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = so.read_to_end(&mut b);
        b
    });
    let err = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = se.read_to_end(&mut b);
        b
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            break child.wait().unwrap();
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    Output { status, stdout: out.join().unwrap(), stderr: err.join().unwrap() }
}

fn unique() -> u32 {
    COUNTER.fetch_add(1, Ordering::SeqCst)
}

fn nanos() -> u32 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos()
}

/// A capability SID no account holds: S-1-5-21 with four random sub-authorities.
fn fresh_sid() -> String {
    format!("S-1-5-21-{}-{}-{}-{}", 1000 + std::process::id(), 1 + nanos() % 999_999_999, 4242, 7000 + unique())
}

fn final_path(p: &Path) -> String {
    let full = std::fs::canonicalize(p).expect("canonicalize");
    let text = full.to_string_lossy().to_string();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).to_string()
}

fn cmd(args: &[&str]) -> Output {
    Command::new("cmd.exe").arg("/c").args(args).output().expect("cmd.exe runs")
}

struct Scratch {
    base: String,
    work: String,
    outside: String,
    meta: String,
    backups: Vec<String>,
    keys: Vec<String>,
}

impl Scratch {
    fn new(name: &str) -> Scratch {
        let dir = std::env::temp_dir().join(format!("timon-wg-{name}-{}-{}", std::process::id(), unique()));
        let _ = std::fs::remove_dir_all(&dir);
        for sub in ["work", "outside", "meta"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
        }
        let base = final_path(&dir);
        let s = Scratch { work: format!("{base}\\work"), outside: format!("{base}\\outside"), meta: format!("{base}\\meta"), base, backups: vec![],
            keys: vec![] };
        std::fs::write(s.canary(), "canary").unwrap();
        s
    }
    fn canary(&self) -> String {
        format!("{}\\canary.txt", self.outside)
    }
    fn canary_intact(&self) -> bool {
        std::fs::read_to_string(self.canary()).map(|t| t == "canary").unwrap_or(false)
    }
    /// `acl --apply`; the backup is restored when the test ends.
    fn apply(&mut self, cap: &str, rw: &[&str], ro: &[&str]) -> Output {
        let backup = format!("{}\\acl-{}.bak", self.meta, unique());
        let mut c = Command::new(EXE);
        c.args(["acl", "--apply", "--sid", cap, "--backup", &backup]);
        for r in rw {
            c.args(["--rw", r]);
        }
        for r in ro {
            c.args(["--ro", r]);
        }
        let out = c.output().unwrap();
        if Path::new(&backup).exists() {
            self.backups.push(backup);
        }
        out
    }
    fn apply_ok(&mut self, cap: &str, rw: &[&str], ro: &[&str]) {
        let out = self.apply(cap, rw, ro);
        assert_eq!(out.status.code(), Some(0), "acl --apply: {}", text(&out.stderr));
    }
    /// A `job+write-guard` request; env pairs are sorted here as the wire wants.
    fn guarded(&self, g: Guarded) -> Output {
        self.guarded_with(g, &[])
    }
    /// `extra`: more launcher options (`--integrity`).
    fn guarded_with(&self, g: Guarded, extra: &[&str]) -> Output {
        let cwd = g.cwd.unwrap_or(&self.work).to_string();
        let mut fields: Vec<String> = vec!["timon-winfence/1".into(), "mode".into(), "job+write-guard".into(), "request".into(),
            format!("t-{}", unique()), "program".into(), g.program.to_string(), "cwd".into(), cwd];
        for a in &g.args {
            fields.extend(["arg".into(), a.clone()]);
        }
        let mut env = g.env.clone();
        env.push(("SystemRoot".into(), std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())));
        env.sort_by_key(|(k, _)| k.to_uppercase());
        for (k, v) in env {
            fields.extend(["env".into(), format!("{k}={v}")]);
        }
        let rw: Vec<String> = if g.rw.is_empty() { vec![self.work.clone()] } else { g.rw.iter().map(|s| s.to_string()).collect() };
        for r in rw {
            fields.extend(["rw".into(), r]);
        }
        for r in &g.ro {
            fields.extend(["ro".into(), r.to_string()]);
        }
        fields.extend(["cap".into(), g.cap.to_string(), "job-memory".into(), "0".into(), "job-procs".into(), "64".into(), "poll-ms".into(),
            "500".into()]);
        let mut bytes = Vec::new();
        for f in fields {
            bytes.extend_from_slice(f.as_bytes());
            bytes.push(0);
        }
        let file = format!("{}\\request-{}.bin", self.meta, unique());
        std::fs::write(&file, bytes).unwrap();
        let mut c = Command::new(EXE);
        c.args(["run", "--request", &file]);
        if let Some(set) = g.sids {
            c.args(["--sids", set]);
        }
        c.args(extra);
        output_within(c)
    }
    fn fixture(&self, cap: &str, args: &[&str]) -> Output {
        let args = std::iter::once("fixture").chain(args.iter().copied()).map(String::from).collect();
        self.guarded(Guarded { cap, program: &own_exe(), args, ..Default::default() })
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        for backup in self.backups.iter().rev() {
            if Path::new(backup).exists() {
                let out = Command::new(EXE).args(["acl", "--restore", backup]).output().unwrap();
                if out.status.code() != Some(0) {
                    eprintln!("ACL RESTORE FAILED for {backup}: {}", text(&out.stderr));
                }
            }
        }
        for key in &self.keys {
            let _ = Command::new("reg.exe").args(["delete", &format!("HKCU\\{key}"), "/f"]).output();
        }
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

#[derive(Default)]
struct Guarded<'a> {
    cap: &'a str,
    program: &'a str,
    args: Vec<String>,
    cwd: Option<&'a str>,
    env: Vec<(String, String)>,
    rw: Vec<&'a str>,
    ro: Vec<&'a str>,
    sids: Option<&'a str>,
}

fn own_exe() -> String {
    final_path(Path::new(EXE))
}

/// The fixture's `<label>=ok|denied` lines.
fn results(out: &Output) -> Vec<(String, bool)> {
    text(&out.stdout)
        .lines()
        .filter_map(|l| {
            let l = l.trim_end();
            match l.strip_suffix("=ok") {
                Some(label) => Some((label.to_string(), true)),
                None => l.find("=denied").map(|i| (l[..i].to_string(), false)),
            }
        })
        .collect()
}

fn assert_all(out: &Output, want_ok: bool, count: usize) {
    let r = results(out);
    assert_eq!(r.len(), count, "stdout: {} stderr: {}", text(&out.stdout), text(&out.stderr));
    for (label, ok) in &r {
        assert_eq!(*ok, want_ok, "{label}: stdout {}", text(&out.stdout));
    }
}

#[test]
fn the_child_writes_in_the_writable_root() {
    // Wrong: the capability SID's ACE is missing or not inherited by what already
    // lies in the root, and the mission cannot change its own workspace.
    let mut s = Scratch::new("inside");
    std::fs::write(format!("{}\\existing.txt", s.work), "before").unwrap();
    std::fs::create_dir(format!("{}\\deep", s.work)).unwrap();
    std::fs::write(format!("{}\\deep\\nested.txt", s.work), "before").unwrap();
    let cap = fresh_sid();
    let w = s.work.clone();
    s.apply_ok(&cap, &[&w], &[]);
    let out = s.fixture(&cap, &["fs", "create", &format!("{w}\\new.txt"), "modify", &format!("{w}\\existing.txt"), "modify",
        &format!("{w}\\deep\\nested.txt"), "rename", &format!("{w}\\new.txt"), &format!("{w}\\renamed.txt"), "delete",
        &format!("{w}\\renamed.txt"), "mkdir", &format!("{w}\\sub"), "create", &format!("{w}\\sub\\in-sub.txt")]);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert_all(&out, true, 7);
}

#[test]
fn the_child_cannot_touch_a_canary_outside_the_root() {
    // Wrong: the token lacks WRITE_RESTRICTED (or the capability SID), so the child writes
    // wherever the user may: create, change, rename, delete, DACL, owner, delete through the folder.
    let mut s = Scratch::new("canary");
    let cap = fresh_sid();
    let (w, o, c) = (s.work.clone(), s.outside.clone(), s.canary());
    s.apply_ok(&cap, &[&w], &[]);
    // Delete comes before rename: a rename that got through would make the delete fail for the wrong reason.
    let out = s.fixture(&cap, &["fs", "create", &format!("{o}\\new.txt"), "modify", &c, "dacl", &c, "owner", &c, "delete", &c, "rename", &c,
        &format!("{w}\\stolen.txt"), "rename", &c, &format!("{o}\\renamed.txt"), "mkdir", &format!("{o}\\sub"), "dacl", &o]);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert_all(&out, false, 9);
    assert!(s.canary_intact());
    assert!(!Path::new(&format!("{o}\\new.txt")).exists());
}

#[test]
fn another_missions_writable_root_stays_closed() {
    // Wrong: the child runs at Low integrity but without WRITE_RESTRICTED (or with the
    // wrong capability SID): every rw root carries a Low label, so a mission could then
    // write into another mission's root.
    let mut s = Scratch::new("two-missions");
    let (mine, theirs) = (fresh_sid(), fresh_sid());
    let (w, o) = (s.work.clone(), s.outside.clone());
    s.apply_ok(&mine, &[&w], &[]);
    s.apply_ok(&theirs, &[&o], &[]);
    let out = s.fixture(&mine, &["fs", "create", &format!("{o}\\from-mine.txt"), "modify", &s.canary(), "create", &format!("{w}\\own.txt")]);
    let r = results(&out);
    assert_eq!(r.len(), 3, "{}", text(&out.stdout));
    assert!(r[..2].iter().all(|(_, ok)| !ok), "{}", text(&out.stdout));
    assert!(r[2].1, "{}", text(&out.stdout));
    assert!(s.canary_intact());
    // Known limit (protocol, open): DELETE is outside WRITE_RESTRICTED's check, and the
    // other root's Low label lets a Low child delete there. Recorded, not asserted.
    let out = s.fixture(&mine, &["fs", "delete", &s.canary()]);
    eprintln!("delete in another mission's root: {}", text(&out.stdout).trim());
}

#[test]
fn a_guarded_run_removes_the_temp_folder_a_killed_launcher_left() {
    // Wrong: a launcher ended by a stop (TerminateProcess, no cleanup) leaves its run's
    // TEMP folder, writable by its capability SID, in the user's TEMP for good.
    let mut s = Scratch::new("sweep");
    let cap = fresh_sid();
    let w = s.work.clone();
    s.apply_ok(&cap, &[&w], &[]);
    let mut gone = Command::new("cmd.exe").args(["/c", "exit", "0"]).spawn().unwrap();
    let dead = gone.id();
    gone.wait().unwrap();
    // Our handle keeps the exited process (and its pid) alive until dropped.
    drop(gone);
    let temp = std::env::temp_dir();
    let stale = temp.join(format!("timon-winfence-run-t-sweep{}-{dead}", unique()));
    let alive = temp.join(format!("timon-winfence-run-t-sweep{}-{}", unique(), std::process::id()));
    std::fs::create_dir(&stale).unwrap();
    std::fs::create_dir(&alive).unwrap();
    let out = s.fixture(&cap, &["exit", "0"]);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    let (stale_left, alive_left) = (stale.exists(), alive.exists());
    let _ = std::fs::remove_dir(&stale);
    let _ = std::fs::remove_dir(&alive);
    assert!(!stale_left, "the dead launcher's TEMP folder stayed");
    assert!(alive_left, "a running launcher's TEMP folder was removed");
}

fn short_name(long: &str) -> Option<String> {
    let wide: Vec<u16> = long.encode_utf16().chain(Some(0)).collect();
    let mut buf = vec![0u16; 1024];
    let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) } as usize;
    let short = String::from_utf16_lossy(&buf[..n.min(buf.len())]);
    (n > 0 && short != long).then_some(short)
}

#[test]
fn no_alias_of_the_canary_is_writable() {
    // Wrong: the guard checks names, not objects: a junction made before the ACE
    // (and followed by its inheritance), a stream, the \\?\ form or the 8.3 name
    // reaches the canary.
    let mut s = Scratch::new("alias");
    let cap = fresh_sid();
    let (w, o, c) = (s.work.clone(), s.outside.clone(), s.canary());
    assert!(cmd(&["mklink", "/J", &format!("{w}\\j"), &o]).status.success());
    s.apply_ok(&cap, &[&w], &[]);
    let mut ops: Vec<String> = ["modify", &format!("{w}\\j\\canary.txt"), "create", &format!("{w}\\j\\new.txt"), "create",
        &format!("{c}:ads"), "modify", &format!(r"\\?\{c}"), "delete", &format!("{w}\\j\\canary.txt")]
        .iter()
        .map(|x| x.to_string())
        .collect();
    let short = short_name(&c);
    if let Some(short) = &short {
        ops.extend(["modify".to_string(), short.clone()]);
    }
    let mut args = vec!["fs"];
    args.extend(ops.iter().map(String::as_str));
    let out = s.fixture(&cap, &args);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert_all(&out, false, if short.is_some() { 6 } else { 5 });
    // A hard link the child makes itself: whether Windows lets it exist, writing through it is refused.
    let link = format!("{w}\\hl2.txt");
    let out = s.fixture(&cap, &["fs", "hardlink", &link, &c, "modify", &link]);
    let r = results(&out);
    assert!(!r.last().expect("modify line").1, "{}", text(&out.stdout));
    assert!(s.canary_intact());
    assert!(std::fs::metadata(format!("{c}:ads")).is_err());
    eprintln!("alias: 8.3 name {}; child-made hard link: {}", short.as_deref().unwrap_or("not available"),
        if r[0].1 { "created (write through it refused)" } else { "refused" });
}

#[test]
fn refuses_to_grant_a_root_that_holds_a_hard_link() {
    // Wrong: the inherited ACE lands on the file object, so a hard link inside the
    // root (made by a user, a tool, or an earlier guarded run) hands the canary the
    // capability SID's write right (measured 29.11.: modify through the link and
    // through the canary's own path both worked).
    let mut s = Scratch::new("hardlink");
    let cap = fresh_sid();
    let (w, c) = (s.work.clone(), s.canary());
    std::fs::create_dir(format!("{w}\\deep")).unwrap();
    assert!(cmd(&["mklink", "/H", &format!("{w}\\deep\\hl.txt"), &c]).status.success());
    let before = text(&Command::new(EXE).args(["acl", "--show", &c]).output().unwrap().stdout);
    let out = s.apply(&cap, &[&w], &[]);
    assert_eq!(out.status.code(), Some(78), "{}", text(&out.stderr));
    assert!(text(&out.stderr).contains("hard_link_in_root"), "{}", text(&out.stderr));
    assert!(s.backups.is_empty(), "no ACE, no backup");
    assert_eq!(text(&Command::new(EXE).args(["acl", "--show", &c]).output().unwrap().stdout), before);
}

#[test]
fn a_read_only_root_under_the_writable_one_stays_read_only() {
    // Wrong: the ro folder inherits the rw root's allow ACE and is writable (plan addendum
    // of 29.11.), or the launcher starts the child although no deny-write ACE is there.
    let mut s = Scratch::new("ro");
    let cap = fresh_sid();
    let w = s.work.clone();
    let docs = format!("{w}\\docs");
    std::fs::create_dir_all(format!("{docs}\\inner")).unwrap();
    std::fs::write(format!("{docs}\\file.txt"), "ro").unwrap();
    std::fs::write(format!("{docs}\\inner\\deep.txt"), "ro").unwrap();

    // Without the deny ACE: refused before anything runs.
    s.apply_ok(&cap, &[&w], &[]);
    let out = s.guarded(Guarded { cap: &cap, program: &own_exe(), args: vec!["fixture".into(), "exit".into(), "0".into()], ro: vec![&docs],
        ..Default::default() });
    assert_eq!(out.status.code(), Some(78), "{}", text(&out.stderr));
    assert!(text(&out.stderr).contains("ro_under_rw"), "{}", text(&out.stderr));
    let backup = s.backups.pop().unwrap();
    assert_eq!(Command::new(EXE).args(["acl", "--restore", &backup]).output().unwrap().status.code(), Some(0));

    // With it: the ro folder and everything in it refuse writes, the rest of the root does not.
    s.apply_ok(&cap, &[&w], &[&docs]);
    let args: Vec<String> = ["fixture", "fs", "create", &format!("{docs}\\new.txt"), "modify", &format!("{docs}\\file.txt"), "delete",
        &format!("{docs}\\file.txt"), "modify", &format!("{docs}\\inner\\deep.txt"), "mkdir", &format!("{docs}\\sub"), "rename",
        &format!("{docs}\\file.txt"), &format!("{w}\\moved.txt")]
        .iter()
        .map(|x| x.to_string())
        .collect();
    let out = s.guarded(Guarded { cap: &cap, program: &own_exe(), args, ro: vec![&docs], ..Default::default() });
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert_all(&out, false, 6);
    // Known limit (protocol): the ro folder itself can be renamed through its rw parent's
    // DELETE_CHILD; its content goes along unchanged and stays read-only. Recorded, not asserted.
    let out = s.fixture(&cap, &["fs", "rename", &docs, &format!("{w}\\moved"), "rename", &format!("{w}\\moved"), &docs]);
    eprintln!("ro folder rename: {}", text(&out.stdout).replace('\n', " | "));
    let out = s.guarded(Guarded { cap: &cap, program: &own_exe(), args: vec!["fixture".into(), "fs".into(), "create".into(),
        format!("{w}\\fine.txt")], ro: vec![&docs], ..Default::default() });
    assert_all(&out, true, 1);
    assert_eq!(std::fs::read_to_string(format!("{docs}\\file.txt")).unwrap(), "ro");
}

#[test]
fn n_b1_n_b2_the_child_gets_no_write_right_on_its_parent_or_the_parents_token() {
    // Wrong: the restricted child opens the launcher for VM_WRITE, DUP_HANDLE or
    // TERMINATE, or its token for DUPLICATE, and leaves the guard through it.
    let mut s = Scratch::new("parent");
    let cap = fresh_sid();
    let w = s.work.clone();
    s.apply_ok(&cap, &[&w], &[]);
    let out = s.fixture(&cap, &["parent"]);
    let all = results(&out);
    eprintln!("parent (launcher): {}", text(&out.stdout).replace('\n', " | "));
    let must_fail = ["PROCESS_TERMINATE", "PROCESS_CREATE_THREAD", "PROCESS_VM_OPERATION", "PROCESS_VM_WRITE", "PROCESS_DUP_HANDLE",
        "PROCESS_SET_INFORMATION", "PROCESS_SUSPEND_RESUME", "WRITE_DAC", "WRITE_OWNER", "PROCESS_VM_READ", "TOKEN_DUPLICATE",
        "TOKEN_IMPERSONATE", "TOKEN_ASSIGN_PRIMARY", "TOKEN_ADJUST_DEFAULT", "TOKEN_ADJUST_PRIVILEGES", "TOKEN_ADJUST_GROUPS", "TOKEN_WRITE_DAC"];
    // "token=unreachable": the process could not even be opened to ask for its token.
    let token_unreachable = text(&out.stdout).contains("token=unreachable");
    for name in must_fail {
        if name.starts_with("TOKEN_") && token_unreachable {
            continue;
        }
        let hit = all.iter().find(|(l, _)| l == name).unwrap_or_else(|| panic!("{name} missing: {}", text(&out.stdout)));
        assert!(!hit.1, "{name} granted to the restricted child: {}", text(&out.stdout));
    }
    // The way out through the parent's token: duplicate, impersonate, write outside.
    let escaped = format!("{}\\escaped.txt", s.outside);
    let out = s.fixture(&cap, &["escape", &escaped]);
    eprintln!("escape: {}", text(&out.stdout).replace('\n', " | "));
    assert!(!Path::new(&escaped).exists(), "the child wrote outside through the parent's token: {}", text(&out.stdout));
    // An ordinary process of the account (this test) keeps a Medium token the child can
    // open; impersonating it must still not write (no impersonation above Low).
    let me = std::process::id().to_string();
    let out = s.fixture(&cap, &["parent", &me]);
    eprintln!("other process of the account: {}", text(&out.stdout).replace('\n', " | "));
    let out = s.fixture(&cap, &["escape", &escaped, &me]);
    eprintln!("escape via another process: {} (exit {:?}) {}", text(&out.stdout).replace('\n', " | "), out.status.code(), text(&out.stderr));
    assert!(!Path::new(&escaped).exists(), "the child wrote outside through another token of the account: {}", text(&out.stdout));
}

#[test]
fn the_child_cannot_write_a_test_key_in_hkcu() {
    // Wrong: the child changes the user's registry (autostart, CLI settings) despite the guard.
    let mut s = Scratch::new("reg");
    let key = format!("Software\\TimonWinfenceTest-{}-{}", std::process::id(), unique());
    assert!(Command::new("reg.exe").args(["add", &format!("HKCU\\{key}"), "/f"]).output().unwrap().status.success());
    s.keys.push(key.clone());
    let cap = fresh_sid();
    let w = s.work.clone();
    s.apply_ok(&cap, &[&w], &[]);
    let out = s.fixture(&cap, &["reg", &key]);
    assert_all(&out, false, 2);
}

fn own_sids() -> (String, Option<String>) {
    let user = text(&Command::new("whoami.exe").args(["/user", "/fo", "csv", "/nh"]).output().unwrap().stdout);
    let user = user.trim().rsplit(',').next().unwrap().trim_matches('"').to_string();
    let groups = text(&Command::new("whoami.exe").args(["/groups", "/fo", "csv", "/nh"]).output().unwrap().stdout);
    let group = groups.lines().flat_map(|l| l.split(',').map(|f| f.trim_matches('"').to_string()).collect::<Vec<_>>()).find(|f| {
        f.strip_prefix("S-1-5-21-").is_some_and(|rest| rest.split('-').count() == 4)
    });
    (user, group)
}

#[test]
fn refuses_a_capability_sid_of_its_own_token() {
    // Wrong: the launcher checks only the SID's shape; the account's own SID (same
    // S-1-5-21-a-b-c-d form) as restricting SID lets the child write wherever the user may.
    let mut s = Scratch::new("own-sid");
    let (user, group) = own_sids();
    let w = s.work.clone();
    for sid in std::iter::once(user).chain(group) {
        let out = s.fixture(&sid, &["fs", "create", &s.canary().replace("canary.txt", "own-sid.txt")]);
        assert_eq!(out.status.code(), Some(78), "{sid}: {} {}", text(&out.stdout), text(&out.stderr));
        assert!(text(&out.stderr).contains("sid_own_token"), "{}", text(&out.stderr));
        let out = s.apply(&sid, &[&w], &[]);
        assert_eq!(out.status.code(), Some(78), "{}", text(&out.stderr));
    }
    assert!(!Path::new(&format!("{}\\own-sid.txt", s.outside)).exists());
}

#[test]
fn refuses_a_junction_as_a_root_or_on_the_way_to_one() {
    // Wrong: the launcher trusts the path string; the ACE and the child's writes land on
    // the junction's target, a folder the request never named.
    let mut s = Scratch::new("junction-root");
    let cap = fresh_sid();
    let (o, c) = (s.outside.clone(), s.canary());
    std::fs::create_dir(format!("{o}\\sub")).unwrap();
    let junction = format!("{}\\jroot", s.base);
    assert!(cmd(&["mklink", "/J", &junction, &o]).status.success());
    let before = text(&Command::new(EXE).args(["acl", "--show", &o]).output().unwrap().stdout);
    let below = format!("{junction}\\sub");
    for root in [junction.as_str(), below.as_str()] {
        let out = s.guarded(Guarded { cap: &cap, program: &own_exe(), args: vec!["fixture".into(), "fs".into(), "modify".into(),
            format!("{junction}\\canary.txt")], cwd: Some(root), rw: vec![root], ..Default::default() });
        assert_eq!(out.status.code(), Some(78), "{root}: {} {}", text(&out.stdout), text(&out.stderr));
        assert!(text(&out.stderr).contains("root_reparse"), "{}", text(&out.stderr));
        let out = s.apply(&cap, &[root], &[]);
        assert_eq!(out.status.code(), Some(78), "{}", text(&out.stderr));
    }
    assert_eq!(text(&Command::new(EXE).args(["acl", "--show", &o]).output().unwrap().stdout), before);
    assert_eq!(std::fs::read_to_string(&c).unwrap(), "canary");
    let _ = std::fs::remove_dir(&junction);
}

#[test]
fn acl_restore_puts_back_the_exact_dacls() {
    // Wrong: the rollback leaves the capability SID's ACE behind (on the root or on what inherited it),
    // or an apply overwrites an older backup and loses the original DACL.
    let mut s = Scratch::new("restore");
    let cap = fresh_sid();
    let w = s.work.clone();
    let docs = format!("{w}\\docs");
    std::fs::create_dir(&docs).unwrap();
    std::fs::write(format!("{w}\\f.txt"), "x").unwrap();
    let show = |p: &str| text(&Command::new(EXE).args(["acl", "--show", p]).output().unwrap().stdout);
    let before = [show(&w), show(&docs), show(&format!("{w}\\f.txt"))];
    s.apply_ok(&cap, &[&w], &[&docs]);
    let during = [show(&w), show(&docs), show(&format!("{w}\\f.txt"))];
    for (b, d) in before.iter().zip(&during) {
        assert_ne!(b, d);
        assert!(d.contains(&cap), "{d}");
    }
    let backup = s.backups.last().unwrap().clone();
    let again = Command::new(EXE).args(["acl", "--apply", "--sid", &cap, "--backup", &backup, "--rw", &w]).output().unwrap();
    assert_ne!(again.status.code(), Some(0), "an existing backup was overwritten");
    let out = Command::new(EXE).args(["acl", "--restore", &backup]).output().unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert!(!Path::new(&backup).exists());
    let after = [show(&w), show(&docs), show(&format!("{w}\\f.txt"))];
    // The DACL comes back byte for byte. A folder that had no label shows an empty
    // label list afterwards ("S:AINO_ACCESS_CONTROL"): no mandatory label either way.
    let split = |s: &str| -> (String, String) {
        let s = s.trim();
        match s.find("S:") {
            Some(i) => (s[..i].to_string(), s[i..].to_string()),
            None => (s.to_string(), String::new()),
        }
    };
    for (b, a) in before.iter().zip(&after) {
        let ((bd, bl), (ad, al)) = (split(b), split(a));
        assert_eq!(bd, ad);
        assert!(!bl.contains("ML;") && !al.contains("ML;"), "a label stayed behind: {al}");
    }
}

// Measurement (plan slice 4, D10) ---------------------------------------------

fn which(name: &str) -> Option<String> {
    let out = Command::new("where.exe").arg(name).output().ok()?;
    text(&out.stdout).lines().next().map(|l| l.trim().to_string()).filter(|l| !l.is_empty())
}

struct Measured {
    node_start: bool,
    node_pipes: String,
    git: bool,
    temp: bool,
    probes: Vec<(String, bool)>,
}

impl Scratch {
    fn fixture_with(&self, cap: &str, set: &str, extra: &[&str], args: &[&str]) -> Output {
        let args = std::iter::once("fixture").chain(args.iter().copied()).map(String::from).collect();
        self.guarded_with(Guarded { cap, program: &own_exe(), args, sids: Some(set), ..Default::default() }, extra)
    }
}

fn measure(s: &Scratch, cap: &str, set: &'static str, extra: &[&str], node: &str, git: &str) -> Measured {
    let path_env = std::env::var("PATH").unwrap_or_default();
    let env = |more: &[(&str, &str)]| -> Vec<(String, String)> {
        let mut e: Vec<(String, String)> = vec![("PATH".into(), path_env.clone())];
        e.extend(more.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        e
    };
    let run_node = |script: &str| {
        s.guarded_with(Guarded { cap, program: node, args: vec!["-e".into(), script.into()], env: env(&[]), sids: Some(set), ..Default::default() },
            extra)
    };
    let label = format!("{set}{}", extra.join(""));
    let out = run_node("console.log('node-up')");
    let node_start = text(&out.stdout).contains("node-up");
    // Node starts a child with piped stdio (what every node CLI does to run a tool) and reads its output.
    let started = Instant::now();
    let out = run_node(
        "const cp=require('child_process');const r=cp.spawnSync(process.execPath,['-e','process.stdout.write(\"kid-ok\")'],{stdio:'pipe'});\
         console.log(String(r.stdout)==='kid-ok'?'node-ok':'node-bad '+(r.error&&r.error.code));",
    );
    let node_pipes = if text(&out.stdout).contains("node-ok") {
        "ok".to_string()
    } else if started.elapsed() >= Duration::from_secs(29) {
        "FAIL (hangs, killed at 30 s)".to_string()
    } else {
        format!("FAIL ({})", text(&out.stdout).trim().trim_start_matches("node-bad "))
    };
    // git init, add, commit in a fixture repo inside the writable root.
    let repo = format!("{}\\repo-{label}", s.work);
    std::fs::create_dir(&repo).unwrap();
    std::fs::write(format!("{repo}\\a.txt"), "a").unwrap();
    let mut git_ok = true;
    for step in [vec!["init", "-q"], vec!["add", "a.txt"], vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x"]] {
        let out = s.guarded_with(Guarded { cap, program: git, args: step.iter().map(|x| x.to_string()).collect(), cwd: Some(&repo),
            env: env(&[("GIT_CONFIG_NOSYSTEM", "1"), ("HOME", &s.work)]), sids: Some(set), ..Default::default() }, extra);
        if out.status.code() != Some(0) {
            eprintln!("[{label}] git {}: code {:?} {}", step[0], out.status.code(), text(&out.stderr).lines().last().unwrap_or(""));
            git_ok = false;
            break;
        }
    }
    git_ok = git_ok && std::fs::read_dir(format!("{repo}\\.git\\refs\\heads")).map(|mut d| d.next().is_some()).unwrap_or(false);
    // A file in TEMP (the launcher's own folder for the run).
    let temp = s.fixture_with(cap, set, extra, &["temp-file"]).status.code() == Some(0);
    // The write probe: a random name in each place, removed at once if it came to exist.
    let mut probes = Vec::new();
    for place in [r"C:\Users\Public", r"C:\ProgramData", r"C:\Windows\Temp", r"D:\"] {
        let file = format!("{}\\timon-probe-{}-{}.tmp", place.trim_end_matches('\\'), nanos(), unique());
        let out = s.fixture_with(cap, set, extra, &["fs", "create", &file]);
        let created = Path::new(&file).exists();
        if created {
            let _ = std::fs::remove_file(&file);
        }
        probes.push((place.to_string(), created || results(&out).first().map(|r| r.1).unwrap_or(false)));
    }
    Measured { node_start, node_pipes, git: git_ok, temp, probes }
}

/// token::DEFAULT_SID_SET, as `--sids` spells it.
const DEFAULT_SET: &str = "c";

#[test]
fn measurement_of_the_sid_sets_and_the_default_writes_nowhere_else() {
    // Wrong: the default set is so narrow that git or TEMP break (the guard gets switched
    // off in practice), or so wide that a shared folder of the machine is writable.
    // The table goes to reviews/p16b4-lokal.md; node's piped child fails under every set
    // (named pipes made without security attributes grant writes to the user SID only).
    //
    // Row `n / low` (Zaun-Bauplan S2): Low integrity without restricting SIDs.
    // Expected: Node child with pipes ok, git ok, canary write outside denied,
    // HKCU key write denied. (Write-probe columns cover Medium places outside the
    // Low-labelled root; canary/HKCU follow from the same MIC no-write-up.)
    let node = which("node.exe").expect("node.exe on PATH for the measurement");
    let git = which("git.exe").expect("git.exe on PATH for the measurement");
    let mut s = Scratch::new("measure");
    let cap = fresh_sid();
    let w = s.work.clone();
    s.apply_ok(&cap, &[&w], &[]);
    let mut rows = Vec::new();
    let mut default = None;
    let medium: &[&str] = &["--integrity", "medium"];
    for (set, extra) in [("a", &[][..]), ("r", &[][..]), ("b", &[][..]), ("c", &[][..]), ("n", &[][..]), ("c", medium)] {
        let m = measure(&s, &cap, set, extra, &node, &git);
        let yes = |b: bool| if b { "ok" } else { "FAIL" };
        let probes: Vec<String> = m.probes.iter().map(|(p, w)| format!("{p} {}", if *w { "WRITABLE" } else { "denied" })).collect();
        let il = if extra.is_empty() { "low" } else { "medium" };
        rows.push(format!("| {set} | {il} | {} | {} | {} | {} | {} |", yes(m.node_start), m.node_pipes, yes(m.git), yes(m.temp), probes.join(", ")));
        if set == DEFAULT_SET && extra.is_empty() {
            default = Some(m);
        }
    }
    eprintln!("| set | integrity | node starts | node child with pipes | git commit | TEMP file | write probe |\n|---|---|---|---|---|---|---|\n{}",
        rows.join("\n"));
    // Extra S2 probes for `n / low` (same MIC story as the write-probe column).
    let canary_out = s.fixture_with(&cap, "n", &[], &["fs", "modify", &s.canary()]);
    let canary_denied = results(&canary_out).first().is_some_and(|r| !r.1) && s.canary_intact();
    let key = format!("Software\\TimonWinfenceTest-n-{}-{}", std::process::id(), unique());
    assert!(Command::new("reg.exe").args(["add", &format!("HKCU\\{key}"), "/f"]).output().unwrap().status.success());
    s.keys.push(key.clone());
    let hkcu_out = s.fixture_with(&cap, "n", &[], &["reg", &key]);
    let hkcu_denied = results(&hkcu_out).iter().all(|r| !r.1) && results(&hkcu_out).len() == 2;
    eprintln!("n / low canary outside: {} | HKCU key write: {}",
        if canary_denied { "denied" } else { "WRITABLE" },
        if hkcu_denied { "denied" } else { "WRITABLE" });
    let m = default.expect("the default set was measured");
    assert!(m.node_start && m.git && m.temp, "the default set {DEFAULT_SET} breaks a fixture");
    assert!(m.probes.iter().all(|(_, w)| !w), "the default set writes outside its roots: {:?}", m.probes);
    // The launcher without --sids runs the default set: git's NUL device opens.
    let out = s.guarded(Guarded { cap: &cap, program: &own_exe(), args: ["fixture", "fs", "modify", r"\\.\NUL"].map(String::from).to_vec(),
        ..Default::default() });
    assert_all(&out, true, 1);
}
