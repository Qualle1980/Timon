// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// `timon-winfence broker --policy <file>` (P16b slice 5): the launcher as a
// long-running broker. Later it runs as the slot's own Windows account and
// its children as that account; it needs no restricted token for them (the
// job yes, the write guard only when the policy turns it on; off by default).
//
// It serves the operator over its pipe (src/pipe.rs) and nobody else: the
// first message of each connection is followed by the peer check of
// src/peer.rs (EqualSid with the policy's operator SID, no restricted token).
// Requests (src/frame.rs): probe, launch, resolve, kill, query, reset.
//
// - `launch` is idempotent over the request id (src/ledger.rs): an id seen
//   before is never started again; the answer names the known job instead.
// - The connection that launched a job is attached to it: the broker pumps
//   the child's stdout and stderr as frames, forwards `stdin` frames, and
//   ends with `exit <code>`. When that connection breaks before the job
//   ends (the hull died), the broker ends the job.
// - Before each launch, at start and at each probe the sweep (src/sweep.rs)
//   looks for slot processes outside its jobs. One found stores `out_of_job`
//   in the state file; then every launch is refused until the operator sends
//   `reset`. The state file is held open exclusively while the broker runs.
// - A launch whose writable roots would reach the broker's own executable,
//   its policy file or its state folder is refused (`protected_exposed`).
//
// The policy is `timon-winfence-policy/1`: NUL-terminated fields, header,
// then pipe, operator, slot, state, write-guard, sweep, and optionally low,
// in this order. A six-key policy (no `low`) still parses with low=off.
// Timon's setup writes it where the slot cannot write; the broker holds it
// open against writers while it runs.
//
// Exit codes: 64 usage, 71 a Win32 step failed, 73 the pipe name is taken
// (the slot is failed), 78 invalid policy. With --exit-when-stdin-closes (tests,
// a supervising parent) the broker ends when its stdin closes, and its jobs
// (KILL_ON_JOB_CLOSE) with it.
use crate::ffi::*;
use crate::frame::{self, Frame};
use crate::job::{self, Guard, Job, Started, EXIT_INVALID_REQUEST, EXIT_OS_ERROR};
use crate::ledger::{Begin, Entry, Ledger, State};
use crate::pipe::{self, Pipe, ReadError};
use crate::token::{Sid, Token};
use crate::wire::{self, Mode, Run};
use crate::{outside_log, peer, sweep, token};
use core::ptr::null_mut;
use std::io::{Read, Seek, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::sync::{Arc, Mutex};

pub const POLICY_HEADER: &str = "timon-winfence-policy/1";
pub const STATE_HEADER: &str = "timon-winfence-state/1";
pub const EXIT_PIPE_TAKEN: i32 = 73;
/// The exit code of a job the broker ended (kill, or the attached client died).
pub const EXIT_KILLED: u32 = 143;
const FILE_SHARE_READ: u32 = 1;
const LINGER_MS: u32 = 2000;
/// How long a new connection may sit silent before the peer check: four silent
/// clients would otherwise hold every pipe instance forever.
const PEER_DEADLINE_MS: u32 = 5_000;
/// Processes already written to the out-of-job log (pid and creation time), so each is written once.
const MAX_LOGGED: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    pub pipe: String,
    pub operator: String,
    pub slot: String,
    pub state_dir: String,
    pub write_guard: bool,
    pub sweep: bool,
    /// Mode `job+low`; off when the policy omits the key (older six-key files).
    pub low: bool,
}

fn on_off(v: &str, what: &str) -> Result<bool, String> {
    match v {
        "on" => Ok(true),
        "off" => Ok(false),
        _ => Err(format!("{what} must be on or off")),
    }
}

/// The inverse of the policy writer; refuses anything it would not write.
/// A six-key policy (no `low`) still parses with `low=off`.
pub fn decode_policy(bytes: &[u8]) -> Result<Policy, String> {
    if bytes.len() > 4096 || bytes.last() != Some(&0) {
        return Err("the policy is too large or its last field has no terminator".into());
    }
    let text = std::str::from_utf8(&bytes[..bytes.len() - 1]).map_err(|_| "the policy is not valid UTF-8".to_string())?;
    let f: Vec<&str> = text.split('\0').collect();
    let keys = ["pipe", "operator", "slot", "state", "write-guard", "sweep"];
    let with_low = f.len() == 1 + 2 * (keys.len() + 1);
    let without_low = f.len() == 1 + 2 * keys.len();
    if !(with_low || without_low) || f[0] != POLICY_HEADER {
        return Err(format!("the policy is not {POLICY_HEADER} with {} or {} fields", keys.len(), keys.len() + 1));
    }
    for (i, key) in keys.iter().enumerate() {
        if f[1 + 2 * i] != *key {
            return Err(format!("policy field {} is not {key}", 1 + 2 * i));
        }
    }
    let low = if with_low {
        if f[1 + 2 * keys.len()] != "low" {
            return Err(format!("policy field {} is not low", 1 + 2 * keys.len()));
        }
        on_off(f[2 + 2 * keys.len()], "low")?
    } else {
        false
    };
    let v = |i: usize| f[2 + 2 * i];
    if !pipe::name_ok(v(0)) {
        return Err("the pipe name is not timon-winfence-[A-Za-z0-9-]".into());
    }
    for (what, sid) in [("operator", v(1)), ("slot", v(2))] {
        if let Some(code) = wire::sid_problem(sid) {
            return Err(format!("{code}: the {what} SID is refused"));
        }
    }
    if let Some(code) = wire::path_problem(v(3)) {
        return Err(format!("{code}: the state folder"));
    }
    if wire::normalize(v(3)) != v(3) {
        return Err("the state folder is not normalized".into());
    }
    Ok(Policy {
        pipe: v(0).into(),
        operator: v(1).into(),
        slot: v(2).into(),
        state_dir: v(3).into(),
        write_guard: on_off(v(4), "write-guard")?,
        sweep: on_off(v(5), "sweep")?,
        low,
    })
}

/// `ready` or `out_of_job` as the state file says; anything unreadable is out_of_job.
/// The ledger is never persisted: no job survives a broker restart, so a fresh
/// ledger answers `unknown` (empty) for every job of the previous run.
pub fn decode_state(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    bytes != format!("{STATE_HEADER}\0state\0ready\0").as_bytes()
}

pub fn encode_state(out_of_job: bool) -> Vec<u8> {
    format!("{STATE_HEADER}\0state\0{}\0", if out_of_job { "out_of_job" } else { "ready" }).into_bytes()
}

/// A path as the final-path API names it, without `\\?\`; refuses what the wire would refuse.
fn final_path(path: &str) -> Result<String, String> {
    let full = std::fs::canonicalize(path).map_err(|e| format!("cannot resolve {path:?}: {e}"))?;
    let text = full.to_string_lossy().to_string();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text).to_string();
    match wire::path_problem(&text) {
        Some(code) => Err(format!("{code}: {text:?}")),
        None => Ok(wire::normalize(&text)),
    }
}

struct SendJob(Job);
unsafe impl Send for SendJob {}
unsafe impl Sync for SendJob {}

struct H(HANDLE);
unsafe impl Send for H {}

struct Shared {
    ledger: Ledger,
    /// The jobs still running, by request id.
    jobs: Vec<(String, Arc<SendJob>)>,
    out_of_job: bool,
    state_file: std::fs::File,
    /// The last line of the out-of-job log (src/outside_log.rs), for the operator's `status`.
    last_outside: Option<String>,
    logged: Vec<(u32, Option<u64>)>,
}

pub struct Broker {
    policy: Policy,
    operator: Sid,
    slot: Sid,
    own_token: Token,
    /// Where the state file and the out-of-job log live.
    state_dir: String,
    /// Executable, policy file, state folder: no writable root may reach them.
    protected: Vec<String>,
    shared: Mutex<Shared>,
}

// The SIDs and the token are read only after start; every mutable part sits behind the mutex.
unsafe impl Send for Broker {}
unsafe impl Sync for Broker {}

fn status(b: &Broker, s: &Shared) -> Frame {
    let frame = Frame::new("status")
        .with("state", if s.out_of_job { "out_of_job" } else { "ready" })
        .with("running", s.ledger.running().to_string())
        .with("known", s.ledger.known().to_string())
        .with("write-guard", if b.policy.write_guard { "on" } else { "off" })
        .with("low", if b.policy.low { "on" } else { "off" });
    // Who made the slot out_of_job, when the broker knows: the operator does not read the state folder.
    match (&s.last_outside, s.out_of_job) {
        (Some(line), true) if !line.is_empty() => frame.with("outside", outside_log::fit(line)),
        _ => frame,
    }
}

fn job_frame(id: &str, entry: Option<Entry>, fresh: bool) -> Frame {
    let (state, code, empty) = match entry {
        None => ("unknown", String::new(), "yes"),
        Some(e) => (
            e.state.name(),
            e.code.map(|c| c.to_string()).unwrap_or_default(),
            if e.drained { "yes" } else { "no" },
        ),
    };
    Frame::new("job")
        .with("request", id)
        .with("state", state)
        .with("code", code)
        .with("fresh", if fresh { "yes" } else { "no" })
        .with("empty", empty)
}

/// The error code of a failed start: the launcher's own refusal code when it names one.
/// Timon's own secrets: never handed on from the broker's environment, whatever the slot account holds.
fn is_timon_secret(name: &str) -> bool {
    let n = wire::win_fold(name);
    n == "TIMON_HOME" || n == "TIMON_DAEMON_TOKEN" || n.starts_with("TIMON_VAULT_")
}

/// The child's environment in mode `job`: the broker's own (the slot account's profile:
/// USERPROFILE, APPDATA, TEMP of that account) with the request's variables on top. A name
/// the request sets wins, compared the Windows way; the result is sorted for CreateProcess.
fn slot_child_env(own: impl Iterator<Item = (String, String)>, request: &[(String, String)]) -> Vec<(String, String)> {
    let mut merged: std::collections::BTreeMap<Vec<u16>, (String, String)> = std::collections::BTreeMap::new();
    for (k, v) in own.filter(|(k, _)| !is_timon_secret(k)) {
        merged.insert(wire::win_fold(&k).encode_utf16().collect(), (k, v));
    }
    for (k, v) in request {
        merged.insert(wire::win_fold(k).encode_utf16().collect(), (k.clone(), v.clone()));
    }
    merged.into_values().collect()
}

fn start_error(code: i32, message: &str) -> &'static str {
    if code == EXIT_INVALID_REQUEST {
        let head = message.split(':').next().unwrap_or("");
        return frame::ERROR_CODES.iter().find(|c| **c == head).copied().unwrap_or("launch_failed");
    }
    if code == EXIT_OS_ERROR { "os_error" } else { "launch_failed" }
}

/// The child's three stdio pipes: child ends inheritable, the broker's ends not.
struct Stdio {
    child: [HANDLE; 3],
    stdin_w: HANDLE,
    out_r: HANDLE,
    err_r: HANDLE,
}

fn pipe_pair() -> Result<(HANDLE, HANDLE), String> {
    let mut sa = SECURITY_ATTRIBUTES { nLength: core::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: null_mut(), bInheritHandle: TRUE };
    let (mut r, mut w) = (null_mut(), null_mut());
    if unsafe { CreatePipe(&mut r, &mut w, &mut sa, 0) } == FALSE {
        return Err(format!("CreatePipe failed (Win32 error {})", unsafe { GetLastError() }));
    }
    Ok((r, w))
}

impl Stdio {
    fn new() -> Result<Stdio, String> {
        let (in_r, in_w) = pipe_pair()?;
        let (out_r, out_w) = pipe_pair()?;
        let (err_r, err_w) = pipe_pair()?;
        for h in [in_w, out_r, err_r] {
            unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0) };
        }
        Ok(Stdio { child: [in_r, out_w, err_w], stdin_w: in_w, out_r, err_r })
    }
    fn close_child_ends(&mut self) {
        for h in self.child.iter_mut() {
            if !h.is_null() {
                unsafe { CloseHandle(*h) };
                *h = null_mut();
            }
        }
    }
}

struct Launched {
    job: Arc<SendJob>,
    root: Started,
    stdio: Stdio,
    temp: Option<std::path::PathBuf>,
}

impl Broker {
    fn lock(&self) -> std::sync::MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn persist(s: &mut Shared) {
        let bytes = encode_state(s.out_of_job);
        let ok = s.state_file.set_len(0).is_ok()
            && s.state_file.rewind().is_ok()
            && s.state_file.write_all(&bytes).is_ok()
            && s.state_file.sync_all().is_ok();
        if !ok {
            eprintln!("timon-winfence broker: cannot write the state file");
        }
    }

    /// Looks for slot processes outside the jobs; one found (or a failed look) stores out_of_job.
    fn sweep(&self, s: &mut Shared) {
        if !self.policy.sweep {
            return;
        }
        let look = |s: &Shared| {
            let allowed: Vec<u32> = s.jobs.iter().flat_map(|(_, j)| sweep::job_pids(j.0.handle)).collect();
            sweep::outside(&self.slot, &allowed)
        };
        // The job list is read before the process list: a console host Windows starts for a new
        // child of a job in between is in that job, yet the first look counts it as outside.
        // Only a process both looks find outside counts (measured 2026-12-01: three slot locks in
        // five `claude -p` turns, each a conhost.exe of the turn's own claude.exe).
        let found = match look(s) {
            Ok(first) if !first.is_empty() => {
                std::thread::sleep(std::time::Duration::from_millis(sweep::SECOND_LOOK_MS));
                look(s).map(|second| sweep::in_both(&first, &second))
            }
            other => other,
        };
        let now = outside_log::now_unix();
        let (bad, lines) = match &found {
            Ok(list) if list.is_empty() => (false, Vec::new()),
            Ok(list) => {
                let pids: Vec<u32> = list.iter().map(|f| f.pid).collect();
                eprintln!("timon-winfence broker: out_of_job: processes of the slot run outside its jobs: {pids:?}");
                // Each process once: a slot that stays out_of_job is swept at every probe.
                let fresh: Vec<outside_log::Record> = list.iter().map(outside_log::describe)
                    .filter(|r| !s.logged.contains(&(r.pid, r.created))).take(outside_log::MAX_RECORDS_PER_SWEEP).collect();
                s.logged.extend(fresh.iter().map(|r| (r.pid, r.created)));
                if s.logged.len() > MAX_LOGGED {
                    let extra = s.logged.len() - MAX_LOGGED;
                    s.logged.drain(..extra);
                }
                (true, fresh.iter().map(|r| outside_log::line(now, r)).collect())
            }
            Err(e) => {
                eprintln!("timon-winfence broker: out_of_job: the sweep failed: {e}");
                // Once per stored state: a sweep that keeps failing would write the same line at every probe.
                (true, if s.out_of_job { Vec::new() } else { vec![outside_log::failure_line(now, e)] })
            }
        };
        if let Some(latest) = lines.last() {
            s.last_outside = Some(latest.clone());
            if let Err(e) = outside_log::append(&self.state_dir, &lines) {
                eprintln!("timon-winfence broker: cannot write {}: {e}", outside_log::LOG_NAME);
            }
        }
        if bad && !s.out_of_job {
            s.out_of_job = true;
            Self::persist(s);
        }
    }

    /// The protected path a writable root reaches, if any.
    fn exposed(&self, run: &Run) -> Option<String> {
        run.rw.iter().find_map(|rw| {
            self.protected.iter().find(|p| wire::is_under(p, rw) || wire::is_under(rw, p)).map(|p| format!("{rw} reaches {p}"))
        })
    }

    /// Answers every request but `launch`.
    fn answer(&self, f: &Frame) -> Frame {
        let mut s = self.lock();
        match f.kind.as_str() {
            "probe" => {
                self.sweep(&mut s);
                status(self, &s)
            }
            "query" => {
                self.sweep(&mut s);
                let mut out = Frame::new("jobs");
                for (id, e) in s.ledger.iter() {
                    out = out.with("job", format!("{id} {} {}", e.state.name(), e.code.map(|c| c.to_string()).unwrap_or_default()));
                }
                out
            }
            "resolve" => job_frame(f.get("request"), s.ledger.resolve(f.get("request")), false),
            "kill" => {
                let id = f.get("request");
                self.kill_locked(&mut s, id);
                job_frame(id, s.ledger.resolve(id), false)
            }
            "reset" => {
                if s.out_of_job {
                    eprintln!("timon-winfence broker: the operator reset out_of_job");
                    s.out_of_job = false;
                    s.last_outside = None;
                    s.logged.clear();
                    Self::persist(&mut s);
                }
                status(self, &s)
            }
            "stdin" | "stdin-eof" => Frame::error("not_attached", "this connection launched no job"),
            _ => Frame::error("wire_malformed", "not a request"),
        }
    }

    fn kill_locked(&self, s: &mut Shared, id: &str) {
        if s.ledger.resolve(id).map(|e| e.state) != Some(State::Running) {
            return;
        }
        s.ledger.killed(id, EXIT_KILLED);
        if let Some((_, job)) = s.jobs.iter().find(|(k, _)| k == id) {
            unsafe { TerminateJobObject(job.0.handle, EXIT_KILLED) };
        }
    }

    /// Everything up to the running child; the caller holds the lock.
    fn start(&self, s: &mut Shared, run: &Run) -> Result<Launched, (i32, String)> {
        let guard: Option<Guard> = match run.mode {
            Mode::Job => None,
            Mode::JobWriteGuard => {
                let mut options = job::GuardOptions::new();
                options.own_token = self.own_token.0;
                options.harden = false;
                Some(job::prepare_guard(run, options)?)
            }
            Mode::JobLow => {
                let mut options = job::GuardOptions::new();
                options.own_token = self.own_token.0;
                options.harden = false;
                Some(job::prepare_low(run, options)?)
            }
        };
        let temp = guard.as_ref().map(|g| g.temp.clone());
        let cleanup = |m: (i32, String)| {
            if let Some(t) = &temp {
                let _ = std::fs::remove_dir_all(t);
            }
            m
        };
        let mut stdio = Stdio::new().map_err(|m| cleanup((EXIT_OS_ERROR, m)))?;
        let job = Arc::new(SendJob(job::create_job(run.job_memory, run.job_procs).map_err(|m| cleanup((EXIT_OS_ERROR, m)))?));
        // Registered before the child exists: a sweep never takes it for a process outside the jobs.
        s.jobs.push((run.request_id.clone(), job.clone()));
        // The broker runs as the slot account: a request that names variables adds them to
        // that account's profile environment instead of replacing it (no USERPROFILE/TEMP otherwise).
        let slot_env = match (&guard, run.env.is_empty()) {
            (None, false) => Some(slot_child_env(std::env::vars(), &run.env)),
            _ => None,
        };
        let env = slot_env.as_deref().or_else(|| job::child_env(run, guard.as_ref()));
        let started = job::start_in_job(&job.0, guard.as_ref().map(|g| g.token.0), &run.program, &run.args, &run.cwd,
            env, 0, Some(stdio.child));
        stdio.close_child_ends();
        match started {
            Ok(root) => Ok(Launched { job, root, stdio, temp }),
            Err(e) => {
                s.jobs.retain(|(k, _)| k != &run.request_id);
                for h in [stdio.stdin_w, stdio.out_r, stdio.err_r] {
                    unsafe { CloseHandle(h) };
                }
                Err(cleanup(e))
            }
        }
    }

    /// `launch`: true when this connection was attached to a job (and is done now).
    fn launch(&self, conn: &Pipe, f: &Frame) -> bool {
        let id = f.get("request").to_string();
        let run = match wire::decode(f.data.as_deref().unwrap_or(&[])) {
            Ok(run) => run,
            Err(e) => {
                let _ = conn.send(&Frame::error(e.code, &e.detail));
                return false;
            }
        };
        let refuse = |code: &'static str, detail: &str| {
            let _ = conn.send(&Frame::error(code, detail));
            false
        };
        if run.request_id != id {
            return refuse("wire_malformed", "the run's request id is not the frame's");
        }
        if run.mode == Mode::JobWriteGuard && !self.policy.write_guard {
            return refuse("write_guard_off", "this broker's policy runs mode job only");
        }
        if run.mode == Mode::JobLow && !self.policy.low {
            return refuse("low_off", "this broker's policy does not run mode job+low");
        }
        if let Some(why) = self.exposed(&run) {
            return refuse("protected_exposed", &format!("a writable root reaches the broker's own files: {why}"));
        }
        let mut s = self.lock();
        self.sweep(&mut s);
        if s.out_of_job {
            drop(s);
            return refuse("out_of_job", "a process of the slot ran outside its jobs; the operator must reset the slot");
        }
        match s.ledger.begin(&id) {
            Begin::Known(entry) => {
                drop(s);
                let _ = conn.send(&job_frame(&id, Some(entry), false));
                return false;
            }
            Begin::Busy => {
                drop(s);
                return refuse("busy", "every job this broker remembers still runs");
            }
            Begin::Fresh => {}
        }
        let launched = match self.start(&mut s, &run) {
            Ok(l) => l,
            Err((code, message)) => {
                s.ledger.failed(&id, code as u32);
                drop(s);
                eprintln!("timon-winfence broker: launch {id} failed: {message}");
                return refuse(start_error(code, &message), &message);
            }
        };
        let entry = s.ledger.resolve(&id);
        drop(s);
        let _ = conn.send(&job_frame(&id, entry, true));
        self.attach(conn, &id, launched, &run);
        true
    }

    /// Pumps stdio between the job and the connection until the job is gone.
    fn attach(&self, conn: &Pipe, id: &str, launched: Launched, run: &Run) {
        let Launched { job, root, stdio, temp } = launched;
        let (stdin_w, out_r, err_r) = (H(stdio.stdin_w), H(stdio.out_r), H(stdio.err_r));
        let root = H(root.process);
        let slot = self.policy.slot.as_str();
        std::thread::scope(|scope| {
            let pump = |h: H, kind: &'static str| {
                move || {
                    let h = h; // the whole wrapper moves, not its raw field
                    let _ = peer::harden_thread(slot);
                    let mut buf = vec![0u8; frame::MAX_CHUNK_BYTES];
                    loop {
                        let mut n = 0u32;
                        if unsafe { ReadFile(h.0, buf.as_mut_ptr(), buf.len() as u32, &mut n, null_mut()) } == FALSE || n == 0 {
                            break;
                        }
                        // A client gone does not stop the drain: the child must never block on a full pipe.
                        let _ = conn.send(&Frame::new(kind).data(buf[..n as usize].to_vec()));
                    }
                    unsafe { CloseHandle(h.0) };
                }
            };
            let out = scope.spawn(pump(out_r, "stdout"));
            let err = scope.spawn(pump(err_r, "stderr"));
            let job_for_wait = job.clone();
            scope.spawn(move || {
                let root = root;
                let _ = peer::harden_thread(slot);
                let started = Started { process: root.0 };
                let code = match job::wait(&job_for_wait.0, &started, run.job_memory, run.poll_ms) {
                    job::End::Exited(code) => code,
                    job::End::Memory { .. } => job::EXIT_MEMORY as u32,
                };
                let final_code = {
                    let mut s = self.lock();
                    // job::wait returns only once ActiveProcesses=0; mark empty even when
                    // state is already killed (exited() alone would leave drained false).
                    s.ledger.exited(id, code);
                    s.ledger.drained(id);
                    s.jobs.retain(|(k, _)| k != id);
                    s.ledger.resolve(id).and_then(|e| e.code).unwrap_or(code)
                };
                let _ = out.join();
                let _ = err.join();
                if let Some(t) = &temp {
                    let _ = std::fs::remove_dir_all(t);
                }
                let _ = conn.send(&Frame::new("exit").with("code", final_code.to_string()));
                // Wakes the reader below; the client closes once it has read `exit`.
                conn.cancel();
            });
            // This thread reads the client: stdin for the child, or the end of the client.
            let mut stdin_w = Some(stdin_w);
            loop {
                match conn.read_frame() {
                    Ok(f) if f.kind == "stdin" => {
                        if let Some(h) = &stdin_w {
                            let data = f.data.unwrap_or_default();
                            let mut n = 0u32;
                            unsafe { WriteFile(h.0, data.as_ptr(), data.len() as u32, &mut n, null_mut()) };
                        }
                    }
                    Ok(f) if f.kind == "stdin-eof" => {
                        if let Some(h) = stdin_w.take() {
                            unsafe { CloseHandle(h.0) };
                        }
                    }
                    Ok(_) => {
                        let _ = conn.send(&Frame::error("not_attached", "an attached connection sends stdin only"));
                    }
                    Err(e) => {
                        if let ReadError::Bad(bad) = &e {
                            let _ = conn.send(&Frame::error(bad.code, &bad.detail));
                        }
                        // The client is gone (or broke the stream) while the job runs: the job goes too.
                        let mut s = self.lock();
                        self.kill_locked(&mut s, id);
                        break;
                    }
                }
            }
            if let Some(h) = stdin_w.take() {
                unsafe { CloseHandle(h.0) };
            }
        });
    }
}

/// One connection, from the first message to its end.
fn serve(b: &Broker, conn: Pipe) {
    let _ = peer::harden_thread(&b.policy.slot);
    // Only the first prefix is timed: a silent opener must not hold the instance.
    // Later prefixes stay unbounded so an attached operator connection may idle.
    let mut prefix = match conn.read_prefix_within(PEER_DEADLINE_MS) {
        Ok(p) => p,
        Err(ReadError::Gone(WAIT_TIMEOUT)) => {
            eprintln!("timon-winfence broker: client sent nothing within 5 s, closed");
            return;
        }
        Err(_) => return,
    };
    if let Err(why) = peer::check_client(conn.handle(), &b.operator) {
        eprintln!("timon-winfence broker: client refused: {why}");
        let _ = conn.send(&Frame::error("peer_refused", "this broker serves its operator only"));
        conn.linger(LINGER_MS);
        return;
    }
    loop {
        let f = match conn.read_body(prefix) {
            Ok(f) => f,
            Err(ReadError::Bad(e)) => {
                // The stream cannot be trusted past a bad frame: answer and close.
                let _ = conn.send(&Frame::error(e.code, &e.detail));
                conn.linger(LINGER_MS);
                return;
            }
            Err(ReadError::Gone(_)) => return,
        };
        if f.kind == "launch" {
            if b.launch(&conn, &f) {
                conn.linger(LINGER_MS);
                return;
            }
        } else if conn.send(&b.answer(&f)).is_err() {
            return;
        }
        prefix = match conn.read_prefix() {
            Ok(p) => p,
            Err(_) => return,
        };
    }
}

fn usage() -> i32 {
    eprintln!("usage: timon-winfence broker --policy <file> [--exit-when-stdin-closes]");
    crate::EXIT_USAGE
}

pub fn main(args: &[String]) -> i32 {
    let (mut policy_arg, mut watch_stdin) = (None, false);
    let mut i = 0;
    while i < args.len() {
        match (args[i].as_str(), args.get(i + 1)) {
            ("--policy", Some(p)) if policy_arg.is_none() => {
                policy_arg = Some(p.clone());
                i += 2;
            }
            ("--exit-when-stdin-closes", _) => {
                watch_stdin = true;
                i += 1;
            }
            _ => return usage(),
        }
    }
    let Some(policy_arg) = policy_arg else { return usage() };
    // Started by its slot task, the broker owns a console host (conhost.exe) of
    // the slot account outside every job, and its own sweep would store
    // `out_of_job` at once. It writes nothing to a console: detach, and Windows
    // ends that conhost. A supervising parent (--exit-when-stdin-closes) keeps it.
    // The old stdio handle values must go too: Windows hands the same values
    // to the next files the broker opens (its state file), so a later print
    // would write into it and a child would inherit it. Null stdio is a sink.
    if !watch_stdin {
        unsafe {
            FreeConsole();
            for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
                SetStdHandle(which, null_mut());
            }
        }
    }
    match start(&policy_arg, watch_stdin) {
        Ok(never) => never,
        Err((code, message)) => {
            eprintln!("timon-winfence broker: {message}");
            code
        }
    }
}

fn start(policy_arg: &str, watch_stdin: bool) -> Result<i32, (i32, String)> {
    let invalid = |m: String| (EXIT_INVALID_REQUEST, m);
    let os = |m: String| (EXIT_OS_ERROR, m);
    let policy_path = final_path(policy_arg).map_err(invalid)?;
    // Held open for the broker's life: nobody writes the policy while it serves.
    let mut policy_file = std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(&policy_path)
        .map_err(|e| invalid(format!("cannot hold the policy file: {e}")))?;
    let mut bytes = Vec::new();
    (&mut policy_file).take(4097).read_to_end(&mut bytes).map_err(|e| invalid(format!("cannot read the policy: {e}")))?;
    let policy = decode_policy(&bytes).map_err(|m| invalid(format!("invalid policy: {m}")))?;
    let state_dir = final_path(&policy.state_dir).map_err(invalid)?;
    let exe = std::env::current_exe().map_err(|e| os(format!("cannot name the broker's own file: {e}")))?;
    let exe = final_path(&exe.to_string_lossy()).map_err(os)?;
    let mut state_file = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).share_mode(0)
        .open(format!("{state_dir}\\broker-state")).map_err(|e| os(format!("cannot hold the state file: {e}")))?;
    let mut state = Vec::new();
    state_file.read_to_end(&mut state).map_err(|e| os(format!("cannot read the state file: {e}")))?;
    let out_of_job = decode_state(&state);
    // A broker started after the fact still names who it was.
    let last_outside = if out_of_job { outside_log::last(&state_dir) } else { None };
    let operator = Sid::parse(&policy.operator).map_err(invalid)?;
    let slot = Sid::parse(&policy.slot).map_err(invalid)?;

    // Medium NW|NR|NX on this process and its token: a Low child cannot open them
    // for TERMINATE (an execute right). Always, including write-guard off. Set
    // once, before harden_broker forbids changing the token DACL.
    token::harden_self().map_err(os)?;
    let own_token = peer::harden_broker(&policy.operator, &policy.slot).map_err(os)?;
    let sddl = pipe::pipe_sddl(&policy.operator, &policy.slot);
    let first = Pipe::create(&policy.pipe, &sddl, true).map_err(|e| {
        (EXIT_PIPE_TAKEN, format!("cannot create the pipe {} (Win32 error {e}): the name is taken; this slot is failed", policy.pipe))
    })?;
    let pipe_dacl = peer::dacl_sddl(first.handle());
    let broker = Arc::new(Broker {
        policy,
        operator,
        slot,
        own_token,
        state_dir: state_dir.clone(),
        protected: vec![exe, policy_path, state_dir],
        shared: Mutex::new(Shared { ledger: Ledger::new(), jobs: Vec::new(), out_of_job, state_file, last_outside, logged: Vec::new() }),
    });
    {
        let mut s = broker.lock();
        broker.sweep(&mut s);
    }
    let _keep_policy_open = policy_file;
    println!("{} listening pid={} pipe-dacl={pipe_dacl}", frame::BROKER_HEADER, unsafe { GetCurrentProcessId() });
    let _ = std::io::stdout().flush();
    if watch_stdin {
        let slot = broker.policy.slot.clone();
        std::thread::spawn(move || {
            let _ = peer::harden_thread(&slot);
            let mut sink = [0u8; 256];
            while matches!(std::io::stdin().read(&mut sink), Ok(n) if n > 0) {}
            std::process::exit(0);
        });
    }
    let mut instance = first;
    loop {
        if let Err(e) = instance.accept() {
            eprintln!("timon-winfence broker: ConnectNamedPipe failed (Win32 error {e})");
            instance.disconnect();
            unsafe { Sleep(100) };
            continue;
        }
        let b = broker.clone();
        std::thread::spawn(move || serve(&b, instance));
        instance = loop {
            match Pipe::create(&broker.policy.pipe, &sddl, false) {
                Ok(p) => break p,
                Err(ERROR_PIPE_BUSY) => unsafe { Sleep(50) },
                Err(e) => {
                    eprintln!("timon-winfence broker: cannot add a pipe instance (Win32 error {e})");
                    unsafe { Sleep(500) };
                }
            }
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy_bytes(fields: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        for f in fields {
            out.extend_from_slice(f.as_bytes());
            out.push(0);
        }
        out
    }

    const GOOD: [&str; 13] = [POLICY_HEADER, "pipe", "timon-winfence-w1-ab12", "operator", "S-1-5-21-1-2-3-1001", "slot", "S-1-5-21-1-2-3-1002",
        "state", r"C:\ProgramData\Timon\w1", "write-guard", "off", "sweep", "on"];
    const GOOD_WITH_LOW: [&str; 15] = [POLICY_HEADER, "pipe", "timon-winfence-w1-ab12", "operator", "S-1-5-21-1-2-3-1001", "slot", "S-1-5-21-1-2-3-1002",
        "state", r"C:\ProgramData\Timon\w1", "write-guard", "off", "sweep", "on", "low", "on"];

    #[test]
    fn reads_the_policy_writer_s_layout_and_nothing_else() {
        // Wrong: a policy with a forbidden operator (Everyone) or a reordered field is read anyway.
        let p = decode_policy(&policy_bytes(&GOOD)).unwrap();
        assert_eq!((p.write_guard, p.sweep, p.low, p.pipe.as_str()), (false, true, false, "timon-winfence-w1-ab12"));
        let with_low = decode_policy(&policy_bytes(&GOOD_WITH_LOW)).unwrap();
        assert!(with_low.low);
        let mut everyone = GOOD;
        everyone[4] = "S-1-1-0";
        assert!(decode_policy(&policy_bytes(&everyone)).unwrap_err().contains("sid_forbidden"));
        let mut swapped = GOOD;
        swapped.swap(1, 3);
        swapped.swap(2, 4);
        assert!(decode_policy(&policy_bytes(&swapped)).is_err());
        let mut relative = GOOD;
        relative[8] = r"state\w1";
        assert!(decode_policy(&policy_bytes(&relative)).is_err());
        let mut maybe = GOOD;
        maybe[12] = "yes";
        assert!(decode_policy(&policy_bytes(&maybe)).is_err());
        let mut cut = policy_bytes(&GOOD);
        cut.pop();
        assert!(decode_policy(&cut).is_err());
    }

    #[test]
    fn an_old_six_key_policy_parses_with_low_off() {
        // Wrong: adding the low key breaks every broker already deployed with six keys.
        let p = decode_policy(&policy_bytes(&GOOD)).unwrap();
        assert!(!p.low);
    }

    #[test]
    fn an_unreadable_state_file_counts_as_out_of_job() {
        // Wrong: a state file the slot scribbled over reads as `ready`, and out_of_job is gone.
        assert!(!decode_state(b""));
        assert!(!decode_state(&encode_state(false)));
        assert!(decode_state(&encode_state(true)));
        assert!(decode_state(b"ready"));
        assert!(decode_state(format!("{STATE_HEADER}\0state\0READY\0").as_bytes()));
    }

    #[test]
    fn a_named_environment_lands_on_the_slot_profile_not_in_place_of_it() {
        // Wrong: the request's variables replace the broker's whole environment, and the child
        // runs without USERPROFILE/APPDATA/TEMP, so no real CLI starts.
        let own = vec![
            ("USERPROFILE".to_string(), r"C:\Users\timon-w1".to_string()),
            ("TEMP".to_string(), r"C:\Users\timon-w1\AppData\Local\Temp".to_string()),
            ("Path".to_string(), r"C:\Windows".to_string()),
            ("TIMON_HOME".to_string(), r"C:\leak".to_string()),
            ("timon_daemon_token".to_string(), "leak".to_string()),
            ("TIMON_VAULT_X".to_string(), "leak".to_string()),
        ];
        let request = vec![("PATH".to_string(), r"C:\tools".to_string()), ("TIMON_MISSION_ID".to_string(), "m1".to_string())];
        let env = slot_child_env(own.into_iter(), &request);
        let get = |n: &str| env.iter().find(|(k, _)| wire::win_fold(k) == wire::win_fold(n)).map(|(_, v)| v.as_str());
        assert_eq!(get("USERPROFILE"), Some(r"C:\Users\timon-w1"));
        assert_eq!(get("TEMP"), Some(r"C:\Users\timon-w1\AppData\Local\Temp"));
        // The request wins, case-insensitively, and names a variable once.
        assert_eq!(get("PATH"), Some(r"C:\tools"));
        assert_eq!(env.iter().filter(|(k, _)| wire::win_fold(k) == "PATH").count(), 1);
        assert_eq!(get("TIMON_MISSION_ID"), Some("m1"));
        // Timon's own secrets never come along, even if the slot account carried them.
        assert_eq!(get("TIMON_HOME"), None);
        assert_eq!(get("TIMON_DAEMON_TOKEN"), None);
        assert_eq!(get("TIMON_VAULT_X"), None);
        // Sorted the way CreateProcess expects the block.
        let keys: Vec<Vec<u16>> = env.iter().map(|(k, _)| wire::win_fold(k).encode_utf16().collect()).collect();
        assert!(keys.windows(2).all(|w| w[0] < w[1]));
    }

    #[test]
    fn a_start_failure_keeps_the_launchers_own_code() {
        // Wrong: every refusal reads as launch_failed, and Timon cannot say which root to fix.
        assert_eq!(start_error(EXIT_INVALID_REQUEST, "ro_under_rw: read-only root ..."), "ro_under_rw");
        assert_eq!(start_error(EXIT_INVALID_REQUEST, "sid_own_token: ..."), "launch_failed");
        assert_eq!(start_error(EXIT_OS_ERROR, "CreatePipe failed"), "os_error");
        assert_eq!(start_error(127, "CreateProcessW failed"), "launch_failed");
    }
}
