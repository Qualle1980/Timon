// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// The sweep (P16b slice 5, plan v3 §2.1): no other process of the slot
// account may run outside the broker's jobs while the slot is ready. One that
// does (started through WMI, a scheduled task, COM, or an open `runas`
// console) could act as the slot without any job limit. The sweep only
// reports it; the broker then stores `out_of_job` and refuses to launch until
// the operator resets it. It never ends such a process (a `runas` console is
// the operator's own window).
//
// The list comes from WTSEnumerateProcessesExW, which names each process's
// user without opening it: a process that narrowed its own DACL cannot hide.
//
// The broker's own console host is an exception: FreeConsole at start leaves
// conhost.exe of the slot account outside every job for a short time. Skipping
// it needs the parent id (Toolhelp) and both creation times (GetProcessTimes),
// so a reused parent pid cannot hide a foreign conhost.
use crate::ffi::*;
use crate::peer;
use crate::token::Sid;
use crate::wire;
use core::ffi::c_void;
use core::ptr::null_mut;

/// A process of the slot account outside every job, as the process list names it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub pid: u32,
    pub session: u32,
    /// The bare image name (no folder): all the list gives without opening the process.
    pub name: String,
}

fn list_name(name: *const u16) -> String {
    if name.is_null() {
        return String::new();
    }
    let mut len = 0;
    while len < 260 && unsafe { *name.add(len) } != 0 {
        len += 1;
    }
    String::from_utf16_lossy(unsafe { core::slice::from_raw_parts(name, len) })
}

fn same_image_path(a: &str, b: &str) -> bool {
    let strip = |p: &str| p.strip_prefix(r"\\?\").unwrap_or(p).to_string();
    wire::win_fold(&wire::normalize(&strip(a))) == wire::win_fold(&wire::normalize(&strip(b)))
}

fn system32_conhost(system_root: &str) -> String {
    let root = system_root.trim_end_matches(['\\', '/']);
    format!("{root}\\System32\\conhost.exe")
}

/// True when `found` is the broker's (or a job member's) own System32 console host.
///
/// Pure decision: the caller supplies parent id and creation stamps (FILETIME ticks
/// or any comparable creation value). A missing fact fails closed (not own).
/// When `image_path` is known it must be `%SystemRoot%\System32\conhost.exe`;
/// when unknown, the list's bare name `conhost.exe` is enough for the name check.
pub fn is_own_console_host(
    found: &Found,
    image_path: Option<&str>,
    parent: Option<u32>,
    parent_created: Option<u64>,
    child_created: Option<u64>,
    broker_pid: u32,
    job_pids: &[u32],
    system_root: &str,
) -> bool {
    if !found.name.eq_ignore_ascii_case("conhost.exe") {
        return false;
    }
    if let Some(path) = image_path {
        if !same_image_path(path, &system32_conhost(system_root)) {
            return false;
        }
    }
    let Some(parent_pid) = parent else {
        return false;
    };
    if parent_pid != broker_pid && !job_pids.contains(&parent_pid) {
        return false;
    }
    match (parent_created, child_created) {
        (Some(parent_t), Some(child_t)) if parent_t < child_t => true,
        _ => false,
    }
}

fn creation_ticks(pid: u32) -> Option<u64> {
    let process = peer::open_limited(pid).ok()?;
    let zero = || FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut creation, mut exit, mut kernel, mut user) = (zero(), zero(), zero(), zero());
    if unsafe { GetProcessTimes(process.0, &mut creation, &mut exit, &mut kernel, &mut user) } == FALSE {
        return None;
    }
    Some(((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64)
}

/// Live check: parent via Toolhelp, creation times via GetProcessTimes, image via QueryFullProcessImageNameW.
fn looks_like_own_console_host(found: &Found, broker_pid: u32, job_pids: &[u32]) -> bool {
    if !found.name.eq_ignore_ascii_case("conhost.exe") {
        return false;
    }
    let parent = peer::parent_of(found.pid).ok();
    let child_created = creation_ticks(found.pid);
    let parent_created = parent.and_then(creation_ticks);
    let image_path = peer::open_limited(found.pid).ok().and_then(|h| peer::image_of(h.0).ok());
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    is_own_console_host(
        found,
        image_path.as_deref(),
        parent,
        parent_created,
        child_created,
        broker_pid,
        job_pids,
        &system_root,
    )
}

/// The processes of the slot account outside `allowed` (the broker and its jobs' members).
pub fn outside(slot: &Sid, allowed: &[u32]) -> Result<Vec<Found>, String> {
    let mut level = 1u32;
    let mut info: *mut WTS_PROCESS_INFO_EXW = null_mut();
    let mut count = 0u32;
    if unsafe { WTSEnumerateProcessesExW(null_mut(), &mut level, WTS_ANY_SESSION, &mut info, &mut count) } == FALSE {
        return Err(format!("WTSEnumerateProcessesExW failed (Win32 error {})", unsafe { GetLastError() }));
    }
    let me = unsafe { GetCurrentProcessId() };
    let mut found = Vec::new();
    for i in 0..count as usize {
        let p = unsafe { &*info.add(i) };
        if p.ProcessId == me || allowed.contains(&p.ProcessId) || p.pUserSid.is_null() {
            continue;
        }
        if slot.equals(p.pUserSid) {
            let candidate = Found { pid: p.ProcessId, session: p.SessionId, name: list_name(p.pProcessName) };
            // FreeConsole leaves the broker's own conhost outside every job briefly; a job
            // child's conhost may still be joining. Foreign conhosts stay outside.
            if looks_like_own_console_host(&candidate, me, allowed) {
                continue;
            }
            found.push(candidate);
        }
    }
    unsafe { WTSFreeMemoryExW(WTS_TYPE_PROCESS_INFO_LEVEL1, info as *mut c_void, count) };
    Ok(found)
}

/// The wait before the sweep's second look, in milliseconds: long enough for a starting child's
/// console host to show up in its job, short enough that the broker's lock is barely held.
pub const SECOND_LOOK_MS: u64 = 150;

/// The processes both looks found outside the jobs: the same process (id and image name) in each.
/// One that only the first look found was starting inside a job or has ended.
pub fn in_both(first: &[Found], second: &[Found]) -> Vec<Found> {
    second.iter().filter(|f| first.iter().any(|g| g.pid == f.pid && g.name.eq_ignore_ascii_case(&f.name))).cloned().collect()
}

/// The ids of the processes in `job` right now.
pub fn job_pids(job: HANDLE) -> Vec<u32> {
    // JOBOBJECT_BASIC_PROCESS_ID_LIST: two DWORDs, then ULONG_PTR ids.
    const MAX: usize = 1024;
    let mut buf = vec![0u64; 1 + MAX];
    let ok = unsafe {
        QueryInformationJobObject(job, JOB_OBJECT_BASIC_PROCESS_ID_LIST, buf.as_mut_ptr() as *mut c_void, (buf.len() * 8) as u32, null_mut())
    };
    if ok == FALSE {
        return Vec::new();
    }
    let listed = (buf[0] >> 32) as usize;
    buf[1..=listed.min(MAX)].iter().map(|id| *id as u32).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_process_of_the_account_outside_every_job_and_skips_allowed_ones() {
        // Wrong: the sweep opens each process to ask its user, and one that denies the
        // broker access is never counted. Here: this test process, of the same account.
        let token = crate::token::own_token(TOKEN_QUERY).unwrap();
        let me = crate::token::sid_text(crate::token::TokenSids::of(token.0).unwrap().user);
        let sid = Sid::parse(&me).unwrap();
        let mut child = std::process::Command::new("ping.exe").args(["-n", "5", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        let found = outside(&sid, &[]).unwrap();
        let skipped: Vec<u32> = outside(&sid, &[child.id()]).unwrap().iter().map(|f| f.pid).collect();
        let _ = child.kill();
        let _ = child.wait();
        let hit = found.iter().find(|f| f.pid == child.id()).unwrap_or_else(|| panic!("{found:?}"));
        // Wrong: the record loses the name the list gave, and a process that cannot be opened stays nameless.
        assert!(hit.name.eq_ignore_ascii_case("ping.exe"), "{hit:?}");
        assert!(!skipped.contains(&child.id()));
        // Wrong: a foreign SID matches anything.
        assert!(outside(&Sid::parse("S-1-5-21-1-2-3-4").unwrap(), &[]).unwrap().is_empty());
    }

    fn found(pid: u32, name: &str) -> Found {
        Found { pid, session: 0, name: name.into() }
    }

    #[test]
    fn only_a_process_both_looks_find_outside_counts() {
        let first = [found(10, "conhost.exe"), found(20, "cmd.exe"), found(30, "evil.exe")];
        let second = [found(20, "notepad.exe"), found(30, "EVIL.EXE"), found(40, "new.exe")];
        // Wrong: a console host that joined its job by the second look (10), or a process that only
        // the second look saw (40), locks the slot; a reused id with another image (20) counts as the same.
        assert_eq!(in_both(&first, &second), vec![found(30, "EVIL.EXE")]);
        // Wrong: a process outside on both looks is let go.
        assert_eq!(in_both(&first, &first), first.to_vec());
        assert!(in_both(&first, &[]).is_empty());
    }

    #[test]
    fn own_console_host_of_the_broker_is_skipped() {
        // Wrong: FreeConsole's dying conhost locks the slot at broker start.
        let host = found(50, "conhost.exe");
        let system = r"C:\Windows";
        let path = r"C:\Windows\System32\conhost.exe";
        assert!(is_own_console_host(&host, Some(path), Some(7), Some(100), Some(200), 7, &[], system));
        // Parent is a job member, not the broker itself.
        assert!(is_own_console_host(&host, Some(path), Some(9), Some(100), Some(200), 7, &[9], system));
        // Path unknown: the list name is enough when the parent facts hold.
        assert!(is_own_console_host(&host, None, Some(7), Some(100), Some(200), 7, &[], system));
        // \\?\ prefix and different casing still match System32\conhost.exe.
        assert!(is_own_console_host(
            &found(50, "CONHOST.EXE"),
            Some(r"\\?\C:\windows\system32\conhost.exe"),
            Some(7),
            Some(1),
            Some(2),
            7,
            &[],
            system,
        ));
    }

    #[test]
    fn foreign_or_reused_console_host_stays_outside() {
        let host = found(50, "conhost.exe");
        let system = r"C:\Windows";
        let path = r"C:\Windows\System32\conhost.exe";
        // Wrong: a conhost whose parent is neither the broker nor a job member is let go.
        assert!(!is_own_console_host(&host, Some(path), Some(99), Some(100), Some(200), 7, &[8, 9], system));
        // Wrong: a reused parent pid (parent created after the child) is treated as own.
        assert!(!is_own_console_host(&host, Some(path), Some(7), Some(300), Some(200), 7, &[], system));
        assert!(!is_own_console_host(&host, Some(path), Some(7), Some(200), Some(200), 7, &[], system));
        // Wrong: a missing creation time still skips (PID reuse cannot be ruled out).
        assert!(!is_own_console_host(&host, Some(path), Some(7), None, Some(200), 7, &[], system));
        assert!(!is_own_console_host(&host, Some(path), Some(7), Some(100), None, 7, &[], system));
        assert!(!is_own_console_host(&host, Some(path), None, Some(100), Some(200), 7, &[], system));
        // Wrong: a conhost outside System32, or another image, is skipped.
        assert!(!is_own_console_host(&host, Some(r"C:\Temp\conhost.exe"), Some(7), Some(100), Some(200), 7, &[], system));
        assert!(!is_own_console_host(&found(50, "cmd.exe"), Some(path), Some(7), Some(100), Some(200), 7, &[], system));
        assert!(!is_own_console_host(&found(50, "notepad.exe"), None, Some(7), Some(100), Some(200), 7, &[], system));
    }
}
