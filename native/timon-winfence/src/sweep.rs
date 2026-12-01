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
use crate::ffi::*;
use crate::token::Sid;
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
            found.push(Found { pid: p.ProcessId, session: p.SessionId, name: list_name(p.pProcessName) });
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
}
