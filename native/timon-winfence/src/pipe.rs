// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// The broker's named pipe (P16b slice 5, plan v3 §2.2): one name per slot,
// `\\.\pipe\timon-winfence-...`, created first by the broker
// (FILE_FLAG_FIRST_PIPE_INSTANCE: a name someone else holds stops the
// broker), local clients only (PIPE_REJECT_REMOTE_CLIENTS), and a DACL that
// gives the slot account the instance rights, the operator read, write and
// attributes only (never FILE_CREATE_PIPE_INSTANCE, which FILE_GENERIC_WRITE
// holds), and nobody else anything: not Everyone, not the logon SID, not a
// capability SID, so a write-restricted child can neither open the pipe nor
// add an instance of its own.
//
// Both ends are overlapped: one thread reads frames while another writes
// them, which a synchronous handle would serialise into a deadlock.
use crate::ffi::*;
use crate::frame::{self, Frame, FrameError};
use crate::job::wide;
use core::ffi::c_void;
use core::mem::zeroed;
use core::ptr::{null, null_mut};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Concurrent connections the broker serves (and so instances it creates).
pub const INSTANCES: u32 = 4;
const BUFFER: u32 = 64 * 1024;

/// Rights of the operator on the pipe: read, write, attributes, synchronize.
pub const OPERATOR_PIPE_RIGHTS: DWORD = FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
/// Rights of the slot account: FILE_GENERIC_READ | FILE_GENERIC_WRITE (instance rights included).
pub const SLOT_PIPE_RIGHTS: DWORD = 0x0012_019F;

pub fn name_ok(name: &str) -> bool {
    name.len() <= 80 && name.starts_with("timon-winfence-") && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub fn full_name(name: &str) -> String {
    format!(r"\\.\pipe\{name}")
}

/// The pipe's DACL: SYSTEM all, the slot instance rights, the operator
/// OPERATOR_PIPE_RIGHTS, OWNER RIGHTS read-control only (so the owner gets no
/// implicit WRITE_DAC). Protected: nothing is inherited.
pub fn pipe_sddl(operator: &str, slot: &str) -> String {
    format!("D:P(A;;0x1f01ff;;;SY)(A;;{SLOT_PIPE_RIGHTS:#x};;;{slot})(A;;{OPERATOR_PIPE_RIGHTS:#x};;;{operator})(A;;RC;;;OW)")
}

fn last_error() -> u32 {
    unsafe { GetLastError() }
}

pub struct Pipe {
    handle: HANDLE,
    send_lock: Mutex<()>,
}

// The handle is a kernel object; overlapped I/O on it is safe from several threads.
unsafe impl Send for Pipe {}
unsafe impl Sync for Pipe {}

impl Drop for Pipe {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.handle) };
    }
}

#[derive(Debug)]
pub enum ReadError {
    /// The peer went away or the read was cancelled (Win32 error, shown in messages).
    Gone(#[allow(dead_code)] u32),
    Bad(FrameError),
}

impl Pipe {
    pub fn handle(&self) -> HANDLE {
        self.handle
    }

    /// One server instance; `first` sets FILE_FLAG_FIRST_PIPE_INSTANCE.
    pub fn create(name: &str, sddl: &str, first: bool) -> Result<Pipe, u32> {
        let mut sd: *mut c_void = null_mut();
        if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl).as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) } == FALSE {
            return Err(last_error());
        }
        let mut sa = SECURITY_ATTRIBUTES { nLength: core::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd, bInheritHandle: FALSE };
        let open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 };
        let handle = unsafe {
            CreateNamedPipeW(wide(&full_name(name)).as_ptr(), open_mode, PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS, INSTANCES, BUFFER, BUFFER, 0,
                &mut sa as *mut _ as *mut c_void)
        };
        let err = last_error();
        unsafe { LocalFree(sd) };
        if handle == INVALID_HANDLE_VALUE {
            return Err(err);
        }
        Ok(Pipe { handle, send_lock: Mutex::new(()) })
    }

    /// The client end, for identification only (the broker may learn who we are, never act as us).
    /// A busy pipe is retried for up to two seconds.
    pub fn open(path: &str) -> Result<Pipe, u32> {
        let started = std::time::Instant::now();
        loop {
            let handle = unsafe {
                CreateFileW(wide(path).as_ptr(), OPERATOR_PIPE_RIGHTS, 0, null_mut(), OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, null_mut())
            };
            if handle != INVALID_HANDLE_VALUE {
                return Ok(Pipe { handle, send_lock: Mutex::new(()) });
            }
            let err = last_error();
            if err != ERROR_PIPE_BUSY || started.elapsed() > std::time::Duration::from_secs(2) {
                return Err(err);
            }
            unsafe { Sleep(50) };
        }
    }

    /// Waits for a client on this instance.
    pub fn accept(&self) -> Result<(), u32> {
        self.overlapped(|ov| unsafe { ConnectNamedPipe(self.handle, ov) }).map(|_| ()).or_else(|e| if e == ERROR_PIPE_CONNECTED { Ok(()) } else { Err(e) })
    }

    /// Runs one overlapped call and waits for it; returns the bytes moved.
    fn overlapped(&self, call: impl FnOnce(*mut OVERLAPPED) -> BOOL) -> Result<u32, u32> {
        let event = unsafe { CreateEventW(null_mut(), TRUE, FALSE, null()) };
        if event.is_null() {
            return Err(last_error());
        }
        let mut ov: OVERLAPPED = unsafe { zeroed() };
        ov.hEvent = event;
        let started = call(&mut ov);
        let result = if started == FALSE && last_error() != ERROR_IO_PENDING {
            Err(last_error())
        } else {
            let mut n = 0u32;
            if unsafe { GetOverlappedResult(self.handle, &mut ov, &mut n, TRUE) } == FALSE { Err(last_error()) } else { Ok(n) }
        };
        unsafe { CloseHandle(event) };
        result
    }

    fn read_exact(&self, buf: &mut [u8]) -> Result<(), u32> {
        let mut at = 0;
        while at < buf.len() {
            let rest = &mut buf[at..];
            let n = self.overlapped(|ov| unsafe { ReadFile(self.handle, rest.as_mut_ptr(), rest.len() as u32, null_mut(), ov) })?;
            if n == 0 {
                return Err(ERROR_BROKEN_PIPE);
            }
            at += n as usize;
        }
        Ok(())
    }

    fn write_all(&self, buf: &[u8]) -> Result<(), u32> {
        let mut at = 0;
        while at < buf.len() {
            let rest = &buf[at..];
            let n = self.overlapped(|ov| unsafe { WriteFile(self.handle, rest.as_ptr(), rest.len() as u32, null_mut(), ov as *mut c_void) })?;
            if n == 0 {
                return Err(ERROR_BROKEN_PIPE);
            }
            at += n as usize;
        }
        Ok(())
    }

    /// The four length bytes of the next frame (the broker checks its peer after them).
    pub fn read_prefix(&self) -> Result<[u8; 4], ReadError> {
        let mut prefix = [0u8; 4];
        self.read_exact(&mut prefix).map_err(ReadError::Gone)?;
        Ok(prefix)
    }

    /// Same as `read_prefix`, but the whole four-byte read must finish within `ms`
    /// (one deadline across partial reads). A silent client is cut loose so the
    /// pipe instance can serve again.
    pub fn read_prefix_within(&self, ms: u32) -> Result<[u8; 4], ReadError> {
        let mut prefix = [0u8; 4];
        let deadline = Instant::now() + Duration::from_millis(ms as u64);
        let mut at = 0;
        while at < 4 {
            let remaining = match deadline.checked_duration_since(Instant::now()) {
                Some(left) if !left.is_zero() => left.as_millis().min(u32::MAX as u128) as u32,
                _ => return Err(ReadError::Gone(WAIT_TIMEOUT)),
            };
            let rest = &mut prefix[at..];
            let event = unsafe { CreateEventW(null_mut(), TRUE, FALSE, null()) };
            if event.is_null() {
                return Err(ReadError::Gone(last_error()));
            }
            let mut ov: OVERLAPPED = unsafe { zeroed() };
            ov.hEvent = event;
            let started = unsafe { ReadFile(self.handle, rest.as_mut_ptr(), rest.len() as u32, null_mut(), &mut ov) };
            if started == FALSE && last_error() != ERROR_IO_PENDING {
                let err = last_error();
                unsafe { CloseHandle(event) };
                return Err(ReadError::Gone(err));
            }
            let wait = unsafe { WaitForSingleObject(event, remaining) };
            if wait != WAIT_OBJECT_0 {
                unsafe { CancelIoEx(self.handle, &mut ov) };
                let mut n = 0u32;
                unsafe { GetOverlappedResult(self.handle, &mut ov, &mut n, TRUE) };
                unsafe { CloseHandle(event) };
                return Err(ReadError::Gone(WAIT_TIMEOUT));
            }
            let mut n = 0u32;
            if unsafe { GetOverlappedResult(self.handle, &mut ov, &mut n, FALSE) } == FALSE {
                let err = last_error();
                unsafe { CloseHandle(event) };
                return Err(ReadError::Gone(err));
            }
            unsafe { CloseHandle(event) };
            if n == 0 {
                return Err(ReadError::Gone(ERROR_BROKEN_PIPE));
            }
            at += n as usize;
        }
        Ok(prefix)
    }

    /// The body a prefix announced; a frame past the limit is refused unread.
    pub fn read_body(&self, prefix: [u8; 4]) -> Result<Frame, ReadError> {
        let n = frame::body_length(prefix).map_err(ReadError::Bad)?;
        let mut body = vec![0u8; n];
        self.read_exact(&mut body).map_err(|e| ReadError::Gone(e))?;
        frame::decode_body(&body).map_err(ReadError::Bad)
    }

    pub fn read_frame(&self) -> Result<Frame, ReadError> {
        let prefix = self.read_prefix()?;
        self.read_body(prefix)
    }

    /// Writes one whole frame; frames from several threads never interleave.
    pub fn send(&self, f: &Frame) -> Result<(), u32> {
        let bytes = match frame::encode(f) {
            Ok(b) => b,
            // A frame we cannot encode is our own bug: say so instead of sending nothing.
            Err(e) => frame::encode(&Frame::error("os_error", &format!("cannot encode {}: {}", f.kind, e.detail))).expect("an error frame encodes"),
        };
        let _guard = self.send_lock.lock().unwrap_or_else(|p| p.into_inner());
        self.write_all(&bytes)
    }

    /// Ends every pending read or write on this pipe (another thread's included).
    pub fn cancel(&self) {
        unsafe { CancelIoEx(self.handle, null_mut()) };
    }

    /// After a last frame: waits up to `ms` for the client to close (having
    /// read it), since closing first could discard what it has not read yet.
    pub fn linger(&self, ms: u32) {
        let event = unsafe { CreateEventW(null_mut(), TRUE, FALSE, null()) };
        if event.is_null() {
            return;
        }
        let mut ov: OVERLAPPED = unsafe { zeroed() };
        ov.hEvent = event;
        let mut byte = [0u8; 1];
        let started = unsafe { ReadFile(self.handle, byte.as_mut_ptr(), 1, null_mut(), &mut ov) };
        if started != FALSE || last_error() == ERROR_IO_PENDING {
            if unsafe { WaitForSingleObject(event, ms) } != WAIT_OBJECT_0 {
                unsafe { CancelIoEx(self.handle, &mut ov) };
            }
            let mut n = 0u32;
            unsafe { GetOverlappedResult(self.handle, &mut ov, &mut n, TRUE) };
        }
        unsafe { CloseHandle(event) };
    }

    pub fn disconnect(&self) {
        unsafe { DisconnectNamedPipe(self.handle) };
    }

    /// The process id at the server end (the client's peer check starts here).
    pub fn server_pid(&self) -> Result<u32, u32> {
        let mut pid = 0u32;
        if unsafe { GetNamedPipeServerProcessId(self.handle, &mut pid) } == FALSE {
            return Err(last_error());
        }
        Ok(pid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_operator_never_gets_the_instance_right() {
        // Wrong: the operator gets FILE_GENERIC_WRITE, which holds FILE_CREATE_PIPE_INSTANCE,
        // and any process of the operator can add an instance and pose as the broker.
        assert_eq!(OPERATOR_PIPE_RIGHTS & FILE_CREATE_PIPE_INSTANCE, 0);
        assert_eq!(OPERATOR_PIPE_RIGHTS, 0x0010_0083);
        assert_ne!(SLOT_PIPE_RIGHTS & FILE_CREATE_PIPE_INSTANCE, 0);
        let sddl = pipe_sddl("S-1-5-21-1-2-3-4", "S-1-5-21-5-6-7-8");
        assert!(sddl.starts_with("D:P("), "{sddl}");
        // Wrong: a group every token holds (Everyone, the logon SID, Users) gets any right.
        for group in [";WD)", ";AU)", ";BU)", ";IU)", "S-1-5-5-"] {
            assert!(!sddl.contains(group), "{sddl}");
        }
    }

    #[test]
    fn a_pipe_name_is_the_brokers_own_form_only() {
        // Wrong: a policy names another program's pipe (or a path) and the broker serves on it.
        assert!(name_ok("timon-winfence-w1-0a1b2c"));
        assert!(!name_ok("timon-winfence-w1\\..\\x"));
        assert!(!name_ok("other-pipe"));
        assert!(!name_ok(&format!("timon-winfence-{}", "a".repeat(80))));
    }
}
