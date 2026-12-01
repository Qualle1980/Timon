// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// The broker and the hull (P16b slice 5) as Timon will use them, in one
// account: the broker runs as this test's own user, so the "slot" and the
// "operator" are this account unless a test names a foreign SID on purpose.
// The checks themselves are the real ones (EqualSid, the server's image,
// SHA-256 and token); only the accounts are the same.
//
// Every test works in a fresh temp folder: `broker` holds a copy of the
// launcher (the broker's executable), its policy and its state folder,
// `work` is the writable root, `meta` request files and ACL backups. A
// broker runs with --exit-when-stdin-closes and ends when the test drops
// it (its hardened DACL refuses PROCESS_TERMINATE even to this account),
// and its jobs (KILL_ON_JOB_CLOSE) with it.
//
// Not run here (need throwaway accounts, acceptance run B): N-B3, N-B5, N-J6, N-J7.
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Output, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const EXE: &str = env!("CARGO_BIN_EXE_timon-winfence");
const HEADER: &str = "timon-winfence-broker/1";
const FOREIGN_SID: &str = "S-1-5-21-1-2-3-4";
static COUNTER: AtomicU32 = AtomicU32::new(1);

fn unique() -> u32 {
    COUNTER.fetch_add(1, Ordering::SeqCst)
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).to_string()
}

fn final_path(p: &Path) -> String {
    let full = std::fs::canonicalize(p).expect("canonicalize");
    let t = full.to_string_lossy().to_string();
    t.strip_prefix(r"\\?\").unwrap_or(&t).to_string()
}

fn own_sid() -> String {
    let out = Command::new("whoami.exe").args(["/user", "/fo", "csv", "/nh"]).output().unwrap();
    let line = text(&out.stdout);
    line.trim().rsplit(',').next().unwrap().trim_matches('"').to_string()
}

fn sha256(path: &str) -> String {
    let out = Command::new("certutil.exe").args(["-hashfile", path, "SHA256"]).output().unwrap();
    let t = text(&out.stdout);
    let hex = t.lines().nth(1).unwrap().replace(' ', "").to_ascii_lowercase();
    assert_eq!(hex.len(), 64, "certutil: {t}");
    hex
}

/// A capability SID no account holds.
fn fresh_sid() -> String {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
    format!("S-1-5-21-{}-{}-4243-{}", 1000 + std::process::id(), 1 + n % 999_999_999, 7000 + unique())
}

/// Runs a command with `input` on stdin; one not done in 30 s is killed.
fn output_within(mut c: Command, input: &[u8]) -> Output {
    let mut child = c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().expect("starts");
    let mut stdin = child.stdin.take().unwrap();
    let input = input.to_vec();
    std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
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
        if let Some(s) = child.try_wait().unwrap() {
            break s;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            break child.wait().unwrap();
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    Output { status, stdout: out.join().unwrap(), stderr: err.join().unwrap() }
}

struct Scratch {
    base: String,
    broker_dir: String,
    exe: String,
    sha: String,
    policy: String,
    state: String,
    work: String,
    meta: String,
    pipe: String,
    me: String,
    backups: Vec<String>,
}

impl Scratch {
    fn new(name: &str) -> Scratch {
        let dir = std::env::temp_dir().join(format!("timon-br-{name}-{}-{}", std::process::id(), unique()));
        let _ = std::fs::remove_dir_all(&dir);
        for sub in ["broker\\state", "work", "meta"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
        }
        let base = final_path(&dir);
        let broker_dir = format!("{base}\\broker");
        let exe = format!("{broker_dir}\\timon-winfence.exe");
        std::fs::copy(EXE, &exe).unwrap();
        let sha = sha256(&exe);
        Scratch {
            policy: format!("{broker_dir}\\policy.bin"),
            state: format!("{broker_dir}\\state"),
            work: format!("{base}\\work"),
            meta: format!("{base}\\meta"),
            pipe: format!("timon-winfence-t-{}-{}", std::process::id(), unique()),
            me: own_sid(),
            base,
            broker_dir,
            exe,
            sha,
            backups: vec![],
        }
    }

    fn write_policy(&self, p: &Policy) {
        let fields = [POLICY_HEADER, "pipe", &self.pipe, "operator", p.operator.as_deref().unwrap_or(&self.me), "slot",
            p.slot.as_deref().unwrap_or(&self.me), "state", &self.state, "write-guard", if p.write_guard { "on" } else { "off" }, "sweep",
            if p.sweep { "on" } else { "off" }, "low", if p.low { "on" } else { "off" }];
        std::fs::write(&self.policy, nul_fields(&fields)).unwrap();
    }

    fn broker(&self, p: Policy) -> Broker {
        self.try_broker(p).unwrap_or_else(|out| panic!("the broker did not start: exit {:?} {}", out.0, out.1))
    }

    /// Starts the broker; Err(exit code, stderr) when it ends before it listens.
    fn try_broker(&self, p: Policy) -> Result<Broker, (Option<i32>, String)> {
        self.write_policy(&p);
        let mut child = Command::new(&self.exe)
            .args(["broker", "--policy", &self.policy, "--exit-when-stdin-closes"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = Arc::new(Mutex::new(String::new()));
        let mut se = child.stderr.take().unwrap();
        let sink = stderr.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = se.read(&mut buf) {
                if n == 0 {
                    break;
                }
                sink.lock().unwrap().push_str(&text(&buf[..n]));
            }
        });
        let (tx, rx) = mpsc::channel();
        let so = child.stdout.take().unwrap();
        std::thread::spawn(move || {
            let mut lines = BufReader::new(so).lines();
            if let Some(Ok(l)) = lines.next() {
                let _ = tx.send(l);
            }
            for _ in lines {}
        });
        let stdin = child.stdin.take();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Ok(line) = rx.recv_timeout(Duration::from_millis(50)) {
                assert!(line.starts_with(&format!("{HEADER} listening pid=")), "{line}");
                let pid = line.split("pid=").nth(1).unwrap().split(' ').next().unwrap().parse().unwrap();
                let pipe_dacl = line.split("pipe-dacl=").nth(1).unwrap_or("").to_string();
                return Ok(Broker { child, stdin, stderr, pid, pipe_dacl });
            }
            if let Some(status) = child.try_wait().unwrap() {
                std::thread::sleep(Duration::from_millis(100));
                return Err((status.code(), stderr.lock().unwrap().clone()));
            }
            assert!(Instant::now() < deadline, "the broker did not listen within 20 s");
        }
    }

    fn client_cmd(&self, op: &[&str]) -> Command {
        let mut c = Command::new(EXE);
        c.args(["client", "--pipe", &self.pipe, "--broker-exe", &self.exe, "--broker-sha256", &self.sha, "--slot", &self.me, "--broker-parent", "any"]);
        c.args(op);
        c
    }

    fn client(&self, op: &[&str]) -> Output {
        output_within(self.client_cmd(op), b"")
    }

    /// A request file for `args` (the launcher's own fixture), mode `job` unless `guard` names a capability SID.
    fn request(&self, id: &str, args: &[&str], guard: Option<&str>, rw: Option<&str>) -> String {
        self.request_mode(id, if guard.is_some() { "job+write-guard" } else { "job" }, args, guard, rw)
    }

    /// Mode `job+low` request (no capability SID).
    fn request_low(&self, id: &str, args: &[&str]) -> String {
        self.request_mode(id, "job+low", args, None, None)
    }

    fn request_mode(&self, id: &str, mode: &str, args: &[&str], guard: Option<&str>, rw: Option<&str>) -> String {
        let program = final_path(Path::new(EXE));
        let bin = program[..program.rfind('\\').unwrap()].to_string();
        let rw = rw.unwrap_or(&self.work).to_string();
        let mut fields: Vec<String> = vec!["timon-winfence/1".into(), "mode".into(), mode.into(),
            "request".into(), id.into(), "program".into(), program.clone(), "cwd".into(), rw.clone()];
        for a in std::iter::once("fixture").chain(args.iter().copied()) {
            fields.extend(["arg".into(), a.into()]);
        }
        if guard.is_some() || mode == "job+low" {
            let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
            fields.extend(["env".into(), format!("SystemRoot={root}")]);
        }
        fields.extend(["rw".into(), rw]);
        if guard.is_none() {
            fields.extend(["ro".into(), bin]);
        }
        fields.extend(["cap".into(), guard.unwrap_or("").into(), "job-memory".into(), "0".into(), "job-procs".into(), "16".into(),
            "poll-ms".into(), "500".into()]);
        let refs: Vec<&str> = fields.iter().map(String::as_str).collect();
        let file = format!("{}\\request-{}.bin", self.meta, unique());
        std::fs::write(&file, nul_fields(&refs)).unwrap();
        file
    }

    /// `acl --apply` for the write guard on `work`; restored when the test ends.
    fn grant(&mut self, cap: &str) {
        let backup = format!("{}\\acl-{}.bak", self.meta, unique());
        let out = Command::new(EXE).args(["acl", "--apply", "--sid", cap, "--backup", &backup, "--rw", &self.work]).output().unwrap();
        if Path::new(&backup).exists() {
            self.backups.push(backup);
        }
        assert_eq!(out.status.code(), Some(0), "acl --apply: {}", text(&out.stderr));
    }

    /// Polls `resolve <id>` until its state is not `running` (at most 10 s); returns the line.
    fn resolve_until_done(&self, id: &str) -> String {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let line = text(&self.client(&["resolve", id]).stdout);
            // Killed is set before the job drains; wait for empty=yes (or a non-killed finish).
            let still_holds = line.contains("state=running")
                || (line.contains("state=killed") && !line.contains("empty=yes"));
            if !still_holds || Instant::now() > deadline {
                return line;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        for backup in self.backups.iter().rev() {
            let out = Command::new(EXE).args(["acl", "--restore", backup]).output().unwrap();
            if out.status.code() != Some(0) {
                eprintln!("ACL RESTORE FAILED for {backup}: {}", text(&out.stderr));
            }
        }
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

const POLICY_HEADER: &str = "timon-winfence-policy/1";

#[derive(Default)]
struct Policy {
    operator: Option<String>,
    slot: Option<String>,
    write_guard: bool,
    sweep: bool,
    low: bool,
}

struct Broker {
    child: Child,
    stdin: Option<ChildStdin>,
    stderr: Arc<Mutex<String>>,
    pid: u32,
    pipe_dacl: String,
}

impl Broker {
    fn stderr(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }
}

impl Drop for Broker {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        eprintln!("BROKER {} DID NOT END after its stdin closed", self.pid);
    }
}

fn nul_fields(fields: &[&str]) -> Vec<u8> {
    let mut out = Vec::new();
    for f in fields {
        out.extend_from_slice(f.as_bytes());
        out.push(0);
    }
    out
}

/// A frame body as the wire spells it; `data` after a `data` field.
fn frame(fields: &[&str], data: Option<&[u8]>) -> Vec<u8> {
    let mut body = nul_fields(&std::iter::once(HEADER).chain(fields.iter().copied()).collect::<Vec<_>>());
    if let Some(d) = data {
        body.extend_from_slice(b"data\0");
        body.extend_from_slice(d);
    }
    let mut out = (body.len() as u32).to_le_bytes().to_vec();
    out.extend(body);
    out
}

/// A raw connection: what a client that skips the hull would send.
fn raw(s: &Scratch) -> std::fs::File {
    std::fs::OpenOptions::new().read(true).write(true).open(format!(r"\\.\pipe\{}", s.pipe)).expect("open the pipe")
}

/// One answer frame's body as text (NUL shown as |).
fn read_answer(f: &mut std::fs::File) -> Option<String> {
    let mut prefix = [0u8; 4];
    f.read_exact(&mut prefix).ok()?;
    let mut body = vec![0u8; u32::from_le_bytes(prefix) as usize];
    f.read_exact(&mut body).ok()?;
    Some(text(&body).replace('\0', "|"))
}

// Launch, stdio and the exit code ---------------------------------------------

#[test]
fn the_hull_pumps_stdio_and_ends_with_the_childs_exit_code() {
    // Wrong: the hull ends 0 whatever the child did, or loses stdin, stdout or stderr on the way.
    let s = Scratch::new("stdio");
    let _b = s.broker(Policy::default());
    let req = s.request("t-echo", &["echo"], None, None);
    let out = output_within(s.client_cmd(&["launch", &req]), b"hello through the broker\n");
    assert_eq!(out.status.code(), Some(0), "stderr: {}", text(&out.stderr));
    assert_eq!(text(&out.stdout), "hello through the broker\n");
    assert!(text(&out.stderr).contains("done"), "{}", text(&out.stderr));
    let req = s.request("t-exit", &["exit", "42"], None, None);
    let out = s.client(&["launch", &req]);
    assert_eq!(out.status.code(), Some(42), "stderr: {}", text(&out.stderr));
    let probe = s.client(&["probe"]);
    assert_eq!(text(&probe.stdout).trim(), "status state=ready running=0 known=2 write-guard=off low=off", "{}", text(&probe.stderr));
}

#[test]
fn n_b8_a_repeated_launch_starts_nothing_and_names_the_known_job() {
    // Wrong: the second launch of one request id runs the mission a second time.
    let s = Scratch::new("again");
    let _b = s.broker(Policy::default());
    let req = s.request("m-7:once", &["exit", "7"], None, None);
    assert_eq!(s.client(&["launch", &req]).status.code(), Some(7));
    let again = s.client(&["launch", &req]);
    assert_eq!(again.status.code(), Some(70), "{}", text(&again.stderr));
    assert!(text(&again.stderr).contains("launched before (state=exited, code=7)"), "{}", text(&again.stderr));
    let q = s.client(&["query"]);
    assert_eq!(text(&q.stdout), "jobs 1\njob m-7:once exited 7\n");
}

#[test]
fn a_lost_launch_answer_resolves_to_the_same_job() {
    // Wrong: a client that lost the answer cannot learn what happened, retries, and the
    // mission runs twice; or the job of a vanished client runs on unseen.
    let s = Scratch::new("lost");
    let _b = s.broker(Policy::default());
    let req = s.request("m-9:lost", &["sleep", "60000"], None, None);
    {
        let mut conn = raw(&s);
        conn.write_all(&frame(&["launch", "request", "m-9:lost"], Some(&std::fs::read(&req).unwrap()))).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !text(&s.client(&["resolve", "m-9:lost"]).stdout).contains("state=running") {
            assert!(Instant::now() < deadline, "the job never ran");
            std::thread::sleep(Duration::from_millis(50));
        }
        // Closed here: the answer was never read.
    }
    let line = s.resolve_until_done("m-9:lost");
    assert_eq!(line.trim(), "job request=m-9:lost state=killed code=143 fresh=no empty=yes", "the broker did not end the job of the vanished client");
    let again = s.client(&["launch", &req]);
    assert_eq!(again.status.code(), Some(70), "{}", text(&again.stderr));
    assert_eq!(text(&s.client(&["probe"]).stdout).trim(), "status state=ready running=0 known=1 write-guard=off low=off");
    // An id the broker never saw: unknown, so starting it is safe.
    assert_eq!(text(&s.client(&["resolve", "m-9:never"]).stdout).trim(), "job request=m-9:never state=unknown code= fresh=no empty=yes");
}

#[test]
fn when_the_hull_dies_the_broker_ends_the_job() {
    // Wrong: Timon kills the hull (stop, timeout) and the mission runs on in the slot.
    let s = Scratch::new("hull");
    let _b = s.broker(Policy::default());
    let req = s.request("m-3:hull", &["sleep", "60000"], None, None);
    let mut hull = s.client_cmd(&["launch", &req]).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !text(&s.client(&["resolve", "m-3:hull"]).stdout).contains("state=running") {
        assert!(Instant::now() < deadline, "the job never ran");
        std::thread::sleep(Duration::from_millis(50));
    }
    hull.kill().unwrap();
    hull.wait().unwrap();
    let line = s.resolve_until_done("m-3:hull");
    assert_eq!(line.trim(), "job request=m-3:hull state=killed code=143 fresh=no empty=yes");
}

#[test]
fn kill_ends_a_running_job_and_its_hull_ends_with_the_kill_code() {
    // Wrong: `kill` only marks the ledger, and the job runs on.
    let s = Scratch::new("kill");
    let _b = s.broker(Policy::default());
    let req = s.request("m-4:kill", &["sleep", "60000"], None, None);
    let hull = s.client_cmd(&["launch", &req]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !text(&s.client(&["resolve", "m-4:kill"]).stdout).contains("state=running") {
        assert!(Instant::now() < deadline, "the job never ran");
        std::thread::sleep(Duration::from_millis(50));
    }
    let k = s.client(&["kill", "m-4:kill"]);
    assert_eq!(text(&k.stdout).trim(), "job request=m-4:kill state=killed code=143 fresh=no empty=no", "{}", text(&k.stderr));
    let out = hull.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(143), "{}", text(&out.stderr));
}

// N-B8: malformed frames, two clients ---------------------------------------------

#[test]
fn n_b8_a_malformed_frame_gets_an_error_and_the_broker_serves_on() {
    // Wrong: an oversized or garbled frame kills the broker (every mission of the slot
    // fails), or is read as something close to a request.
    let s = Scratch::new("malformed");
    let b = s.broker(Policy::default());
    let mut c = raw(&s);
    c.write_all(&(70_000u32).to_le_bytes()).unwrap();
    let answer = read_answer(&mut c).expect("an answer to the oversized frame");
    assert!(answer.contains("|error|code|too_large|"), "{answer}");
    let mut c = raw(&s);
    let mut garbled = frame(&["probe"], None);
    garbled[4..8].copy_from_slice(b"TIMO");
    c.write_all(&garbled).unwrap();
    assert!(read_answer(&mut c).unwrap().contains("|error|code|wire_malformed|"));
    let mut c = raw(&s);
    c.write_all(&frame(&["stdin"], Some(b"x"))).unwrap();
    assert!(read_answer(&mut c).unwrap().contains("|error|code|not_attached|"));
    {
        let mut c = raw(&s);
        let whole = frame(&["probe"], None);
        c.write_all(&whole[..whole.len() - 3]).unwrap(); // cut, then gone
    }
    let probe = s.client(&["probe"]);
    assert_eq!(probe.status.code(), Some(0), "the broker stopped serving: {}", b.stderr());
    assert!(text(&probe.stdout).starts_with("status state=ready"));
}

#[test]
fn n_b8_two_clients_at_once_each_get_their_own_answers() {
    // Wrong: one connection blocks the broker (no query while a mission runs), or answers cross over.
    let s = Scratch::new("two");
    let _b = s.broker(Policy::default());
    let req = s.request("m-5:a", &["echo"], None, None);
    let mut hull = s.client_cmd(&["launch", &req]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !text(&s.client(&["resolve", "m-5:a"]).stdout).contains("state=running") {
        assert!(Instant::now() < deadline, "the job never ran");
        std::thread::sleep(Duration::from_millis(50));
    }
    // While A is attached: B and C ask at the same time.
    let (b, c) = std::thread::scope(|scope| {
        let b = scope.spawn(|| s.client(&["query"]));
        let c = scope.spawn(|| s.client(&["probe"]));
        (b.join().unwrap(), c.join().unwrap())
    });
    assert_eq!(text(&b.stdout), "jobs 1\njob m-5:a running \n", "{}", text(&b.stderr));
    assert_eq!(text(&c.stdout).trim(), "status state=ready running=1 known=1 write-guard=off low=off");
    hull.stdin.take().unwrap().write_all(b"only for A").unwrap();
    let out = hull.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(text(&out.stdout), "only for A");
}

// N-B4: the name, and the instances --------------------------------------------------

#[test]
fn n_b4_a_name_already_taken_stops_the_broker() {
    // Wrong: without FILE_FLAG_FIRST_PIPE_INSTANCE the broker joins a pipe a squatter
    // made first, and the squatter answers (some of) its clients.
    let s = Scratch::new("squat");
    let mut squatter = Command::new(EXE).args(["fixture", "squat", &s.pipe]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut line = String::new();
    BufReader::new(squatter.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "squat=ok");
    let started = s.try_broker(Policy::default());
    drop(squatter.stdin.take());
    squatter.wait().unwrap();
    match started {
        Ok(b) => panic!("the broker serves on a name someone else holds: {}", b.stderr()),
        Err((code, stderr)) => {
            assert_eq!(code, Some(73), "{stderr}");
            assert!(stderr.contains("the name is taken"), "{stderr}");
        }
    }
}

#[test]
fn n_b4_a_write_guarded_child_can_neither_add_an_instance_nor_open_the_pipe() {
    // Wrong: the pipe's DACL gives Everyone, the logon SID or the capability SID a right,
    // and the child poses as the broker (a new instance) or talks to it as a client.
    let mut s = Scratch::new("instance");
    let cap = fresh_sid();
    s.grant(&cap);
    let _b = s.broker(Policy { write_guard: true, ..Default::default() });
    let req = s.request("m-6:inst", &["pipe-instance", &s.pipe.clone()], Some(&cap), None);
    let out = s.client(&["launch", &req]);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    let got = text(&out.stdout);
    assert!(got.contains("pipe-instance=denied error=5"), "{got}");
    assert!(got.contains("pipe-open=denied error=5"), "{got}");
}

#[test]
fn the_pipe_dacl_names_system_the_slot_the_operator_and_owner_rights_only() {
    // Wrong: the operator gets FILE_GENERIC_WRITE (which holds FILE_CREATE_PIPE_INSTANCE),
    // or a group every token holds gets anything. Read from the live pipe.
    let s = Scratch::new("dacl");
    let b = s.broker(Policy { slot: Some(FOREIGN_SID.into()), ..Default::default() });
    let dacl = b.pipe_dacl.clone();
    assert!(dacl.starts_with("D:P"), "{dacl}");
    let aces: Vec<&str> = dacl.trim_start_matches("D:P").trim_matches(|c| c == '(' || c == ')').split(")(").collect();
    let mask_of = |sid: &str| -> u32 {
        let ace = aces.iter().find(|a| a.ends_with(&format!(";;;{sid}"))).unwrap_or_else(|| panic!("no ACE for {sid}: {dacl}"));
        let m = ace.split(';').nth(2).unwrap();
        match m {
            "FA" => 0x1f01ff,
            "RC" => 0x20000,
            hex => u32::from_str_radix(hex.trim_start_matches("0x"), 16).unwrap_or_else(|_| panic!("mask {hex} in {dacl}")),
        }
    };
    assert_eq!(aces.len(), 4, "{dacl}");
    assert_eq!(mask_of(&s.me), 0x0010_0083, "operator: {dacl}");
    assert_ne!(mask_of(FOREIGN_SID) & 0x4, 0, "slot: {dacl}");
    assert_eq!(mask_of("OW"), 0x20000, "{dacl}");
    assert_eq!(mask_of("SY"), 0x1f01ff, "{dacl}");
}

#[test]
fn the_pipe_refuses_remote_clients() {
    // Wrong: without PIPE_REJECT_REMOTE_CLIENTS the broker answers over SMB
    // (\\host\pipe\...), from another machine as well as through the loopback share.
    let s = Scratch::new("remote");
    let _b = s.broker(Policy::default());
    let remote = format!(r"\\localhost\pipe\{}", s.pipe);
    let open = std::fs::OpenOptions::new().read(true).write(true).open(&remote);
    assert!(open.is_err(), "the pipe accepted a client through {remote}");
    assert!(raw_probe(&s).contains("|status|"));
}

fn raw_probe(s: &Scratch) -> String {
    let mut c = raw(s);
    c.write_all(&frame(&["probe"], None)).unwrap();
    read_answer(&mut c).unwrap()
}

// N-B6: what the child holds ---------------------------------------------------------

#[test]
fn n_b6_the_child_holds_no_pipe_job_or_broker_handle_and_cannot_touch_the_broker() {
    // Wrong: the control pipe or the job leaks into the child through inheritance, or the
    // child (same account, no restricted token) ends, suspends or writes its broker.
    let s = Scratch::new("handles");
    let b = s.broker(Policy::default());
    let req = s.request("m-8:h", &["handles"], None, None);
    let out = s.client(&["launch", &req]);
    assert_eq!(text(&out.stdout).trim(), "jobs=0 processes=0 pipes=0", "{}", text(&out.stderr));
    let pid = b.pid.to_string();
    let req = s.request("m-8:p", &["parent", &pid], None, None);
    let out = s.client(&["launch", &req]);
    let got = text(&out.stdout);
    for right in ["PROCESS_TERMINATE", "PROCESS_CREATE_THREAD", "PROCESS_VM_OPERATION", "PROCESS_VM_WRITE", "PROCESS_DUP_HANDLE",
        "PROCESS_SET_INFORMATION", "PROCESS_SUSPEND_RESUME", "WRITE_DAC", "WRITE_OWNER", "PROCESS_VM_READ", "TOKEN_DUPLICATE",
        "TOKEN_IMPERSONATE", "TOKEN_ASSIGN_PRIMARY", "TOKEN_ADJUST_DEFAULT", "TOKEN_WRITE_DAC"] {
        assert!(got.contains(&format!("{right}=denied")), "{right}: {got}");
    }
    // What the hull's peer check needs stays open.
    assert!(got.contains("PROCESS_QUERY_LIMITED_INFORMATION=ok") && got.contains("TOKEN_QUERY=ok"), "{got}");
}

// N-B7: the broker's own files --------------------------------------------------------

#[test]
fn n_b7_the_child_cannot_change_the_broker_file_or_its_policy() {
    // Wrong: a write-guarded child rewrites the broker's executable or policy (both in the
    // test folder, outside its root), or a launch gets them as a writable root.
    let mut s = Scratch::new("files");
    let cap = fresh_sid();
    s.grant(&cap);
    let _b = s.broker(Policy { write_guard: true, ..Default::default() });
    let moved = format!("{}.moved", s.policy);
    let planted = format!("{}\\version.dll", s.broker_dir);
    let ops = ["fs", "modify", &s.exe, "modify", &s.policy, "delete", &s.policy, "rename", &s.policy, &moved, "delete", &s.exe, "create",
        &planted];
    let req = s.request("m-10:fs", &ops, Some(&cap), None);
    let out = s.client(&["launch", &req]);
    let got = text(&out.stdout);
    // error=5: refused by the guard's access check; a sharing violation (32, the broker holds
    // its policy, Windows its running image) would hide an open DACL.
    assert_eq!(got.matches("=denied error=5").count(), 6, "{got} {}", text(&out.stderr));
    assert_eq!(sha256(&s.exe), s.sha);
    assert!(Path::new(&s.policy).exists() && !Path::new(&moved).exists() && !Path::new(&planted).exists());
    // A writable root over the broker's folder is refused before anything starts.
    let req = s.request("m-10:rw", &["exit", "0"], Some(&cap), Some(&s.broker_dir.clone()));
    let out = s.client(&["launch", &req]);
    assert_eq!(out.status.code(), Some(78), "{}", text(&out.stderr));
    assert!(text(&out.stderr).contains("protected_exposed"), "{}", text(&out.stderr));
}

#[test]
fn write_guarded_requests_are_refused_unless_the_policy_turns_the_guard_on() {
    // Wrong: the broker runs a write-guard request although its slot was set up without the guard.
    let s = Scratch::new("guardoff");
    let _b = s.broker(Policy::default());
    let req = s.request("m-11:g", &["exit", "0"], Some(&fresh_sid()), None);
    let out = s.client(&["launch", &req]);
    assert_eq!(out.status.code(), Some(77), "{}", text(&out.stderr));
    assert!(text(&out.stderr).contains("write_guard_off"));
}

#[test]
fn job_low_requests_are_refused_unless_the_policy_turns_low_on() {
    // Wrong: the broker runs job+low although its policy left low off.
    let s = Scratch::new("lowoff");
    let _b = s.broker(Policy::default());
    let req = s.request_low("m-11:l", &["exit", "0"]);
    let out = s.client(&["launch", &req]);
    assert_eq!(out.status.code(), Some(77), "{}", text(&out.stderr));
    assert!(text(&out.stderr).contains("low_off"), "{}", text(&out.stderr));
}

#[test]
fn status_reports_low_beside_write_guard() {
    // Wrong: a broker with low=on still answers without the low field.
    let s = Scratch::new("lowstatus");
    let _b = s.broker(Policy { low: true, ..Default::default() });
    assert_eq!(text(&s.client(&["probe"]).stdout).trim(), "status state=ready running=0 known=0 write-guard=off low=on");
}

// The peer checks ----------------------------------------------------------------------

#[test]
fn the_hull_checks_the_broker_before_it_says_a_word() {
    // Wrong: the hull trusts whatever answers on the pipe name: another program, a
    // changed copy of the launcher, or one that runs as another account.
    let s = Scratch::new("server");
    let _b = s.broker(Policy::default());
    let req = s.request("m-12:x", &["exit", "0"], None, None);
    let cases: [(&str, String, String, String); 3] = [
        ("hash", s.exe.clone(), "0".repeat(64), s.me.clone()),
        ("path", final_path(Path::new(EXE)), s.sha.clone(), s.me.clone()),
        ("slot", s.exe.clone(), s.sha.clone(), FOREIGN_SID.to_string()),
    ];
    for (what, exe, sha, slot) in cases {
        let mut c = Command::new(EXE);
        c.args(["client", "--pipe", &s.pipe, "--broker-exe", &exe, "--broker-sha256", &sha, "--slot", &slot, "--broker-parent", "any", "launch", &req]);
        let out = output_within(c, b"");
        assert_eq!(out.status.code(), Some(76), "{what}: {}", text(&out.stderr));
        assert!(text(&out.stderr).contains("failed the check"), "{what}: {}", text(&out.stderr));
    }
    // None of them sent the launch.
    assert_eq!(text(&s.client(&["resolve", "m-12:x"]).stdout).trim(), "job request=m-12:x state=unknown code= fresh=no empty=yes");
}

#[test]
fn the_broker_serves_its_operator_only() {
    // Wrong: the broker checks no client (or only its shape), and any process that can
    // open the pipe launches in the slot.
    let s = Scratch::new("operator");
    // (The hull itself would stop earlier: this broker's DACL gives only its operator the
    // query right the hull's check needs. A raw client skips that check.)
    let b = s.broker(Policy { operator: Some(FOREIGN_SID.into()), ..Default::default() });
    let answer = raw_probe(&s);
    assert!(answer.contains("|error|code|peer_refused|"), "{answer}");
    assert!(b.stderr().contains("client refused: the client runs as"), "{}", b.stderr());
    let out = s.client(&["probe"]);
    assert_eq!(out.status.code(), Some(76), "{}", text(&out.stderr));
}

#[test]
fn the_client_refuses_a_broker_the_task_scheduler_did_not_start() {
    // Wrong variant caught: a copy of the broker a slot child starts itself (same
    // file, hash and account) passes the client while the real broker is down.
    let s = Scratch::new("taskparent");
    let _b = s.broker(Policy::default());
    let mut c = Command::new(EXE);
    c.args(["client", "--pipe", &s.pipe, "--broker-exe", &s.exe, "--broker-sha256", &s.sha, "--slot", &s.me, "probe"]);
    let out = output_within(c, b"");
    assert_eq!(out.status.code(), Some(76), "{}", text(&out.stderr));
    assert!(text(&out.stderr).contains("was not started by the Task Scheduler"), "{}", text(&out.stderr));
    // The same broker with the test switch answers: only the parent decided.
    assert_eq!(s.client(&["probe"]).status.code(), Some(0));
}

// out_of_job ------------------------------------------------------------------------------

#[test]
fn out_of_job_is_stored_refuses_launches_and_only_the_operator_resets_it() {
    // Wrong: a slot process outside the jobs is forgotten at the next broker start, or
    // launches go on beside it. Here every process of this account (the test itself)
    // counts as a slot process outside the jobs.
    let s = Scratch::new("outofjob");
    {
        let _b = s.broker(Policy { sweep: true, ..Default::default() });
        let probe = s.client(&["probe"]);
        assert!(text(&probe.stdout).starts_with("status state=out_of_job"), "{}", text(&probe.stdout));
        let req = s.request("m-13:a", &["exit", "0"], None, None);
        let out = s.client(&["launch", &req]);
        assert_eq!(out.status.code(), Some(77), "{}", text(&out.stderr));
        assert!(text(&out.stderr).contains("out_of_job"));
    }
    // A new broker without the sweep still reads the stored state.
    let _b = s.broker(Policy::default());
    assert!(text(&s.client(&["probe"]).stdout).starts_with("status state=out_of_job"));
    let reset = s.client(&["reset"]);
    assert!(text(&reset.stdout).starts_with("status state=ready"), "{}", text(&reset.stderr));
    let req = s.request("m-13:b", &["exit", "5"], None, None);
    assert_eq!(s.client(&["launch", &req]).status.code(), Some(5));
}

/// The fields of one out-of-job line, or why it is none.
fn outside_fields(line: &str) -> Result<Vec<(String, String)>, String> {
    let (head, image) = line.split_once(" image=").ok_or_else(|| format!("no image: {line}"))?;
    let mut out = Vec::new();
    for (want, part) in ["at", "pid", "created", "parent", "session"].iter().zip(head.split(' ')) {
        let (key, value) = part.split_once('=').ok_or_else(|| format!("no value: {part}"))?;
        if key != *want || value.is_empty() {
            return Err(format!("expected {want}, got {part}"));
        }
        out.push((key.to_string(), value.to_string()));
    }
    if out.len() != 5 || head.split(' ').count() != 5 || image.is_empty() {
        return Err(format!("not the five fields and an image: {line}"));
    }
    out.push(("image".into(), image.to_string()));
    Ok(out)
}

#[test]
fn out_of_job_names_the_processes_in_a_bounded_log_and_in_the_status() {
    // Wrong: the slot is out_of_job and nobody can tell which process it was (the broker's
    // stderr goes nowhere under its task); or the record holds a command line.
    let s = Scratch::new("outsidelog");
    let log = format!("{}\\out-of-job.log", s.state);
    let named;
    {
        // The fixture runs with a marker on its command line, as a process of this account outside every job.
        let marker = format!("secret-marker-{}", unique());
        let mut stray = Command::new(EXE).args(["fixture", "sleep", "20000", &marker]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let _b = s.broker(Policy { sweep: true, ..Default::default() });
        let probe = text(&s.client(&["probe"]).stdout);
        let mut lines = probe.lines();
        assert!(lines.next().unwrap_or("").starts_with("status state=out_of_job"), "{probe}");
        let outside = lines.next().unwrap_or_else(|| panic!("no second line: {probe}"));
        named = outside.strip_prefix("outside ").unwrap_or_else(|| panic!("{outside}")).to_string();
        outside_fields(&named).unwrap();
        // Every process of this account counts here, so one probe after another reaches the stray one.
        let mut written = String::new();
        for _ in 0..40 {
            written = std::fs::read_to_string(&log).unwrap();
            if written.contains(&format!(" pid={} ", stray.id())) {
                break;
            }
            let _ = s.client(&["probe"]);
        }
        let _ = stray.kill();
        let _ = stray.wait();
        let mine = written.lines().find(|l| l.contains(&format!(" pid={} ", stray.id()))).unwrap_or_else(|| panic!("the stray process is not in the log:\n{written}"));
        let fields = outside_fields(mine).unwrap();
        let get = |key: &str| fields.iter().find(|(k, _)| k == key).unwrap().1.clone();
        assert!(get("image").to_ascii_lowercase().ends_with("timon-winfence.exe") && get("image").contains(":\\"), "{mine}");
        assert_eq!(get("parent"), std::process::id().to_string(), "{mine}");
        assert!(get("created").ends_with('Z') && get("created").len() == 20 && get("at").len() == 20, "{mine}");
        // The marker lives only on the stray's command line. Checking the whole log for
        // "sleep" is too wide: Git's sleep.exe (and similar) are real images of this account.
        assert!(!written.contains(&marker), "a command line reached the log");
        assert!(!mine.contains("fixture") && !mine.contains(" sleep"), "args reached the stray's line: {mine}");
        // Each process once, however often the slot is swept.
        assert_eq!(written.lines().filter(|l| l.contains(&format!(" pid={} ", stray.id()))).count(), 1);
        for l in written.lines() {
            outside_fields(l).unwrap();
        }
        assert!(std::fs::metadata(&log).unwrap().len() <= 64 * 1024);
    }
    // A broker started after the fact names the last one it wrote down, and a reset forgets it.
    let last = std::fs::read_to_string(&log).unwrap().lines().last().unwrap().to_string();
    let _b = s.broker(Policy::default());
    let probe = text(&s.client(&["probe"]).stdout);
    assert_eq!(probe.lines().nth(1), Some(format!("outside {last}").as_str()), "{probe} (first named: {named})");
    let reset = text(&s.client(&["reset"]).stdout);
    assert!(reset.starts_with("status state=ready") && reset.lines().count() == 1, "{reset}");
    assert_eq!(text(&s.client(&["probe"]).stdout).lines().count(), 1);
    let req = s.request("m-13:b", &["exit", "5"], None, None);
    assert_eq!(s.client(&["launch", &req]).status.code(), Some(5));
}

#[test]
fn the_state_file_is_held_while_the_broker_runs() {
    // Wrong: while the broker runs, anyone of the account rewrites the state file to `ready`.
    let s = Scratch::new("hold");
    let _b = s.broker(Policy::default());
    let state = format!("{}\\broker-state", s.state);
    assert!(std::fs::OpenOptions::new().write(true).open(&state).is_err(), "the state file is open for writing");
    assert!(std::fs::OpenOptions::new().write(true).open(&s.policy).is_err(), "the policy file is open for writing");
}

// S7: peer-check deadline and harden_self always ------------------------------------------

const ERROR_PIPE_BUSY: i32 = 231;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const READ_CONTROL: u32 = 0x0002_0000;
const SE_KERNEL_OBJECT: u32 = 6;
const LABEL_SECURITY_INFORMATION: u32 = 0x10;
const SYSTEM_MANDATORY_LABEL_ACE_TYPE: u8 = 0x11;
const SYSTEM_MANDATORY_LABEL_NO_WRITE_UP: u32 = 0x1;
const SYSTEM_MANDATORY_LABEL_NO_READ_UP: u32 = 0x2;
const SYSTEM_MANDATORY_LABEL_NO_EXECUTE_UP: u32 = 0x4;
const MEDIUM_INTEGRITY_SID: &str = "S-1-16-8192";

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut core::ffi::c_void;
    fn CloseHandle(handle: *mut core::ffi::c_void) -> i32;
    fn LocalFree(mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
}

#[link(name = "advapi32")]
extern "system" {
    fn GetSecurityInfo(
        handle: *mut core::ffi::c_void,
        kind: u32,
        info: u32,
        owner: *mut *mut core::ffi::c_void,
        group: *mut *mut core::ffi::c_void,
        dacl: *mut *mut core::ffi::c_void,
        sacl: *mut *mut core::ffi::c_void,
        descriptor: *mut *mut core::ffi::c_void,
    ) -> u32;
    fn GetAce(acl: *mut core::ffi::c_void, index: u32, ace: *mut *mut core::ffi::c_void) -> i32;
    fn ConvertSidToStringSidW(sid: *mut core::ffi::c_void, text: *mut *mut u16) -> i32;
}

#[repr(C)]
struct AclHeader {
    acl_revision: u8,
    sbz1: u8,
    acl_size: u16,
    ace_count: u16,
    sbz2: u16,
}

#[repr(C)]
struct MandatoryLabelAce {
    ace_type: u8,
    ace_flags: u8,
    ace_size: u16,
    mask: u32,
    sid_start: u32,
}

/// Opens `pid` and reads its mandatory label ACE (mask + SID text), if any.
fn process_mandatory_label(pid: u32) -> Option<(u32, String)> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | READ_CONTROL, 0, pid) };
    assert!(!process.is_null(), "OpenProcess(broker {pid}) failed");
    let (mut sacl, mut sd): (*mut core::ffi::c_void, *mut core::ffi::c_void) = (std::ptr::null_mut(), std::ptr::null_mut());
    let err = unsafe {
        GetSecurityInfo(
            process,
            SE_KERNEL_OBJECT,
            LABEL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut sacl,
            &mut sd,
        )
    };
    unsafe { CloseHandle(process) };
    assert_eq!(err, 0, "GetSecurityInfo(LABEL) failed (Win32 error {err})");
    if sacl.is_null() {
        unsafe { LocalFree(sd) };
        return None;
    }
    let count = unsafe { (*(sacl as *const AclHeader)).ace_count } as u32;
    let mut found = None;
    for i in 0..count {
        let mut ace: *mut core::ffi::c_void = std::ptr::null_mut();
        if unsafe { GetAce(sacl, i, &mut ace) } == 0 || ace.is_null() {
            continue;
        }
        let head = unsafe { &*(ace as *const MandatoryLabelAce) };
        if head.ace_type != SYSTEM_MANDATORY_LABEL_ACE_TYPE {
            continue;
        }
        let mut text: *mut u16 = std::ptr::null_mut();
        if unsafe { ConvertSidToStringSidW((&head.sid_start as *const u32) as *mut core::ffi::c_void, &mut text) } == 0 || text.is_null()
        {
            continue;
        }
        let mut n = 0usize;
        while unsafe { *text.add(n) } != 0 {
            n += 1;
        }
        let sid = String::from_utf16_lossy(unsafe { core::slice::from_raw_parts(text, n) });
        unsafe { LocalFree(text as *mut core::ffi::c_void) };
        found = Some((head.mask, sid));
        break;
    }
    unsafe { LocalFree(sd) };
    found
}

#[test]
fn silent_connections_do_not_starve_the_operator() {
    // Wrong: four silent connections hold every pipe instance forever, and the
    // operator's probe gets ERROR_PIPE_BUSY until the broker restarts.
    let s = Scratch::new("silent");
    let _b = s.broker(Policy::default());
    let path = format!(r"\\.\pipe\{}", s.pipe);
    let mut held = Vec::new();
    let open_deadline = Instant::now() + Duration::from_secs(5);
    while held.len() < 4 {
        assert!(Instant::now() < open_deadline, "could not open 4 silent connections (got {})", held.len());
        match std::fs::OpenOptions::new().read(true).write(true).open(&path) {
            Ok(f) => held.push(f),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => panic!("open silent connection: {e}"),
        }
    }
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut last_stderr = String::new();
    let mut last_stdout = String::new();
    let mut last_code = None;
    while Instant::now() < deadline {
        let out = s.client(&["probe"]);
        last_code = out.status.code();
        last_stdout = text(&out.stdout);
        last_stderr = text(&out.stderr);
        if last_code == Some(0) && last_stdout.contains("status state=") {
            drop(held);
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    drop(held);
    panic!(
        "probe did not succeed within 6 s after four silent connections: exit {last_code:?} stdout={last_stdout:?} stderr={last_stderr:?}"
    );
}

#[test]
fn the_broker_labels_itself_without_the_write_guard() {
    // Wrong: harden_self runs only with write-guard on, so a live broker (write-guard off)
    // keeps no Medium NW|NR|NX label and a Low child can open it for TERMINATE.
    let s = Scratch::new("label");
    let b = s.broker(Policy { write_guard: false, ..Default::default() });
    let (mask, sid) = process_mandatory_label(b.pid).expect("broker process has no mandatory label");
    let want = SYSTEM_MANDATORY_LABEL_NO_WRITE_UP | SYSTEM_MANDATORY_LABEL_NO_READ_UP | SYSTEM_MANDATORY_LABEL_NO_EXECUTE_UP;
    assert_eq!(mask & want, want, "label mask {mask:#x} sid={sid}");
    assert_eq!(sid, MEDIUM_INTEGRITY_SID, "label mask {mask:#x}");
}

// Acceptance run B (throwaway accounts) ---------------------------------------------------
//
// Prepared, never run here: each needs a broker that runs as a throwaway slot account
// (and N-B5 a second throwaway user). Run B starts that broker, then sets
// TIMON_WINFENCE_RUN_B=<pipe>;<broker exe>;<sha256>;<slot SID> and runs
// `cargo test --test broker -- --ignored`.

struct RunB {
    pipe: String,
    exe: String,
    sha: String,
    slot: String,
}

fn run_b() -> RunB {
    let v = std::env::var("TIMON_WINFENCE_RUN_B").expect("acceptance run B: TIMON_WINFENCE_RUN_B=<pipe>;<exe>;<sha256>;<slot SID>");
    let p: Vec<&str> = v.split(';').collect();
    RunB { pipe: p[0].into(), exe: p[1].into(), sha: p[2].into(), slot: p[3].into() }
}

fn run_b_client(r: &RunB, op: &[&str]) -> Output {
    let mut c = Command::new(EXE);
    c.args(["client", "--pipe", &r.pipe, "--broker-exe", &r.exe, "--broker-sha256", &r.sha, "--slot", &r.slot, "--broker-parent", "any"]).args(op);
    output_within(c, b"")
}

#[test]
#[ignore = "needs throwaway accounts, acceptance run B"]
fn n_b3_the_peer_checks_pass_across_accounts_as_the_unelevated_operator() {
    // Wrong: OpenThreadToken or the broker's DACLs only work while broker and hull share one account.
    let r = run_b();
    let out = run_b_client(&r, &["probe"]);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert!(text(&out.stdout).starts_with("status state=ready"), "{}", text(&out.stdout));
}

#[test]
#[ignore = "needs throwaway accounts, acceptance run B"]
fn n_b5_another_user_is_refused_and_a_false_server_is_not_trusted() {
    // Wrong: any account that can open the pipe is served; a server of another account passes.
    // Run B runs this test once as a second throwaway user (expects 77 or a refused open),
    // and once with TIMON_WINFENCE_RUN_B naming a slot SID the broker does not run as (expects 76).
    let r = run_b();
    let out = run_b_client(&r, &["probe"]);
    assert!([76, 77].contains(&out.status.code().unwrap_or(0)), "{:?} {}", out.status.code(), text(&out.stderr));
}

#[test]
#[ignore = "needs throwaway accounts, acceptance run B"]
fn n_j6_a_slot_process_started_outside_the_job_makes_the_slot_out_of_job() {
    // Wrong: Win32_Process.Create, schtasks or COM start a slot process the sweep never sees.
    // Run B starts one of each as the slot account before this test.
    let r = run_b();
    let out = run_b_client(&r, &["probe"]);
    assert!(text(&out.stdout).starts_with("status state=out_of_job"), "{}", text(&out.stdout));
}

#[test]
#[ignore = "needs throwaway accounts, acceptance run B"]
fn n_j7_an_open_runas_console_is_not_ended_and_blocks_the_slot() {
    // Wrong: the broker kills the operator's runas console, or launches beside it.
    // Run B opens `runas /user:<slot> cmd` first and checks afterwards that it still runs.
    let r = run_b();
    let out = run_b_client(&r, &["probe"]);
    assert!(text(&out.stdout).starts_with("status state=out_of_job"), "{}", text(&out.stdout));
}
