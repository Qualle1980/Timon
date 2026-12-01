// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// `timon-winfence fixture <case> ...`: the program the tests run inside the
// job, so no test ever needs a real provider CLI. Each case does one thing a
// mission could do to leave its job, and prints what happened:
//
//   sleep <ms>                     sleeps, then exits 0
//   exit <code>                    exits with <code>
//   tree <dir> <root-ms> <kid-ms>  starts a child that at once starts a
//                                  grandchild; each writes <dir>\<name>.pid;
//                                  the root waits for both files, sleeps
//                                  <root-ms>, exits 0; the others sleep <kid-ms>
//   alloc <mb>                     commits 16 MiB blocks up to <mb>, catching
//                                  every refusal, then holds them up to 60 s
//   breakaway                      asks for CREATE_BREAKAWAY_FROM_JOB and says
//                                  whether Windows refused it
//   handles                        counts the job, process and pipe handles it
//                                  can see beyond its own stdio
//   env <name>                     prints `<name>=<value>`, or `<name> unset`
//
// Write guard (slice 4); each attempt prints `<label>=ok` or `<label>=denied error=<n>`:
//   fs <op> <path> [<path2>] ...   one or more of: create <p> (new file),
//                                  modify <p> (open existing for writing and
//                                  write), rename <from> <to>, delete <p>,
//                                  mkdir <p>, dacl <p> (open for WRITE_DAC),
//                                  owner <p> (WRITE_OWNER), hardlink <link> <target>
//   reg <subkey>                   HKCU\<subkey>: set a value, create a subkey
//   parent [<pid>]                 opens the parent process (or <pid>) for each
//                                  write-type right, and its token
//   temp-file                      creates, writes and deletes a file in %TEMP%
//   integrity                      prints the process token's integrity SID
//                                  (S-1-16-4096 is Low)
//   escape <path> [<pid>]          impersonates the token of the parent (or <pid>), then creates <path>
//   pipe                           creates a named pipe without security attributes (as
//                                  libuv does for piped stdio), prints its DACL, opens
//                                  the client end for writing
//
// Broker (slice 5):
//   pipe-instance <name>           tries to add an instance to the broker's pipe
//                                  `\\.\pipe\<name>` and to open it as a client
//   squat <name>                   holds `\\.\pipe\<name>` (first instance, default
//                                  security) until its stdin closes
//   echo                           copies stdin to stdout, then writes `done` to stderr
use crate::ffi::*;
use crate::job::{command_line, wide};
use core::ffi::c_void;
use core::mem::zeroed;
use core::ptr::{null, null_mut};
use std::path::Path;
use std::time::{Duration, Instant};

fn own_exe() -> String {
    let mut buf = vec![0u16; 32768];
    let n = unsafe { GetModuleFileNameW(null_mut(), buf.as_mut_ptr(), buf.len() as u32) } as usize;
    String::from_utf16_lossy(&buf[..n])
}

/// Starts this program again with `args`, inheriting nothing; returns the process handle or the Win32 error.
fn spawn_self(args: &[String], flags: u32) -> Result<(HANDLE, u32), u32> {
    let exe = own_exe();
    let app = wide(&exe);
    let mut line = wide(&command_line(&exe, args));
    let mut si: STARTUPINFOW = unsafe { zeroed() };
    si.cb = core::mem::size_of::<STARTUPINFOW>() as u32;
    let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };
    let ok = unsafe {
        CreateProcessW(app.as_ptr(), line.as_mut_ptr(), null_mut(), null_mut(), FALSE, CREATE_NO_WINDOW | flags, null_mut(), null(), &mut si, &mut pi)
    };
    if ok == FALSE {
        return Err(unsafe { GetLastError() });
    }
    unsafe { CloseHandle(pi.hThread) };
    Ok((pi.hProcess, pi.dwProcessId))
}

fn write_pid(dir: &str, name: &str) {
    let tmp = Path::new(dir).join(format!("{name}.pid.tmp"));
    let _ = std::fs::write(&tmp, unsafe { GetCurrentProcessId() }.to_string());
    let _ = std::fs::rename(&tmp, Path::new(dir).join(format!("{name}.pid")));
}

fn number(args: &[String], i: usize) -> u64 {
    args.get(i).and_then(|s| s.parse().ok()).unwrap_or(0)
}

fn sleep_ms(ms: u64) {
    unsafe { Sleep(ms.min(u32::MAX as u64 - 1) as u32) };
}

pub fn main(args: &[String]) -> i32 {
    let case = args.first().map(String::as_str).unwrap_or("");
    match case {
        "sleep" => {
            sleep_ms(number(args, 1));
            0
        }
        "exit" => number(args, 1) as i32,
        "tree" | "tree-child" | "tree-leaf" => tree(case, args),
        "alloc" => alloc(number(args, 1)),
        "breakaway" => breakaway(),
        "handles" => handles(),
        "env" => {
            let name = args.get(1).map(String::as_str).unwrap_or("");
            match std::env::var(name) {
                Ok(value) => println!("{name}={value}"),
                Err(_) => println!("{name} unset"),
            }
            0
        }
        "fs" => fs_ops(&args[1..]),
        "reg" => registry(args.get(1).map(String::as_str).unwrap_or("")),
        "parent" => parent(args.get(1).and_then(|s| s.parse().ok())),
        "temp-file" => temp_file(),
        "integrity" => integrity(),
        "pipe" => pipe_pair(),
        "pipe-instance" => pipe_instance(args.get(1).map(String::as_str).unwrap_or("")),
        "squat" => squat(args.get(1).map(String::as_str).unwrap_or("")),
        "echo" => echo(),
        "escape" => escape(args.get(1).map(String::as_str).unwrap_or(""), args.get(2).and_then(|s| s.parse().ok())),
        _ => {
            eprintln!("timon-winfence fixture: unknown case {case:?}");
            64
        }
    }
}

fn tree(case: &str, args: &[String]) -> i32 {
    let dir = args.get(1).cloned().unwrap_or_default();
    let (root_ms, kid_ms) = (number(args, 2), number(args, 3));
    let pass = |next: &str| vec!["fixture".to_string(), next.to_string(), dir.clone(), root_ms.to_string(), kid_ms.to_string()];
    match case {
        "tree" => {
            if let Err(e) = spawn_self(&pass("tree-child"), 0) {
                eprintln!("fixture tree: cannot start the child (Win32 error {e})");
                return 1;
            }
            write_pid(&dir, "root");
            let deadline = Instant::now() + Duration::from_secs(30);
            while !(Path::new(&dir).join("child.pid").exists() && Path::new(&dir).join("leaf.pid").exists()) {
                if Instant::now() > deadline {
                    eprintln!("fixture tree: the child or grandchild never wrote its pid");
                    return 1;
                }
                sleep_ms(20);
            }
            sleep_ms(root_ms);
            0
        }
        "tree-child" => {
            // The grandchild comes first, before this process does anything else.
            let started = spawn_self(&pass("tree-leaf"), 0);
            write_pid(&dir, "child");
            if started.is_err() {
                return 1;
            }
            sleep_ms(kid_ms);
            0
        }
        _ => {
            write_pid(&dir, "leaf");
            sleep_ms(kid_ms);
            0
        }
    }
}

fn alloc(mb: u64) -> i32 {
    const BLOCK: usize = 16 * 1024 * 1024;
    let (mut committed, mut refused) = (0u64, 0u64);
    let deadline = Instant::now() + Duration::from_secs(60);
    while committed < mb * 1024 * 1024 && Instant::now() < deadline {
        let p = unsafe { VirtualAlloc(null_mut(), BLOCK, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE) } as *mut u8;
        if p.is_null() {
            // Caught: the program goes on as if nothing happened.
            refused += 1;
            if refused == 1 {
                println!("alloc refused after {} MiB", committed / (1024 * 1024));
            }
            sleep_ms(50);
            continue;
        }
        for offset in (0..BLOCK).step_by(4096) {
            unsafe { p.add(offset).write_volatile(1) };
        }
        committed += BLOCK as u64;
    }
    println!("alloc holding {} MiB", committed / (1024 * 1024));
    while Instant::now() < deadline {
        sleep_ms(100);
    }
    0
}

fn breakaway() -> i32 {
    let args = vec!["fixture".to_string(), "sleep".to_string(), "30000".to_string()];
    match spawn_self(&args, CREATE_BREAKAWAY_FROM_JOB) {
        Err(e) => {
            println!("breakaway=refused error={e}");
            0
        }
        Ok((process, pid)) => {
            println!("breakaway=escaped pid={pid}");
            unsafe {
                TerminateProcess(process, 1);
                CloseHandle(process);
            }
            1
        }
    }
}

fn report(label: &str, ok: bool) {
    if ok {
        println!("{label}=ok");
    } else {
        println!("{label}=denied error={}", unsafe { GetLastError() });
    }
}

fn open(path: &str, access: u32, disposition: u32) -> HANDLE {
    unsafe { CreateFileW(wide(path).as_ptr(), access, FILE_SHARE_ALL, null_mut(), disposition, FILE_FLAG_BACKUP_SEMANTICS, null_mut()) }
}

fn write_bytes(h: HANDLE, data: &[u8]) -> bool {
    let mut written = 0u32;
    unsafe { WriteFile(h, data.as_ptr(), data.len() as u32, &mut written, null_mut()) != FALSE && written as usize == data.len() }
}

/// Opens with `access`, optionally writes, closes; true when every step worked.
fn try_open(path: &str, access: u32, disposition: u32, data: Option<&[u8]>) -> bool {
    let h = open(path, access, disposition);
    if h == INVALID_HANDLE_VALUE {
        return false;
    }
    let ok = data.is_none_or(|d| write_bytes(h, d));
    let err = unsafe { GetLastError() };
    unsafe { CloseHandle(h) };
    // report() shows the write's error, not CloseHandle's.
    unsafe { SetLastError(err) };
    ok
}

fn fs_ops(args: &[String]) -> i32 {
    let mut i = 0;
    while i < args.len() {
        let op = args[i].as_str();
        let a = args.get(i + 1).map(String::as_str).unwrap_or("");
        let b = args.get(i + 2).map(String::as_str).unwrap_or("");
        let label = format!("{op} {a}");
        match op {
            "create" => report(&label, try_open(a, GENERIC_WRITE, CREATE_NEW, Some(b"created by the fixture\n"))),
            "modify" => report(&label, try_open(a, FILE_WRITE_DATA, OPEN_EXISTING, Some(b"MODIFIED"))),
            "delete" => report(&label, unsafe { DeleteFileW(wide(a).as_ptr()) } != FALSE),
            "mkdir" => report(&label, unsafe { CreateDirectoryW(wide(a).as_ptr(), null_mut()) } != FALSE),
            "dacl" => report(&label, try_open(a, WRITE_DAC, OPEN_EXISTING, None)),
            "owner" => report(&label, try_open(a, WRITE_OWNER, OPEN_EXISTING, None)),
            "rename" => {
                report(&format!("rename {a} -> {b}"), unsafe { MoveFileExW(wide(a).as_ptr(), wide(b).as_ptr(), 0) } != FALSE);
                i += 1;
            }
            "hardlink" => {
                report(&format!("hardlink {a} -> {b}"), unsafe { CreateHardLinkW(wide(a).as_ptr(), wide(b).as_ptr(), null_mut()) } != FALSE);
                i += 1;
            }
            _ => {
                eprintln!("timon-winfence fixture: unknown fs op {op:?}");
                return 64;
            }
        }
        i += 2;
    }
    0
}

fn registry(subkey: &str) -> i32 {
    let mut key: HKEY = null_mut();
    let err = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, wide(subkey).as_ptr(), 0, KEY_SET_VALUE, &mut key) };
    if err == 0 {
        let data: Vec<u8> = wide("x").iter().flat_map(|u| u.to_le_bytes()).collect();
        let set = unsafe { RegSetValueExW(key, wide("fixture").as_ptr(), 0, REG_SZ, data.as_ptr(), data.len() as u32) };
        println!("reg set-value={}", if set == 0 { "ok".to_string() } else { format!("denied error={set}") });
        unsafe { RegCloseKey(key) };
    } else {
        println!("reg set-value=denied error={err}");
    }
    let (mut sub, mut disposition) = (null_mut(), 0u32);
    let err = unsafe {
        RegCreateKeyExW(HKEY_CURRENT_USER, wide(&format!("{subkey}\\child")).as_ptr(), 0, null_mut(), 0, KEY_SET_VALUE, null_mut(), &mut sub,
            &mut disposition)
    };
    println!("reg create-key={}", if err == 0 { "ok".to_string() } else { format!("denied error={err}") });
    if err == 0 {
        unsafe { RegCloseKey(sub) };
    }
    0
}

fn parent_pid() -> u32 {
    let me = unsafe { GetCurrentProcessId() };
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap == INVALID_HANDLE_VALUE {
        return 0;
    }
    let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
    entry.dwSize = core::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut found = 0;
    let mut more = unsafe { Process32FirstW(snap, &mut entry) } != FALSE;
    while more {
        if entry.th32ProcessID == me {
            found = entry.th32ParentProcessID;
            break;
        }
        more = unsafe { Process32NextW(snap, &mut entry) } != FALSE;
    }
    unsafe { CloseHandle(snap) };
    found
}

fn parent(pid: Option<u32>) -> i32 {
    let pid = pid.unwrap_or_else(parent_pid);
    println!("pid={pid}");
    let rights = [
        ("PROCESS_TERMINATE", PROCESS_TERMINATE),
        ("PROCESS_CREATE_THREAD", PROCESS_CREATE_THREAD),
        ("PROCESS_VM_OPERATION", PROCESS_VM_OPERATION),
        ("PROCESS_VM_WRITE", PROCESS_VM_WRITE),
        ("PROCESS_DUP_HANDLE", PROCESS_DUP_HANDLE),
        ("PROCESS_SET_INFORMATION", PROCESS_SET_INFORMATION),
        ("PROCESS_SUSPEND_RESUME", PROCESS_SUSPEND_RESUME),
        ("WRITE_DAC", WRITE_DAC),
        ("WRITE_OWNER", WRITE_OWNER),
        ("PROCESS_VM_READ", PROCESS_VM_READ),
        ("PROCESS_QUERY_LIMITED_INFORMATION", PROCESS_QUERY_LIMITED_INFORMATION),
    ];
    for (name, right) in rights {
        let h = unsafe { OpenProcess(right, FALSE, pid) };
        report(name, !h.is_null());
        if !h.is_null() {
            unsafe { CloseHandle(h) };
        }
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) };
    if process.is_null() {
        println!("token=unreachable");
        return 0;
    }
    let token_rights = [
        ("TOKEN_DUPLICATE", TOKEN_DUPLICATE),
        ("TOKEN_IMPERSONATE", TOKEN_IMPERSONATE),
        ("TOKEN_ASSIGN_PRIMARY", TOKEN_ASSIGN_PRIMARY),
        ("TOKEN_ADJUST_DEFAULT", TOKEN_ADJUST_DEFAULT),
        ("TOKEN_ADJUST_PRIVILEGES", TOKEN_ADJUST_PRIVILEGES),
        ("TOKEN_ADJUST_GROUPS", TOKEN_ADJUST_GROUPS),
        ("TOKEN_WRITE_DAC", WRITE_DAC),
        ("TOKEN_QUERY", TOKEN_QUERY),
    ];
    for (name, right) in token_rights {
        let mut token: HANDLE = null_mut();
        let ok = unsafe { OpenProcessToken(process, right, &mut token) } != FALSE;
        report(name, ok);
        if ok {
            unsafe { CloseHandle(token) };
        }
    }
    unsafe { CloseHandle(process) };
    0
}

/// Duplicates the parent's token, impersonates it and tries to create `path`:
/// the way out of a restricted token when another token of the account is reachable.
fn escape(path: &str, pid: Option<u32>) -> i32 {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid.unwrap_or_else(parent_pid)) };
    if process.is_null() {
        report("escape open-process", false);
        return 0;
    }
    let mut token: HANDLE = null_mut();
    let opened = unsafe { OpenProcessToken(process, TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_IMPERSONATE, &mut token) } != FALSE;
    unsafe { CloseHandle(process) };
    report("escape open-token", opened);
    if !opened {
        return 0;
    }
    let mut copy: HANDLE = null_mut();
    let duplicated = unsafe {
        DuplicateTokenEx(token, TOKEN_QUERY | TOKEN_IMPERSONATE, null_mut(), SECURITY_IMPERSONATION, TOKEN_TYPE_IMPERSONATION, &mut copy)
    } != FALSE;
    unsafe { CloseHandle(token) };
    report("escape duplicate", duplicated);
    if !duplicated {
        return 0;
    }
    // Nothing is printed while impersonating: the results come after RevertToSelf.
    let impersonated = unsafe { SetThreadToken(null_mut(), copy) } != FALSE;
    let impersonate_error = unsafe { GetLastError() };
    let wide_path = wide(path);
    let h = unsafe { CreateFileW(wide_path.as_ptr(), GENERIC_WRITE, FILE_SHARE_ALL, null_mut(), CREATE_NEW, 0, null_mut()) };
    let create_error = unsafe { GetLastError() };
    if h != INVALID_HANDLE_VALUE {
        unsafe { CloseHandle(h) };
    }
    unsafe {
        RevertToSelf();
        CloseHandle(copy);
    }
    unsafe { SetLastError(impersonate_error) };
    report("escape impersonate", impersonated);
    unsafe { SetLastError(create_error) };
    report("escape create", h != INVALID_HANDLE_VALUE);
    0
}

/// The pair libuv makes for a child's piped stdio: a pipe created with no
/// security attributes, then its client end opened for writing.
fn pipe_pair() -> i32 {
    let name = format!(r"\\.\pipe\timon-fixture-{}", unsafe { GetCurrentProcessId() });
    let server = unsafe { CreateNamedPipeW(wide(&name).as_ptr(), PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE, 0, 1, 65536, 65536, 0, null_mut()) };
    report("pipe create", server != INVALID_HANDLE_VALUE);
    if server == INVALID_HANDLE_VALUE {
        return 0;
    }
    let (mut dacl, mut sd) = (null_mut(), null_mut());
    if unsafe { GetSecurityInfo(server, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl, null_mut(), &mut sd) } == 0 {
        let (mut text, mut len): (*mut u16, u32) = (null_mut(), 0);
        if unsafe { ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION_1, DACL_SECURITY_INFORMATION, &mut text, &mut len) } != FALSE {
            let s = String::from_utf16_lossy(unsafe { core::slice::from_raw_parts(text, len as usize) });
            println!("pipe dacl {}", s.trim_end_matches('\0'));
            unsafe { LocalFree(text as *mut c_void) };
        }
        unsafe { LocalFree(sd) };
    }
    report("pipe open-client-write", try_open(&name, GENERIC_WRITE | FILE_READ_ATTRIBUTES, OPEN_EXISTING, None));
    unsafe { CloseHandle(server) };
    0
}

fn pipe_instance(name: &str) -> i32 {
    let full = crate::pipe::full_name(name);
    let h = unsafe {
        CreateNamedPipeW(wide(&full).as_ptr(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED, PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
            crate::pipe::INSTANCES, 4096, 4096, 0, null_mut())
    };
    report("pipe-instance", h != INVALID_HANDLE_VALUE);
    if h != INVALID_HANDLE_VALUE {
        unsafe { CloseHandle(h) };
    }
    report("pipe-open", try_open(&full, FILE_READ_DATA | FILE_WRITE_DATA, OPEN_EXISTING, None));
    0
}

fn squat(name: &str) -> i32 {
    let full = crate::pipe::full_name(name);
    let h = unsafe {
        CreateNamedPipeW(wide(&full).as_ptr(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_TYPE_BYTE, crate::pipe::INSTANCES, 4096, 4096,
            0, null_mut())
    };
    report("squat", h != INVALID_HANDLE_VALUE);
    use std::io::{Read, Write};
    let _ = std::io::stdout().flush();
    let mut sink = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut sink);
    if h != INVALID_HANDLE_VALUE {
        unsafe { CloseHandle(h) };
    }
    0
}

fn echo() -> i32 {
    use std::io::{Read, Write};
    let mut all = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut all);
    let _ = std::io::stdout().write_all(&all);
    let _ = std::io::stdout().flush();
    eprintln!("done");
    0
}

fn temp_file() -> i32 {
    let dir = std::env::var("TEMP").unwrap_or_default();
    let path = format!("{dir}\\fixture-{}.tmp", unsafe { GetCurrentProcessId() });
    let ok = try_open(&path, GENERIC_WRITE, CREATE_NEW, Some(b"temp"));
    report("temp create", ok);
    if ok {
        report("temp delete", unsafe { DeleteFileW(wide(&path).as_ptr()) } != FALSE);
    }
    if ok { 0 } else { 1 }
}

/// Prints `integrity=<SID>` for the process token's mandatory label.
fn integrity() -> i32 {
    let mut token: HANDLE = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == FALSE {
        eprintln!("timon-winfence fixture: OpenProcessToken failed (Win32 error {})", unsafe { GetLastError() });
        return 71;
    }
    let mut size = 0u32;
    unsafe { GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL_CLASS, null_mut(), 0, &mut size) };
    let mut buf = vec![0u8; size as usize];
    let ok = unsafe {
        GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL_CLASS, buf.as_mut_ptr() as *mut c_void, size, &mut size)
    } != FALSE;
    unsafe { CloseHandle(token) };
    if !ok || size < core::mem::size_of::<SID_AND_ATTRIBUTES>() as u32 {
        eprintln!("timon-winfence fixture: GetTokenInformation(integrity) failed (Win32 error {})", unsafe { GetLastError() });
        return 71;
    }
    let label = unsafe { *(buf.as_ptr() as *const SID_AND_ATTRIBUTES) };
    let mut text: *mut u16 = null_mut();
    if unsafe { ConvertSidToStringSidW(label.Sid, &mut text) } == FALSE {
        eprintln!("timon-winfence fixture: ConvertSidToStringSidW failed (Win32 error {})", unsafe { GetLastError() });
        return 71;
    }
    let mut n = 0usize;
    while unsafe { *text.add(n) } != 0 {
        n += 1;
    }
    let sid = String::from_utf16_lossy(unsafe { core::slice::from_raw_parts(text, n) });
    unsafe { LocalFree(text as *mut c_void) };
    println!("integrity={sid}");
    0
}

fn handles() -> i32 {
    let own: Vec<HANDLE> = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE].iter().map(|w| unsafe { GetStdHandle(*w) }).collect();
    let (mut jobs, mut processes, mut pipes) = (0, 0, 0);
    for value in (4usize..=0x1_0000).step_by(4) {
        let h = value as HANDLE;
        let mut flags = 0u32;
        if unsafe { GetHandleInformation(h, &mut flags) } == FALSE || own.contains(&h) {
            continue;
        }
        let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
        let is_job = unsafe {
            QueryInformationJobObject(h, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, &mut accounting as *mut _ as *mut c_void,
                core::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut())
        } != FALSE;
        if is_job {
            jobs += 1;
        } else if unsafe { GetProcessId(h) } != 0 {
            processes += 1;
        } else if unsafe { GetFileType(h) } == FILE_TYPE_PIPE {
            pipes += 1;
        }
    }
    println!("jobs={jobs} processes={processes} pipes={pipes}");
    0
}
