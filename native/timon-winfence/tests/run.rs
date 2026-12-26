// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// The launcher as a mission sees it: each test writes a request into a fresh
// temp folder, runs `timon-winfence run --request` on the launcher's own
// `fixture` mode, and reads what happened. No real CLI, no real profile.
// The tree cases (N-J1, N-J3, N-J4) are in orchestrator/src/host/
// windows-fence-run.win.test.ts.
use std::path::PathBuf;
use std::process::{Command, Output};

const EXE: &str = env!("CARGO_BIN_EXE_timon-winfence");

/// A long, final path without the `\\?\` prefix: the wire refuses short names (JDOEXX~1).
fn final_path(p: &std::path::Path) -> String {
    let full = std::fs::canonicalize(p).expect("canonicalize");
    let text = full.to_string_lossy().to_string();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("timon-winfence-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

struct Req<'a> {
    mode: &'a str,
    args: Vec<String>,
    memory: u64,
    procs: u32,
    /// false: the request names no variable at all (how Timon writes mode `job`).
    env: bool,
    /// Set on the launcher's own environment.
    launcher_env: Option<(&'a str, &'a str)>,
}

impl Default for Req<'_> {
    fn default() -> Self {
        Req { mode: "job", args: vec![], memory: 0, procs: 16, env: true, launcher_env: None }
    }
}

fn run(name: &str, req: Req) -> Output {
    let dir = scratch(name);
    let cwd = final_path(&dir);
    let program = final_path(std::path::Path::new(EXE));
    let bin_dir = program[..program.rfind('\\').unwrap()].to_string();
    let mut fields: Vec<String> = vec!["timon-winfence/1".into(), "mode".into(), req.mode.into(), "request".into(), format!("t-{name}"),
        "program".into(), program.clone(), "cwd".into(), cwd.clone()];
    for a in &req.args {
        fields.extend(["arg".into(), a.clone()]);
    }
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    if req.env {
        fields.extend(["env".into(), format!("SystemRoot={system_root}")]);
    }
    fields.extend(["rw".into(), cwd.clone()]);
    fields.extend(["ro".into(), bin_dir]);
    let cap = if req.mode == "job" || req.mode == "job+low" { String::new() } else { "S-1-5-21-1-2-3-4".into() };
    fields.extend(["cap".into(), cap, "job-memory".into(), req.memory.to_string(), "job-procs".into(), req.procs.to_string(),
        "poll-ms".into(), "500".into()]);
    let mut bytes = Vec::new();
    for f in fields {
        bytes.extend_from_slice(f.as_bytes());
        bytes.push(0);
    }
    let file = dir.join("request.bin");
    std::fs::write(&file, bytes).unwrap();
    let mut command = Command::new(EXE);
    command.args(["run", "--request"]).arg(&file);
    if let Some((name, value)) = req.launcher_env {
        command.env(name, value);
    }
    let out = command.output().expect("launcher runs");
    let _ = std::fs::remove_dir_all(&dir);
    out
}

fn fixture(args: &[&str]) -> Vec<String> {
    std::iter::once("fixture").chain(args.iter().copied()).map(String::from).collect()
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).to_string()
}

#[test]
fn forwards_the_exit_code_of_the_child() {
    // Wrong: every mission reads as a success (or as a failure) whatever its CLI said.
    let out = run("exit", Req { args: fixture(&["exit", "42"]), ..Default::default() });
    assert_eq!(out.status.code(), Some(42), "{}", text(&out.stderr));
}

#[test]
fn n_j5_breakaway_is_refused_inside_the_job() {
    // Wrong: the job allows breakaway and a grandchild escapes the kill (orphans of a run command, seen in an earlier project).
    let out = run("breakaway", Req { args: fixture(&["breakaway"]), ..Default::default() });
    let stdout = text(&out.stdout);
    assert!(stdout.contains("breakaway=refused"), "stdout: {stdout} stderr: {}", text(&out.stderr));
    assert_eq!(out.status.code(), Some(0));
}

#[test]
fn n_j2_the_memory_limit_ends_the_job_even_when_the_child_catches_the_failure() {
    // Wrong: a program that swallows its failed allocations runs on at the limit.
    let out = run("memory", Req { args: fixture(&["alloc", "1024"]), memory: 128 * 1024 * 1024, ..Default::default() });
    let stderr = text(&out.stderr);
    assert_eq!(out.status.code(), Some(75), "stderr: {stderr} stdout: {}", text(&out.stdout));
    assert!(stderr.contains("end reason=memory"), "{stderr}");
    // Wrong: the mission's history shows only numbers, and nobody knows which setting to raise.
    assert!(stderr.contains("host.isolation.windows.jobMemoryMb"), "{stderr}");
}

#[test]
fn mode_job_without_variables_hands_the_child_the_launchers_environment() {
    // Wrong: an empty environment block, so the mission CLI starts without USERPROFILE,
    // APPDATA, TEMP and its own credentials (P16b slice 3 writes mode `job` without variables).
    let out = run("inherit", Req { args: fixture(&["env", "TIMON_WINFENCE_PROBE_VAR"]), env: false,
        launcher_env: Some(("TIMON_WINFENCE_PROBE_VAR", "from-the-launcher")), ..Default::default() });
    assert_eq!(text(&out.stdout).trim(), "TIMON_WINFENCE_PROBE_VAR=from-the-launcher", "{}", text(&out.stderr));
    let out = run("inherit-profile", Req { args: fixture(&["env", "USERPROFILE"]), env: false, ..Default::default() });
    assert!(text(&out.stdout).trim().starts_with("USERPROFILE="), "{}", text(&out.stdout));
}

#[test]
fn a_request_that_names_variables_gets_exactly_those() {
    // Wrong: the launcher merges its own environment into one the request spelled out.
    let out = run("explicit-env", Req { args: fixture(&["env", "TIMON_WINFENCE_PROBE_VAR"]),
        launcher_env: Some(("TIMON_WINFENCE_PROBE_VAR", "from-the-launcher")), ..Default::default() });
    assert_eq!(text(&out.stdout).trim(), "TIMON_WINFENCE_PROBE_VAR unset", "{}", text(&out.stderr));
}

#[test]
fn n_b6_the_child_sees_no_job_process_or_foreign_pipe_handle() {
    // Wrong: bInheritHandles without HANDLE_LIST hands the child every inheritable handle of the launcher.
    let out = run("handles", Req { args: fixture(&["handles"]), ..Default::default() });
    assert_eq!(text(&out.stdout).trim(), "jobs=0 processes=0 pipes=0", "{}", text(&out.stderr));
}

#[test]
fn the_process_limit_stops_a_tree_that_grows_past_it() {
    // Wrong: ActiveProcessLimit is not set and a fork loop fills the machine.
    let out = run("procs", Req { args: fixture(&["breakaway"]), procs: 1, ..Default::default() });
    // With one process allowed, even the (refused) breakaway child cannot start.
    assert!(text(&out.stdout).contains("breakaway=refused"), "{}", text(&out.stdout));
}

#[test]
fn refuses_a_read_only_root_under_the_writable_one_before_starting_anything() {
    // Wrong: the launcher trusts Timon and starts a request with ro under rw (plan addendum of 29.11.).
    let out = run_ro_under_rw();
    assert_eq!(out.status.code(), Some(78), "{}", text(&out.stderr));
    assert!(text(&out.stderr).contains("ro_under_rw"), "{}", text(&out.stderr));
}

fn run_ro_under_rw() -> Output {
    let dir = scratch("ro-under-rw");
    let cwd = final_path(&dir);
    let sub = format!("{cwd}\\docs");
    let program = final_path(std::path::Path::new(EXE));
    let fields = ["timon-winfence/1", "mode", "job", "request", "t-ro", "program", &program, "cwd", &cwd, "arg", "fixture", "arg", "exit",
        "arg", "0", "rw", &cwd, "ro", &sub, "cap", "", "job-memory", "0", "job-procs", "4", "poll-ms", "500"];
    let mut bytes = Vec::new();
    for f in fields {
        bytes.extend_from_slice(f.as_bytes());
        bytes.push(0);
    }
    let file = dir.join("request.bin");
    std::fs::write(&file, bytes).unwrap();
    let out = Command::new(EXE).args(["run", "--request"]).arg(&file).output().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    out
}

#[test]
fn the_probe_names_the_wire_and_the_job_object() {
    // Wrong: the daemon cannot tell this launcher from another program.
    let out = Command::new(EXE).arg("--probe").output().unwrap();
    let line = text(&out.stdout);
    assert!(line.starts_with("timon-winfence/1 job-object=yes outer-job="), "{line}");
    assert_eq!(out.status.code(), Some(0));
}

#[test]
fn mode_job_low_runs_at_low_integrity_refuses_medium_writes_and_keeps_temp_and_pipes() {
    // Wrong: job+low keeps the Medium token, or a Medium TEMP so the Low child
    // cannot write, or named-pipe grandchildren hang (S2 / Zaun-Bauplan).
    let out = run("low-il", Req { mode: "job+low", args: fixture(&["integrity"]), ..Default::default() });
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert!(text(&out.stdout).contains("integrity=S-1-16-4096"), "stdout: {} stderr: {}", text(&out.stdout), text(&out.stderr));

    let medium = scratch("low-medium");
    let canary = medium.join("canary.txt");
    std::fs::write(&canary, "canary").unwrap();
    let canary_path = final_path(&canary);
    let out = run("low-deny", Req {
        mode: "job+low",
        args: fixture(&["fs", "create", &format!("{}\\new.txt", final_path(&medium)), "modify", &canary_path]),
        ..Default::default()
    });
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    let stdout = text(&out.stdout);
    assert!(stdout.contains("=denied error=5"), "expected ERROR_ACCESS_DENIED (5), got: {stdout}");
    assert!(!stdout.contains("=ok"), "{stdout}");
    assert_eq!(std::fs::read_to_string(&canary).unwrap(), "canary");
    let _ = std::fs::remove_dir_all(&medium);

    let out = run("low-temp", Req { mode: "job+low", args: fixture(&["temp-file"]), ..Default::default() });
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert!(text(&out.stdout).contains("temp create=ok"), "{}", text(&out.stdout));

    let node = Command::new("where.exe").arg("node.exe").output().ok()
        .and_then(|o| text(&o.stdout).lines().next().map(|l| l.trim().to_string()))
        .filter(|l| !l.is_empty());
    let Some(node) = node else {
        eprintln!("node.exe not on PATH: skipping job+low pipe grandchild check");
        return;
    };
    let dir = scratch("low-pipes");
    let cwd = final_path(&dir);
    let program = final_path(std::path::Path::new(EXE));
    let bin_dir = program[..program.rfind('\\').unwrap()].to_string();
    let path_env = std::env::var("PATH").unwrap_or_default();
    let script = "const cp=require('child_process');const r=cp.spawnSync(process.execPath,['-e','process.stdout.write(\"kid-ok\")'],{stdio:'pipe'});\
         process.stdout.write(String(r.stdout)==='kid-ok'?'node-ok':'node-bad');";
    let fields = [
        "timon-winfence/1", "mode", "job+low", "request", "t-low-pipes", "program", &node, "cwd", &cwd,
        "arg", "-e", "arg", script,
        "env", &format!("PATH={path_env}"), "env", &format!("SystemRoot={}", std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())),
        "rw", &cwd, "ro", &bin_dir, "cap", "", "job-memory", "0", "job-procs", "64", "poll-ms", "500",
    ];
    let mut bytes = Vec::new();
    for f in fields {
        bytes.extend_from_slice(f.as_bytes());
        bytes.push(0);
    }
    let file = dir.join("request.bin");
    std::fs::write(&file, &bytes).unwrap();
    let out = Command::new(EXE).args(["run", "--request"]).arg(&file).output().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert!(text(&out.stdout).contains("node-ok"), "stdout: {} stderr: {}", text(&out.stdout), text(&out.stderr));
}
