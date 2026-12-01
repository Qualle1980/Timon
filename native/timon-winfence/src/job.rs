// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// Runs one program in an anonymous job object and waits for the whole tree.
//
// The job: KILL_ON_JOB_CLOSE (the tree dies with this process, however it
// ends), no BREAKAWAY_OK nor SILENT_BREAKAWAY_OK, JOB_MEMORY when the request
// sets a limit, an ActiveProcessLimit, DIE_ON_UNHANDLED_EXCEPTION (no error
// dialog keeps a dead tree alive). The child is created suspended and already
// inside the job (PROC_THREAD_ATTRIBUTE_JOB_LIST: no instant where it runs
// outside), inherits only the three stdio handles (HANDLE_LIST), is checked
// with IsProcessInJob, and only then resumed. Every failure before the resume
// ends the suspended child.
//
// The wait: job notifications on a completion port, and every poll interval
// the job's PeakJobMemoryUsed. At the memory limit the job is ended (reason
// `memory`), even when the program catches its failed allocations. When the
// root process ends, the rest of the tree is ended with it, and this process
// exits only once the job counts no active process.
//
// Mode `job+write-guard` (slice 4) first refuses a capability SID of the
// launcher's own token, a root that is or crosses a reparse point, and a ro
// root under a rw root without the deny-write ACE; then the child starts under
// the restricted token of src/token.rs, with TEMP and TMP in a fresh folder
// only the capability SID may write (removed when the job is empty), and this
// process labels itself so the Low child cannot open it (token::harden_self).
use crate::ffi::*;
use crate::token::{self, SidSet, Token};
use crate::wire::{Mode, Run};
use crate::acl;
use core::ffi::c_void;
use core::mem::{size_of, zeroed};
use core::ptr::{null, null_mut};
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;

pub const EXIT_UNAVAILABLE: i32 = 69;
pub const EXIT_OS_ERROR: i32 = 71;
pub const EXIT_MEMORY: i32 = 75;
pub const EXIT_INVALID_REQUEST: i32 = 78;
pub const EXIT_LAUNCH_FAILED: i32 = 127;

pub fn wide(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain(Some(0)).collect()
}

/// One argument as the Microsoft C runtime splits a command line back.
pub fn quote_arg(arg: &str, out: &mut String) {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\u{b}', '"']) {
        out.push_str(arg);
        return;
    }
    out.push('"');
    let mut backslashes = 0usize;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat('\\').take(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat('\\').take(backslashes));
                out.push(c);
                backslashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat('\\').take(backslashes * 2));
    out.push('"');
}

pub fn command_line(program: &str, args: &[String]) -> String {
    let mut line = String::new();
    quote_arg(program, &mut line);
    for a in args {
        line.push(' ');
        quote_arg(a, &mut line);
    }
    line
}

/// `NAME=value\0` per entry, sorted as the wire already is, then a final NUL.
pub fn environment_block(env: &[(String, String)]) -> Vec<u16> {
    let mut block = Vec::new();
    for (k, v) in env {
        block.extend(OsStr::new(&format!("{k}={v}")).encode_wide());
        block.push(0);
    }
    if env.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

fn last_error(step: &str) -> String {
    format!("{step} failed (Win32 error {})", unsafe { GetLastError() })
}

pub struct Job {
    pub handle: HANDLE,
    pub port: HANDLE,
}

impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            if !self.handle.is_null() {
                CloseHandle(self.handle);
            }
            if !self.port.is_null() {
                CloseHandle(self.port);
            }
        }
    }
}

/// An anonymous job with every limit of the request; `job_memory` 0 = no memory limit.
pub fn create_job(job_memory: u64, job_procs: u32) -> Result<Job, String> {
    unsafe {
        let handle = CreateJobObjectW(null_mut(), null());
        if handle.is_null() {
            return Err(last_error("CreateJobObjectW"));
        }
        let mut job = Job { handle, port: null_mut() };
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
            | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        info.BasicLimitInformation.ActiveProcessLimit = job_procs;
        if job_memory > 0 {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            info.JobMemoryLimit = usize::try_from(job_memory).map_err(|_| "job-memory does not fit this machine".to_string())?;
        }
        if SetInformationJobObject(handle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, &mut info as *mut _ as *mut c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) == FALSE
        {
            return Err(last_error("SetInformationJobObject(limits)"));
        }
        // Read back: a limit Windows silently dropped must not pass for set.
        let set = query_limits(handle).ok_or_else(|| last_error("QueryInformationJobObject(limits)"))?;
        let flags = set.BasicLimitInformation.LimitFlags;
        if flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE == 0
            || flags & (JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK) != 0
            || set.BasicLimitInformation.ActiveProcessLimit != job_procs
            || (job_memory > 0 && set.JobMemoryLimit as u64 != job_memory)
        {
            return Err("the job object does not hold the requested limits".into());
        }
        let port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, null_mut(), 0, 1);
        if port.is_null() {
            return Err(last_error("CreateIoCompletionPort"));
        }
        job.port = port;
        let mut assoc = JOBOBJECT_ASSOCIATE_COMPLETION_PORT { CompletionKey: null_mut(), CompletionPort: port };
        if SetInformationJobObject(handle, JOB_OBJECT_ASSOCIATE_COMPLETION_PORT_INFORMATION, &mut assoc as *mut _ as *mut c_void,
            size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32) == FALSE
        {
            return Err(last_error("SetInformationJobObject(completion port)"));
        }
        Ok(job)
    }
}

fn query_limits(job: HANDLE) -> Option<JOBOBJECT_EXTENDED_LIMIT_INFORMATION> {
    unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        let ok = QueryInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, &mut info as *mut _ as *mut c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32, null_mut());
        (ok != FALSE).then_some(info)
    }
}

fn active_processes(job: HANDLE) -> Option<u32> {
    unsafe {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
        let ok = QueryInformationJobObject(job, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, &mut info as *mut _ as *mut c_void,
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut());
        (ok != FALSE).then_some(info.ActiveProcesses)
    }
}

/// True when this process already runs inside a job someone else made.
pub fn in_outer_job() -> bool {
    let mut inside: BOOL = FALSE;
    unsafe { IsProcessInJob(GetCurrentProcess(), null_mut(), &mut inside) != FALSE && inside != FALSE }
}

/// The stdio handles worth passing, each once, made inheritable: the only ones the child gets.
fn stdio_handles() -> [HANDLE; 3] {
    let mut out = [null_mut(); 3];
    for (slot, which) in out.iter_mut().zip([STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE]) {
        let h = unsafe { GetStdHandle(which) };
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            continue;
        }
        if unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } != FALSE {
            *slot = h;
        }
    }
    out
}

struct AttributeList {
    buffer: Vec<u64>,
}

impl AttributeList {
    fn new(count: u32) -> Result<Self, String> {
        let mut size = 0usize;
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size) };
        if size == 0 {
            return Err(last_error("InitializeProcThreadAttributeList(size)"));
        }
        let mut list = AttributeList { buffer: vec![0u64; size.div_ceil(8)] };
        if unsafe { InitializeProcThreadAttributeList(list.ptr(), count, 0, &mut size) } == FALSE {
            list.buffer.clear();
            return Err(last_error("InitializeProcThreadAttributeList"));
        }
        Ok(list)
    }
    fn ptr(&mut self) -> *mut c_void {
        self.buffer.as_mut_ptr() as *mut c_void
    }
    /// `value` must outlive CreateProcessW: the list keeps the pointer.
    fn set(&mut self, attribute: usize, value: *mut c_void, size: usize) -> Result<(), String> {
        if unsafe { UpdateProcThreadAttribute(self.ptr(), 0, attribute, value, size, null_mut(), null_mut()) } == FALSE {
            return Err(last_error("UpdateProcThreadAttribute"));
        }
        Ok(())
    }
}

impl Drop for AttributeList {
    fn drop(&mut self) {
        if !self.buffer.is_empty() {
            unsafe { DeleteProcThreadAttributeList(self.ptr()) };
        }
    }
}

pub struct Started {
    pub process: HANDLE,
}

/// Creates the program suspended inside `job`, checks it is there, then resumes it.
/// `env` None: the child gets the launcher's own environment (mode `job` with no variable named).
/// `token` Some: the child runs under that (restricted) primary token, through CreateProcessAsUserW.
/// `stdio` None: the launcher's own stdio; Some: these inheritable handles (the broker's pipes to the child).
pub fn start_in_job(job: &Job, token: Option<HANDLE>, program: &str, args: &[String], cwd: &str, env: Option<&[(String, String)]>,
    extra_flags: u32, stdio: Option<[HANDLE; 3]>) -> Result<Started, (i32, String)> {
    let stdio = stdio.unwrap_or_else(stdio_handles);
    let mut inherit: Vec<HANDLE> = Vec::new();
    for h in stdio {
        if !h.is_null() && !inherit.contains(&h) {
            inherit.push(h);
        }
    }
    let os = |m: String| (EXIT_OS_ERROR, m);
    let mut attributes = AttributeList::new(if inherit.is_empty() { 1 } else { 2 }).map_err(os)?;
    let mut jobs = [job.handle];
    attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs.as_mut_ptr() as *mut c_void, size_of::<HANDLE>()).map_err(os)?;
    if !inherit.is_empty() {
        attributes
            .set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherit.as_mut_ptr() as *mut c_void, inherit.len() * size_of::<HANDLE>())
            .map_err(os)?;
    }

    let mut info: STARTUPINFOEXW = unsafe { zeroed() };
    info.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    info.lpAttributeList = attributes.ptr();
    if !inherit.is_empty() {
        info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        info.StartupInfo.hStdInput = stdio[0];
        info.StartupInfo.hStdOutput = stdio[1];
        info.StartupInfo.hStdError = stdio[2];
    }
    let application = wide(program);
    let mut line = wide(&command_line(program, args));
    let directory = wide(cwd);
    let mut block = env.map(environment_block);
    let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };
    let flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | extra_flags;
    let inherit_flag = if inherit.is_empty() { FALSE } else { TRUE };
    let env_ptr = block.as_mut().map_or(null_mut(), |b| b.as_mut_ptr() as *mut c_void);
    let created = unsafe {
        match token {
            None => CreateProcessW(application.as_ptr(), line.as_mut_ptr(), null_mut(), null_mut(), inherit_flag, flags, env_ptr,
                directory.as_ptr(), &mut info.StartupInfo, &mut pi),
            Some(t) => CreateProcessAsUserW(t, application.as_ptr(), line.as_mut_ptr(), null_mut(), null_mut(), inherit_flag, flags,
                env_ptr, directory.as_ptr(), &mut info.StartupInfo, &mut pi),
        }
    };
    if created == FALSE {
        return Err((EXIT_LAUNCH_FAILED, last_error(if token.is_some() { "CreateProcessAsUserW" } else { "CreateProcessW" })));
    }
    drop(attributes);

    // From here on, any failure ends the suspended child before it ran one instruction.
    let abort = |message: String| unsafe {
        TerminateProcess(pi.hProcess, EXIT_OS_ERROR as u32);
        WaitForSingleObject(pi.hProcess, 5000);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        Err((EXIT_OS_ERROR, message))
    };
    let mut inside: BOOL = FALSE;
    if unsafe { IsProcessInJob(pi.hProcess, job.handle, &mut inside) } == FALSE {
        return abort(last_error("IsProcessInJob"));
    }
    if inside == FALSE {
        return abort("the child is not in the job".into());
    }
    if unsafe { ResumeThread(pi.hThread) } == u32::MAX {
        return abort(last_error("ResumeThread"));
    }
    unsafe { CloseHandle(pi.hThread) };
    Ok(Started { process: pi.hProcess })
}

pub enum End {
    Exited(u32),
    Memory { peak: u64, limit: u64 },
}

/// Waits for the root, ends the rest of the tree with it, and returns once the job is empty.
pub fn wait(job: &Job, root: &Started, job_memory: u64, poll_ms: u32) -> End {
    let mut memory_peak: Option<u64> = None;
    let mut root_code: Option<u32> = None;
    let mut terminated = false;
    loop {
        let (mut msg, mut key, mut overlapped) = (0u32, 0usize, null_mut::<c_void>());
        let timeout = if terminated { 50 } else { poll_ms };
        let got = unsafe { GetQueuedCompletionStatus(job.port, &mut msg, &mut key, &mut overlapped, timeout) } != FALSE;
        let peak = query_limits(job.handle).map_or(0, |l| l.PeakJobMemoryUsed as u64);
        if job_memory > 0 && memory_peak.is_none() && ((got && msg == JOB_OBJECT_MSG_JOB_MEMORY_LIMIT) || peak >= job_memory) {
            memory_peak = Some(peak);
        }
        if memory_peak.is_some() && !terminated {
            unsafe { TerminateJobObject(job.handle, EXIT_MEMORY as u32) };
            terminated = true;
        }
        if root_code.is_none() && unsafe { WaitForSingleObject(root.process, 0) } == WAIT_OBJECT_0 {
            let mut code = 0u32;
            unsafe { GetExitCodeProcess(root.process, &mut code) };
            root_code = Some(code);
            if !terminated {
                // The root is gone: what it left behind goes with it.
                unsafe { TerminateJobObject(job.handle, code) };
                terminated = true;
            }
        }
        if terminated && root_code.is_some() && active_processes(job.handle) == Some(0) {
            break;
        }
    }
    unsafe { CloseHandle(root.process) };
    match memory_peak {
        Some(peak) => End::Memory { peak, limit: job_memory },
        None => End::Exited(root_code.unwrap_or(0)),
    }
}

/// How the write guard builds the child token (`run --sids`, `--integrity`: measurement only).
#[derive(Clone, Copy)]
pub struct GuardOptions {
    pub sids: SidSet,
    pub low_integrity: bool,
    /// A token handle opened before (the broker's), or null: open the own token now.
    pub own_token: HANDLE,
    /// false: this process already carries the label harden_self sets (the broker, at its start).
    pub harden: bool,
}

impl GuardOptions {
    pub fn new() -> GuardOptions {
        GuardOptions { sids: token::DEFAULT_SID_SET, low_integrity: token::DEFAULT_LOW_INTEGRITY, own_token: null_mut(), harden: true }
    }
}

/// `run --request <file>`: the whole launch. Returns the process exit code.

pub fn run(request: &Run, options: GuardOptions) -> i32 {
    let guard = match request.mode {
        Mode::Job => None,
        Mode::JobWriteGuard => match prepare_guard(request, options) {
            Ok(guard) => Some(guard),
            Err((code, message)) => {
                eprintln!("timon-winfence: {}{message}", if code == EXIT_INVALID_REQUEST { "invalid request: " } else { "" });
                return code;
            }
        },
        Mode::JobLow => match prepare_low(request, options) {
            Ok(guard) => Some(guard),
            Err((code, message)) => {
                eprintln!("timon-winfence: {}{message}", if code == EXIT_INVALID_REQUEST { "invalid request: " } else { "" });
                return code;
            }
        },
    };
    let code = run_in_job(request, guard.as_ref());
    if let Some(guard) = guard {
        // The job is empty here: nothing of the child still writes into its TEMP.
        if let Err(e) = std::fs::remove_dir_all(&guard.temp) {
            eprintln!("timon-winfence: cannot remove the run's TEMP folder {:?}: {e}", guard.temp);
        }
    }
    code
}

/// What the write guard adds to a run: the child's token and its TEMP folder.
pub struct Guard {
    pub token: Token,
    pub temp: std::path::PathBuf,
    pub env: Vec<(String, String)>,
}

/// Every check before the restricted child exists; a refusal is exit 78.
pub fn prepare_guard(request: &Run, options: GuardOptions) -> Result<Guard, (i32, String)> {
    let refused = |m: String| (EXIT_INVALID_REQUEST, m);
    let cap = request.cap.as_deref().ok_or_else(|| refused("sid_malformed: no capability SID".into()))?;
    token::refuse_own_sid(cap).map_err(refused)?;
    for root in request.rw.iter().chain(&request.ro) {
        acl::resolve_root(root).map_err(refused)?;
    }
    let cap_sid = token::Sid::parse(cap).map_err(refused)?;
    for ro in acl::ro_under_rw(&request.rw, &request.ro) {
        match acl::denies_write(ro, &cap_sid) {
            Ok(true) => {}
            Ok(false) => {
                return Err(refused(format!(
                    "ro_under_rw: read-only root {ro} lies under a writable root and holds no deny-write ACE for the capability SID \
                     (timon-winfence acl --apply sets it)"
                )))
            }
            Err(message) => return Err((EXIT_OS_ERROR, message)),
        }
    }
    let token = if options.own_token.is_null() {
        token::restricted_token(cap, options.sids, options.low_integrity)
    } else {
        token::restricted_token_from(options.own_token, cap, options.sids, options.low_integrity)
    }
    .map_err(|m| (EXIT_OS_ERROR, m))?;
    if options.harden {
        token::harden_self().map_err(|m| (EXIT_OS_ERROR, m))?;
    }
    let temp = acl::run_temp(&request.request_id, &cap_sid).map_err(|m| (EXIT_OS_ERROR, m))?;
    // TEMP and TMP never come from the request (the contract's NEVER list): the launcher sets them to the run's own folder.
    let temp_text = temp.to_string_lossy().to_string();
    let mut env = request.env.clone();
    env.push(("TEMP".into(), temp_text.clone()));
    env.push(("TMP".into(), temp_text));
    env.sort_by_key(|(name, _)| crate::wire::win_fold(name).encode_utf16().collect::<Vec<u16>>());
    Ok(Guard { token, temp, env })
}

/// Mode `job+low`: Low primary token, no capability SID, no deny-write ACL
/// checks. TEMP is a fresh Low-labelled folder; labelling failure refuses the
/// run (exit 71) so a Low child never starts without a writable TEMP.
pub fn prepare_low(request: &Run, options: GuardOptions) -> Result<Guard, (i32, String)> {
    let owned;
    let own = if options.own_token.is_null() {
        owned = token::own_token(token::OWN_TOKEN_ACCESS).map_err(|m| (EXIT_OS_ERROR, m))?;
        owned.0
    } else {
        options.own_token
    };
    let token = token::low_token_from(own).map_err(|m| (EXIT_OS_ERROR, m))?;
    if options.harden {
        token::harden_self().map_err(|m| (EXIT_OS_ERROR, m))?;
    }
    let temp = acl::run_temp_low(&request.request_id).map_err(|m| (EXIT_OS_ERROR, m))?;
    let temp_text = temp.to_string_lossy().to_string();
    let mut env = request.env.clone();
    env.push(("TEMP".into(), temp_text.clone()));
    env.push(("TMP".into(), temp_text));
    env.sort_by_key(|(name, _)| crate::wire::win_fold(name).encode_utf16().collect::<Vec<u16>>());
    Ok(Guard { token, temp, env })
}

/// Mode `job` guards no file: a request that names no variable hands the
/// child the launcher's own environment, the one Timon gave the mission, so
/// its secrets never sit in a request file. Named variables replace it whole.
pub fn child_env<'a>(request: &'a Run, guard: Option<&'a Guard>) -> Option<&'a [(String, String)]> {
    match guard {
        Some(g) => Some(g.env.as_slice()),
        None if request.env.is_empty() => None,
        None => Some(request.env.as_slice()),
    }
}

fn run_in_job(request: &Run, guard: Option<&Guard>) -> i32 {
    let job = match create_job(request.job_memory, request.job_procs) {
        Ok(job) => job,
        Err(message) => {
            eprintln!("timon-winfence: {message}");
            return EXIT_OS_ERROR;
        }
    };
    if in_outer_job() {
        eprintln!("timon-winfence: outer-job=yes (this launcher runs inside another job; the mission job nests in it)");
    }
    let root = match start_in_job(&job, guard.map(|g| g.token.0), &request.program, &request.args, &request.cwd, child_env(request, guard), 0,
        None) {
        Ok(root) => root,
        Err((code, message)) => {
            eprintln!("timon-winfence: {message}");
            return code;
        }
    };
    match wait(&job, &root, request.job_memory, request.poll_ms) {
        End::Exited(code) => code as i32,
        End::Memory { peak, limit } => {
            eprintln!(
                "timon-winfence: end reason=memory peak={peak} limit={limit}: the mission's processes used more memory than                  its Windows job allows and were all ended (setting host.isolation.windows.jobMemoryMb)"
            );
            EXIT_MEMORY
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_like_the_c_runtime_splits() {
        // Wrong: an argument with a space or a quote splits into two for the child.
        let mut s = String::new();
        quote_arg("plain", &mut s);
        assert_eq!(s, "plain");
        let cases = [("a b", "\"a b\""), ("", "\"\""), ("a\"b", "\"a\\\"b\""), ("C:\\dir\\", "C:\\dir\\"), ("C:\\a b\\", "\"C:\\a b\\\\\""), ("x\\\"y", "\"x\\\\\\\"y\"")];
        for (arg, expected) in cases {
            let mut s = String::new();
            quote_arg(arg, &mut s);
            assert_eq!(s, expected, "{arg}");
        }
    }

    #[test]
    fn the_environment_block_ends_with_two_nuls() {
        // Wrong: CreateProcessW reads past the block into foreign memory.
        assert_eq!(environment_block(&[]), vec![0, 0]);
        let block = environment_block(&[("A".into(), "1".into())]);
        assert_eq!(block, "A=1\0\0".encode_utf16().collect::<Vec<_>>());
    }
}
