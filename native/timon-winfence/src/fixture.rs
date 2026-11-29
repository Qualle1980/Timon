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
