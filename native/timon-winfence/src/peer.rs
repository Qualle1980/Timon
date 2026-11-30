// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// Who is at the other end of the pipe (P16b slice 5, plan v3 §2.1 and §2.2).
//
// The broker checks the client: after the first message it impersonates the
// client (identification level only), reads the thread token's user and
// compares it with EqualSid against the operator SID of its policy; a
// restricted token is refused too (a write-guarded child of the operator is
// not the operator).
//
// The client checks the broker before it says anything: the pipe's server
// process id, that process's image path (must be the expected path), the
// SHA-256 of that file through BCrypt (must be the expected hash), and the
// process token's user (must be the expected slot SID, and not restricted).
//
// The broker also narrows who may touch it (§2.1): its process, its threads
// and its token get a protected DACL with SYSTEM all, the operator what the
// peer check needs, the slot account SYNCHRONIZE (token: TOKEN_QUERY) and
// OWNER RIGHTS read-control only, so a child of the slot can neither end,
// suspend, write nor duplicate the broker or its token.
use crate::ffi::*;
use crate::job::wide;
use crate::token::{Sid, Token, TokenSids};
use core::ffi::c_void;
use core::ptr::{null, null_mut};

fn last_error(step: &str) -> String {
    format!("{step} failed (Win32 error {})", unsafe { GetLastError() })
}

// SHA-256 ------------------------------------------------------------------------

struct Algorithm(HANDLE);
impl Drop for Algorithm {
    fn drop(&mut self) {
        unsafe { BCryptCloseAlgorithmProvider(self.0, 0) };
    }
}
struct Hash(HANDLE);
impl Drop for Hash {
    fn drop(&mut self) {
        unsafe { BCryptDestroyHash(self.0) };
    }
}

fn nt(step: &str, status: i32) -> Result<(), String> {
    if status < 0 { Err(format!("{step} failed (NTSTATUS {:#x})", status as u32)) } else { Ok(()) }
}

/// SHA-256 of `bytes` read in chunks from `read`.
fn sha256_of(mut read: impl FnMut(&mut [u8]) -> std::io::Result<usize>) -> Result<[u8; 32], String> {
    let mut alg: HANDLE = null_mut();
    nt("BCryptOpenAlgorithmProvider", unsafe { BCryptOpenAlgorithmProvider(&mut alg, wide("SHA256").as_ptr(), null(), 0) })?;
    let alg = Algorithm(alg);
    let mut hash: HANDLE = null_mut();
    nt("BCryptCreateHash", unsafe { BCryptCreateHash(alg.0, &mut hash, null_mut(), 0, null_mut(), 0, 0) })?;
    let hash = Hash(hash);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = read(&mut buf).map_err(|e| format!("cannot read the file to hash: {e}"))?;
        if n == 0 {
            break;
        }
        nt("BCryptHashData", unsafe { BCryptHashData(hash.0, buf.as_ptr(), n as u32, 0) })?;
    }
    let mut out = [0u8; 32];
    nt("BCryptFinishHash", unsafe { BCryptFinishHash(hash.0, out.as_mut_ptr(), 32, 0) })?;
    Ok(out)
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn sha256_bytes(bytes: &[u8]) -> Result<[u8; 32], String> {
    let mut rest = bytes;
    sha256_of(|buf| {
        let n = rest.len().min(buf.len());
        buf[..n].copy_from_slice(&rest[..n]);
        rest = &rest[n..];
        Ok(n)
    })
}

pub fn sha256_file(path: &str) -> Result<[u8; 32], String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|e| format!("cannot open {path:?}: {e}"))?;
    sha256_of(|buf| file.read(buf))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// Processes and tokens -----------------------------------------------------------

pub(crate) struct Handle(pub(crate) HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(self.0) };
        }
    }
}

pub(crate) fn open_limited(pid: u32) -> Result<Handle, String> {
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) };
    if h.is_null() {
        return Err(last_error("OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)"));
    }
    Ok(Handle(h))
}

pub(crate) fn image_of(process: HANDLE) -> Result<String, String> {
    let mut buf = vec![0u16; 32768];
    let mut size = buf.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut size) } == FALSE {
        return Err(last_error("QueryFullProcessImageNameW"));
    }
    Ok(String::from_utf16_lossy(&buf[..size as usize]))
}

/// True when the token's user is `expected`; Err names what is wrong.
fn token_is(token: HANDLE, expected: &Sid, who: &str) -> Result<(), String> {
    let sids = TokenSids::of(token)?;
    if !expected.equals(sids.user) {
        return Err(format!("{who} runs as {}, not as the expected account", crate::token::sid_text(sids.user)));
    }
    if unsafe { IsTokenRestricted(token) } != FALSE {
        return Err(format!("{who} runs with a restricted token"));
    }
    Ok(())
}

fn same_path(a: &str, b: &str) -> bool {
    let strip = |p: &str| p.strip_prefix(r"\\?\").unwrap_or(p).to_string();
    crate::wire::win_fold(&crate::wire::normalize(&strip(a))) == crate::wire::win_fold(&crate::wire::normalize(&strip(b)))
}

/// What the client expects of the broker (from the manifest, through Timon).
pub struct Expected<'a> {
    pub exe: &'a str,
    pub sha256: &'a str,
    pub slot: &'a Sid,
    /// The broker must be a child of the Task Scheduler service (its slot task).
    /// Off only for tests that start a broker themselves.
    pub task_parent: bool,
}

/// The parent process id of `pid`, from a process snapshot.
pub(crate) fn parent_of(pid: u32) -> Result<u32, String> {
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap == INVALID_HANDLE_VALUE {
        return Err(last_error("CreateToolhelp32Snapshot"));
    }
    let snap = Handle(snap);
    let mut entry: PROCESSENTRY32W = unsafe { core::mem::zeroed() };
    entry.dwSize = core::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut more = unsafe { Process32FirstW(snap.0, &mut entry) } != FALSE;
    while more {
        if entry.th32ProcessID == pid {
            return Ok(entry.th32ParentProcessID);
        }
        more = unsafe { Process32NextW(snap.0, &mut entry) } != FALSE;
    }
    Err(format!("process {pid} is not in the process list"))
}

struct Service(HANDLE);
impl Drop for Service {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CloseServiceHandle(self.0) };
        }
    }
}

/// The process id of the Task Scheduler service (`Schedule`); any user may ask.
fn schedule_pid() -> Result<u32, String> {
    let manager = Service(unsafe { OpenSCManagerW(null(), null(), SC_MANAGER_CONNECT) });
    if manager.0.is_null() {
        return Err(last_error("OpenSCManagerW"));
    }
    let service = Service(unsafe { OpenServiceW(manager.0, wide("Schedule").as_ptr(), SERVICE_QUERY_STATUS) });
    if service.0.is_null() {
        return Err(last_error("OpenServiceW(Schedule)"));
    }
    let mut status = SERVICE_STATUS_PROCESS::default();
    let mut needed = 0u32;
    let size = core::mem::size_of::<SERVICE_STATUS_PROCESS>() as u32;
    if unsafe { QueryServiceStatusEx(service.0, SC_STATUS_PROCESS_INFO, &mut status as *mut _ as *mut u8, size, &mut needed) } == FALSE {
        return Err(last_error("QueryServiceStatusEx(Schedule)"));
    }
    if status.dwProcessId == 0 {
        return Err("the Task Scheduler service is not running".into());
    }
    Ok(status.dwProcessId)
}

/// The client's check of the server end of `pipe`, before any message.
pub fn check_server(pipe: &crate::pipe::Pipe, expected: &Expected) -> Result<(), String> {
    let pid = pipe.server_pid().map_err(|e| format!("GetNamedPipeServerProcessId failed (Win32 error {e})"))?;
    let process = open_limited(pid)?;
    let image = image_of(process.0)?;
    if !same_path(&image, expected.exe) {
        return Err(format!("the broker is {image:?}, not {:?}", expected.exe));
    }
    let digest = hex(&sha256_file(&image)?);
    if !digest.eq_ignore_ascii_case(expected.sha256) {
        return Err(format!("the broker's file has SHA-256 {digest}, not the expected one"));
    }
    let mut token: HANDLE = null_mut();
    if unsafe { OpenProcessToken(process.0, TOKEN_QUERY, &mut token) } == FALSE {
        return Err(last_error("OpenProcessToken(broker)"));
    }
    let token = Token(token);
    token_is(token.0, expected.slot, "the broker")?;
    // Path, hash and account match a copy a slot child starts itself while the
    // real broker is down (same file, same account). The slot task's broker is
    // a child of the Task Scheduler service; a copy from a mission has a mission
    // process as parent, and two live processes never share an id.
    // (IsProcessInJob cannot tell them apart: Task Scheduler puts its tasks in
    // a job too, measured in Lauf B.)
    if expected.task_parent {
        let parent = parent_of(pid)?;
        let schedule = schedule_pid()?;
        if parent != schedule {
            return Err(format!("the broker (pid {pid}) was not started by the Task Scheduler (its parent is pid {parent})"));
        }
    }
    Ok(())
}

/// The broker's check of the client at the other end of `pipe` (one message
/// must have been read). Leaves no impersonation behind: a failed revert ends the broker.
pub fn check_client(pipe: HANDLE, operator: &Sid) -> Result<(), String> {
    if unsafe { ImpersonateNamedPipeClient(pipe) } == FALSE {
        return Err(last_error("ImpersonateNamedPipeClient"));
    }
    let mut token: HANDLE = null_mut();
    let mut opened = unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &mut token) } != FALSE;
    let first_error = unsafe { GetLastError() };
    if !opened {
        // The process context may lack TOKEN_QUERY on the client's token (another account): ask as the client.
        opened = unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, FALSE, &mut token) } != FALSE;
    }
    if unsafe { RevertToSelf() } == FALSE {
        // Serving on as the client would be worse than stopping.
        eprintln!("timon-winfence broker: RevertToSelf failed (Win32 error {}); stopping", unsafe { GetLastError() });
        std::process::exit(crate::job::EXIT_OS_ERROR);
    }
    if !opened {
        return Err(format!("OpenThreadToken(client) failed (Win32 error {first_error})"));
    }
    let token = Token(token);
    token_is(token.0, operator, "the client")
}

// DACLs of the broker itself ------------------------------------------------------

fn set_dacl(handle: HANDLE, sddl: &str, what: &str) -> Result<(), String> {
    let mut sd: *mut c_void = null_mut();
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl).as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) } == FALSE {
        return Err(last_error("ConvertStringSecurityDescriptorToSecurityDescriptorW"));
    }
    let (mut present, mut defaulted, mut dacl): (BOOL, BOOL, *mut ACL) = (FALSE, FALSE, null_mut());
    let result = if unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) } == FALSE || present == FALSE {
        Err(last_error("GetSecurityDescriptorDacl"))
    } else {
        match unsafe {
            SetSecurityInfo(handle, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, null_mut(), null_mut(), dacl,
                null_mut())
        } {
            0 => Ok(()),
            err => Err(format!("SetSecurityInfo({what} DACL) failed (Win32 error {err})")),
        }
    };
    unsafe { LocalFree(sd) };
    result
}

/// SDDL of the broker process: the operator may query and wait (the peer check), the slot only wait.
pub fn process_sddl(operator: &str, slot: &str) -> String {
    format!("D:P(A;;0x1fffff;;;SY)(A;;0x101000;;;{operator})(A;;0x100000;;;{slot})(A;;RC;;;OW)")
}
pub fn thread_sddl(slot: &str) -> String {
    format!("D:P(A;;0x1fffff;;;SY)(A;;0x100000;;;{slot})(A;;RC;;;OW)")
}
pub fn token_sddl(operator: &str, slot: &str) -> String {
    format!("D:P(A;;0xf01ff;;;SY)(A;;0x8;;;{operator})(A;;0x8;;;{slot})(A;;RC;;;OW)")
}

/// The calling thread's DACL (every broker thread calls this first).
pub fn harden_thread(slot: &str) -> Result<(), String> {
    set_dacl(unsafe { GetCurrentThread() }, &thread_sddl(slot), "thread")
}

/// Opens the own token for what launching needs, keeps the handle, then
/// narrows the DACLs of process, token and calling thread (plan v3 §2.1).
pub fn harden_broker(operator: &str, slot: &str) -> Result<Token, String> {
    let kept = crate::token::own_token(crate::token::OWN_TOKEN_ACCESS)?;
    set_dacl(unsafe { GetCurrentProcess() }, &process_sddl(operator, slot), "process")?;
    let writable = crate::token::own_token(WRITE_DAC)?;
    set_dacl(writable.0, &token_sddl(operator, slot), "token")?;
    harden_thread(slot)?;
    Ok(kept)
}

/// The DACL of a kernel object as SDDL (the broker reports its pipe's).
pub fn dacl_sddl(handle: HANDLE) -> String {
    let (mut dacl, mut sd): (*mut ACL, *mut c_void) = (null_mut(), null_mut());
    if unsafe { GetSecurityInfo(handle, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl, null_mut(), &mut sd) } != 0 {
        return "?".into();
    }
    let (mut text, mut len): (*mut u16, u32) = (null_mut(), 0);
    let mut out = String::from("?");
    if unsafe { ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION_1, DACL_SECURITY_INFORMATION, &mut text, &mut len) } != FALSE {
        out = String::from_utf16_lossy(unsafe { core::slice::from_raw_parts(text, len as usize) }).trim_end_matches('\0').to_string();
        unsafe { LocalFree(text as *mut c_void) };
    }
    unsafe { LocalFree(sd) };
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_through_bcrypt_matches_the_published_vectors() {
        // Wrong: a hash of the wrong length or algorithm, and every broker (or none) passes the check.
        assert_eq!(hex(&sha256_bytes(b"abc").unwrap()), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(hex(&sha256_bytes(b"").unwrap()), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        let long = vec![b'a'; 200_000];
        assert_eq!(hex(&sha256_bytes(&long).unwrap()).len(), 64);
    }

    #[test]
    fn paths_compare_as_windows_does() {
        // Wrong: `\\?\C:\x` or a lower-case drive reads as another broker, or `C:\x2` as `C:\x`.
        assert!(same_path(r"\\?\C:\Program Files\Timon\x.exe", r"c:\program files\timon\X.EXE"));
        assert!(!same_path(r"C:\Timon\x.exe", r"C:\Timon\x2.exe"));
    }

    #[test]
    fn the_brokers_dacls_give_the_slot_nothing_but_waiting() {
        // Wrong: the slot (the child's account) keeps PROCESS_TERMINATE or TOKEN_DUPLICATE on its broker.
        let p = process_sddl("S-1-5-21-1-1-1-1", "S-1-5-21-2-2-2-2");
        assert!(p.contains("(A;;0x100000;;;S-1-5-21-2-2-2-2)") && p.starts_with("D:P("), "{p}");
        let t = token_sddl("S-1-5-21-1-1-1-1", "S-1-5-21-2-2-2-2");
        assert!(t.contains("(A;;0x8;;;S-1-5-21-2-2-2-2)"), "{t}");
        assert!(thread_sddl("S-1-5-21-2-2-2-2").contains("(A;;0x100000;;;S-1-5-21-2-2-2-2)"));
    }
}
