// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// File-system side of the write guard (P16b slice 4).
//
//   timon-winfence acl --apply --sid <SID> --backup <file> [--rw <dir>]... [--ro <dir>]...
//       saves every touched folder's DACL and mandatory label as SDDL into
//       <file> (never over an existing one), then gives the capability SID
//       Modify and a Low no-write-up label on each rw root (inherited by
//       everything below: the child runs at Low integrity), and on each ro
//       root that lies under a rw root an explicit deny of every write right
//       plus a Medium label: a child folder inherits its parent's allow and
//       label, and only these keep it read-only. A rw root under which a file
//       has more than one name is refused (the inherited ACE would reach the
//       other names, measured).
//   timon-winfence acl --restore <file>
//       puts every saved DACL and label back, then deletes <file>.
//   timon-winfence acl --show <dir>
//       prints the folder's DACL and label as SDDL.
//
// Every root is opened once more with FILE_FLAG_OPEN_REPARSE_POINT and
// resolved with GetFinalPathNameByHandleW: a root that is a junction, symlink
// or mount point, or whose final path differs from the one named (a reparse
// point on the way), is refused. String checks in the contract cannot see one.
use crate::ffi::*;
use crate::job::wide;
use crate::token::{explicit, Sid};
use crate::wire;
use core::ffi::c_void;
use core::mem::zeroed;
use core::ptr::null_mut;
use std::io::Write;

pub const BACKUP_HEADER: &str = "timon-winfence-acl/1";
/// `<TEMP>\timon-winfence-run-<request>-<launcher pid>`: one per guarded run.
const RUN_TEMP_PREFIX: &str = "timon-winfence-run-";

fn win32(step: &str, err: u32) -> String {
    format!("{step} failed (Win32 error {err})")
}

fn last_error(step: &str) -> String {
    win32(step, unsafe { GetLastError() })
}

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

/// Refuses a root that is or crosses a reparse point, or is no folder.
pub fn resolve_root(path: &str) -> Result<(), String> {
    let h = unsafe {
        CreateFileW(wide(path).as_ptr(), FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, null_mut(), OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null_mut())
    };
    if h == INVALID_HANDLE_VALUE {
        return Err(format!("root_unresolved: {path:?} cannot be opened ({})", last_error("CreateFileW")));
    }
    let h = Handle(h);
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(h.0, &mut info) } == FALSE {
        return Err(format!("root_unresolved: {path:?}: {}", last_error("GetFileInformationByHandle")));
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(format!("root_reparse: {path:?} is a junction, symlink or mount point"));
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
        return Err(format!("root_unresolved: {path:?} is not a folder"));
    }
    let mut buf = vec![0u16; 32768];
    let n = unsafe { GetFinalPathNameByHandleW(h.0, buf.as_mut_ptr(), buf.len() as u32, FILE_NAME_NORMALIZED) } as usize;
    if n == 0 || n >= buf.len() {
        return Err(format!("root_unresolved: {path:?}: {}", last_error("GetFinalPathNameByHandleW")));
    }
    let full = String::from_utf16_lossy(&buf[..n]);
    let resolved = full.strip_prefix(r"\\?\").unwrap_or(&full);
    if wire::win_fold(&wire::normalize(resolved)) != wire::win_fold(path) {
        return Err(format!("root_reparse: {path:?} resolves to {resolved:?} (a reparse point on the way)"));
    }
    Ok(())
}

/// A security descriptor the system allocated with LocalAlloc.
struct Descriptor(*mut c_void);

impl Drop for Descriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

fn read_dacl(path: &str) -> Result<(Descriptor, *mut ACL), String> {
    let (mut dacl, mut sd): (*mut ACL, *mut c_void) = (null_mut(), null_mut());
    let err = unsafe {
        GetNamedSecurityInfoW(wide(path).as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl,
            null_mut(), &mut sd)
    };
    if err != 0 {
        return Err(win32(&format!("GetNamedSecurityInfoW({path:?})"), err));
    }
    Ok((Descriptor(sd), dacl))
}

/// The folder's DACL (with its protection flag) and mandatory label as SDDL.
pub fn show(path: &str) -> Result<String, String> {
    let info = DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION;
    let (mut dacl, mut sacl, mut sd): (*mut ACL, *mut ACL, *mut c_void) = (null_mut(), null_mut(), null_mut());
    let err = unsafe { GetNamedSecurityInfoW(wide(path).as_ptr(), SE_FILE_OBJECT, info, null_mut(), null_mut(), &mut dacl, &mut sacl, &mut sd) };
    if err != 0 {
        return Err(win32(&format!("GetNamedSecurityInfoW({path:?})"), err));
    }
    let sd = Descriptor(sd);
    let (mut text, mut len): (*mut u16, u32) = (null_mut(), 0);
    if unsafe { ConvertSecurityDescriptorToStringSecurityDescriptorW(sd.0, SDDL_REVISION_1, info, &mut text, &mut len) } == FALSE {
        return Err(last_error("ConvertSecurityDescriptorToStringSecurityDescriptorW"));
    }
    let mut n = 0usize;
    while unsafe { *text.add(n) } != 0 {
        n += 1;
    }
    let out = String::from_utf16_lossy(unsafe { core::slice::from_raw_parts(text, n) });
    unsafe { LocalFree(text as *mut c_void) };
    Ok(out)
}

fn set_dacl(path: &str, dacl: *mut ACL, protected: bool) -> Result<(), String> {
    let mut name = wide(path);
    let info = DACL_SECURITY_INFORMATION | if protected { PROTECTED_DACL_SECURITY_INFORMATION } else { UNPROTECTED_DACL_SECURITY_INFORMATION };
    // SetNamedSecurityInfoW also carries inherited ACEs down to what lies below.
    let err = unsafe { SetNamedSecurityInfoW(name.as_mut_ptr(), SE_FILE_OBJECT, info, null_mut(), null_mut(), dacl, null_mut()) };
    if err != 0 {
        return Err(win32(&format!("SetNamedSecurityInfoW({path:?})"), err));
    }
    Ok(())
}

/// Puts back a DACL saved by `show`.
pub fn restore_one(path: &str, sddl: &str) -> Result<(), String> {
    let mut sd: *mut c_void = null_mut();
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl).as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) } == FALSE {
        return Err(last_error("ConvertStringSecurityDescriptorToSecurityDescriptorW"));
    }
    let sd = Descriptor(sd);
    let (mut present, mut defaulted, mut dacl): (BOOL, BOOL, *mut ACL) = (FALSE, FALSE, null_mut());
    let (mut control, mut revision) = (0u16, 0u32);
    if unsafe { GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted) } == FALSE
        || unsafe { GetSecurityDescriptorControl(sd.0, &mut control, &mut revision) } == FALSE
    {
        return Err(last_error("GetSecurityDescriptorDacl"));
    }
    if present == FALSE {
        return Err(format!("the saved SDDL for {path:?} holds no DACL"));
    }
    set_dacl(path, dacl, control & SE_DACL_PROTECTED != 0)?;
    // The label: the saved one, or none (an empty label list) when there was none.
    let (mut sacl_present, mut sacl): (BOOL, *mut ACL) = (FALSE, null_mut());
    unsafe { GetSecurityDescriptorSacl(sd.0, &mut sacl_present, &mut sacl, &mut defaulted) };
    let mut empty = ACL { AclRevision: 2, Sbz1: 0, AclSize: core::mem::size_of::<ACL>() as u16, AceCount: 0, Sbz2: 0 };
    set_label(path, if sacl_present != FALSE && !sacl.is_null() { sacl } else { &mut empty })
}

fn set_label(path: &str, sacl: *mut ACL) -> Result<(), String> {
    let mut name = wide(path);
    let err = unsafe { SetNamedSecurityInfoW(name.as_mut_ptr(), SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, null_mut(), null_mut(), null_mut(), sacl) };
    if err != 0 {
        return Err(win32(&format!("SetNamedSecurityInfoW(label, {path:?})"), err));
    }
    Ok(())
}

/// Gives `path` (and, by inheritance, what lies below) the mandatory label of `sddl`.
fn label(path: &str, sddl: &str) -> Result<(), String> {
    let mut sd: *mut c_void = null_mut();
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl).as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) } == FALSE {
        return Err(last_error("ConvertStringSecurityDescriptorToSecurityDescriptorW(label)"));
    }
    let sd = Descriptor(sd);
    let (mut present, mut defaulted, mut sacl): (BOOL, BOOL, *mut ACL) = (FALSE, FALSE, null_mut());
    if unsafe { GetSecurityDescriptorSacl(sd.0, &mut present, &mut sacl, &mut defaulted) } == FALSE || present == FALSE {
        return Err(last_error("GetSecurityDescriptorSacl"));
    }
    set_label(path, sacl)
}

/// A Medium no-write-up label: a ro root under a rw root does not inherit the rw root's Low one.
const MEDIUM_LABEL_SDDL: &str = "S:(ML;OICI;NW;;;ME)";

/// Refuses a rw root under which a file has more than one name, or (deeper) any
/// reparse point is skipped: the inherited ACE lands on the file object, and a
/// hard link would carry it to a file outside every root (tests/token.rs).
fn refuse_hard_links(dir: &str) -> Result<(), String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("root_unresolved: cannot list {dir:?}: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("root_unresolved: cannot list {dir:?}: {e}"))?;
        let path = entry.path().to_string_lossy().to_string();
        let h = unsafe {
            CreateFileW(wide(&path).as_ptr(), FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, null_mut(), OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null_mut())
        };
        if h == INVALID_HANDLE_VALUE {
            return Err(format!("root_unresolved: {path:?} cannot be opened ({})", last_error("CreateFileW")));
        }
        let h = Handle(h);
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
        if unsafe { GetFileInformationByHandle(h.0, &mut info) } == FALSE {
            return Err(format!("root_unresolved: {path:?}: {}", last_error("GetFileInformationByHandle")));
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            // Not followed: neither the inheritance nor this walk crosses it.
            continue;
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
            refuse_hard_links(&path)?;
        } else if info.nNumberOfLinks > 1 {
            return Err(format!("hard_link_in_root: {path:?} has {} names; the ACE would reach the others", info.nNumberOfLinks));
        }
    }
    Ok(())
}

/// Adds one ACE for `sid` in front of the explicit ones (a deny goes first).
fn add_ace(path: &str, sid: &Sid, mask: u32, mode: u32) -> Result<(), String> {
    let (sd, old) = read_dacl(path)?;
    let protected = {
        let (mut control, mut revision) = (0u16, 0u32);
        unsafe { GetSecurityDescriptorControl(sd.0, &mut control, &mut revision) };
        control & SE_DACL_PROTECTED != 0
    };
    let entry = explicit(sid.ptr(), mask, mode, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE);
    let mut new: *mut ACL = null_mut();
    let err = unsafe { SetEntriesInAclW(1, &entry, old, &mut new) };
    if err != 0 {
        return Err(win32("SetEntriesInAclW", err));
    }
    let result = set_dacl(path, new, protected);
    unsafe { LocalFree(new as *mut c_void) };
    result
}

/// True when the first ACE on `path` that names `cap` denies every write right
/// and is inherited by files and folders below: no allow for `cap` comes first.
pub fn denies_write(path: &str, cap: &Sid) -> Result<bool, String> {
    let (_sd, dacl) = read_dacl(path)?;
    if dacl.is_null() {
        return Ok(false);
    }
    for i in 0..unsafe { (*dacl).AceCount } as u32 {
        let mut ace: *mut c_void = null_mut();
        if unsafe { GetAce(dacl, i, &mut ace) } == FALSE {
            return Err(last_error("GetAce"));
        }
        let head = ace as *const ACCESS_ACE;
        let kind = unsafe { (*head).AceType };
        if kind != ACCESS_ALLOWED_ACE_TYPE && kind != ACCESS_DENIED_ACE_TYPE {
            continue;
        }
        let sid = unsafe { &(*head).SidStart as *const u32 as PSID };
        if !cap.equals(sid) {
            continue;
        }
        let (mask, flags) = unsafe { ((*head).Mask, (*head).AceFlags as u32) };
        let inherits = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
        return Ok(kind == ACCESS_DENIED_ACE_TYPE && mask & FILE_ANY_WRITE == FILE_ANY_WRITE && flags & inherits == inherits);
    }
    Ok(false)
}

/// The ro roots that lie under a rw root: the ones that need the deny ACE.
pub fn ro_under_rw<'a>(rw: &[String], ro: &'a [String]) -> Vec<&'a String> {
    ro.iter().filter(|r| rw.iter().any(|w| wire::is_under(r, w))).collect()
}

fn check_root(path: &str) -> Result<(), String> {
    if let Some(code) = wire::path_problem(path) {
        return Err(format!("{code}: {path:?}"));
    }
    if wire::normalize(path) != path {
        return Err(format!("wire_malformed: path not normalized: {path:?}"));
    }
    resolve_root(path)
}

fn write_backup(file: &str, entries: &[(String, String)]) -> Result<(), String> {
    let mut out = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file)
        .map_err(|e| format!("cannot create the backup {file:?} (an older one is never overwritten): {e}"))?;
    let mut bytes = Vec::new();
    for field in std::iter::once(BACKUP_HEADER).chain(entries.iter().flat_map(|(p, s)| [p.as_str(), s.as_str()])) {
        bytes.extend_from_slice(field.as_bytes());
        bytes.push(0);
    }
    out.write_all(&bytes).and_then(|_| out.sync_all()).map_err(|e| format!("cannot write the backup: {e}"))
}

fn read_backup(file: &str) -> Result<Vec<(String, String)>, String> {
    let bytes = std::fs::read(file).map_err(|e| format!("cannot read the backup {file:?}: {e}"))?;
    let text = std::str::from_utf8(&bytes).map_err(|_| "the backup is not UTF-8".to_string())?;
    let fields: Vec<&str> = text.strip_suffix('\0').ok_or("the backup is cut off")?.split('\0').collect();
    if fields[0] != BACKUP_HEADER || (fields.len() - 1) % 2 != 0 {
        return Err("the backup is not a timon-winfence-acl/1 file".into());
    }
    Ok(fields[1..].chunks(2).map(|c| (c[0].to_string(), c[1].to_string())).collect())
}

/// `acl --apply`: backup first, then the ACEs; on any failure every saved DACL goes back.
pub fn apply(cap: &str, backup: &str, rw: &[String], ro: &[String]) -> Result<(), String> {
    if let Some(code) = wire::sid_problem(cap) {
        return Err(format!("{code}: the capability SID is refused"));
    }
    crate::token::refuse_own_sid(cap)?;
    if rw.is_empty() {
        return Err("wire_malformed: at least one --rw root".into());
    }
    for root in rw.iter().chain(ro) {
        check_root(root)?;
    }
    for root in rw {
        refuse_hard_links(root)?;
    }
    let denied = ro_under_rw(rw, ro);
    let touched: Vec<&String> = rw.iter().chain(denied.iter().copied()).collect();
    let mut saved = Vec::with_capacity(touched.len());
    for path in &touched {
        saved.push(((*path).clone(), show(path)?));
    }
    write_backup(backup, &saved)?;
    let sid = Sid::parse(cap)?;
    let result = rw
        .iter()
        .try_for_each(|p| add_ace(p, &sid, FILE_MODIFY, GRANT_ACCESS).and_then(|_| label(p, LOW_LABEL_SDDL)))
        .and_then(|_| denied.iter().try_for_each(|p| add_ace(p, &sid, FILE_ANY_WRITE, DENY_ACCESS).and_then(|_| label(p, MEDIUM_LABEL_SDDL))));
    if let Err(message) = result {
        let undo = restore(backup);
        return Err(match undo {
            Ok(()) => format!("{message} (every DACL was put back)"),
            Err(more) => format!("{message}; putting the DACLs back failed too: {more} (backup kept)"),
        });
    }
    Ok(())
}

/// `acl --restore`: every saved DACL, deepest first; the backup goes only when all are back.
pub fn restore(backup: &str) -> Result<(), String> {
    let entries = read_backup(backup)?;
    let mut failures = Vec::new();
    for (path, sddl) in entries.iter().rev() {
        if !std::path::Path::new(path).exists() {
            // Moved or deleted while guarded (a folder can be renamed through its
            // parent's DELETE_CHILD): its ACEs went with it, the parent's restore
            // takes back what it inherited.
            eprintln!("timon-winfence: acl: {path:?} is gone; nothing to restore there");
            continue;
        }
        if let Err(message) = restore_one(path, sddl) {
            failures.push(message);
        }
    }
    if !failures.is_empty() {
        return Err(failures.join("; "));
    }
    std::fs::remove_file(backup).map_err(|e| format!("cannot remove the backup: {e}"))
}

/// A fresh folder for the child's TEMP and TMP, writable by the capability SID
/// only through its own ACE; the launcher removes it when the job is empty.
pub fn run_temp(request_id: &str, cap: &Sid) -> Result<std::path::PathBuf, String> {
    sweep_stale_temps();
    let name = format!("{RUN_TEMP_PREFIX}{}-{}", request_id.replace(':', "_"), unsafe { GetCurrentProcessId() });
    let dir = std::env::temp_dir().join(name);
    std::fs::create_dir(&dir).map_err(|e| format!("cannot create the run's TEMP folder: {e}"))?;
    let text = dir.to_string_lossy().to_string();
    if let Err(message) = add_ace(&text, cap, FILE_MODIFY, GRANT_ACCESS).and_then(|_| label(&text, LOW_LABEL_SDDL)) {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(message);
    }
    Ok(dir)
}

/// A fresh TEMP folder for mode `job+low`: labelled Low so the Low child can
/// write it. No capability ACE (the child keeps the user's SID). Labelling
/// failure refuses the run; never start a Low child without a writable TEMP.
pub fn run_temp_low(request_id: &str) -> Result<std::path::PathBuf, String> {
    sweep_stale_temps();
    let name = format!("{RUN_TEMP_PREFIX}{}-{}", request_id.replace(':', "_"), unsafe { GetCurrentProcessId() });
    let dir = std::env::temp_dir().join(name);
    std::fs::create_dir(&dir).map_err(|e| format!("cannot create the run's TEMP folder: {e}"))?;
    let text = dir.to_string_lossy().to_string();
    if let Err(message) = label(&text, LOW_LABEL_SDDL) {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(message);
    }
    Ok(dir)
}

/// Removes the TEMP folders of launchers that were killed before they could
/// (`timon-winfence-<request>-<pid>` whose pid no longer runs). Best effort.
fn sweep_stale_temps() {
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(rest) = name.strip_prefix(RUN_TEMP_PREFIX) else { continue };
        let Some(pid) = rest.rsplit('-').next().and_then(|p| p.parse::<u32>().ok()) else { continue };
        let process = unsafe { OpenProcess(SYNCHRONIZE, FALSE, pid) };
        // ERROR_INVALID_PARAMETER: no such process. Any other refusal leaves the folder alone.
        if process.is_null() && unsafe { GetLastError() } == 87 {
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        } else if !process.is_null() {
            unsafe { CloseHandle(process) };
        }
    }
}

pub fn main(args: &[String]) -> i32 {
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match argv.as_slice() {
        ["--show", path] => show(path).map(|sddl| println!("{sddl}")),
        ["--restore", file] => restore(file),
        ["--apply", rest @ ..] => {
            let (mut sid, mut backup, mut rw, mut ro) = (None, None, Vec::new(), Vec::new());
            let mut i = 0;
            let mut bad = false;
            while i + 1 < rest.len() {
                let value = rest[i + 1].to_string();
                match rest[i] {
                    "--sid" if sid.is_none() => sid = Some(value),
                    "--backup" if backup.is_none() => backup = Some(value),
                    "--rw" => rw.push(value),
                    "--ro" => ro.push(value),
                    _ => bad = true,
                }
                i += 2;
            }
            match (sid, backup) {
                (Some(sid), Some(backup)) if !bad && i == rest.len() => apply(&sid, &backup, &rw, &ro),
                _ => return crate::usage(),
            }
        }
        _ => return crate::usage(),
    };
    match result {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("timon-winfence: acl: {message}");
            if message.contains(':') && message.split(':').next().is_some_and(|c| c.chars().all(|ch| ch.is_ascii_lowercase() || ch == '_')) {
                crate::job::EXIT_INVALID_REQUEST
            } else {
                crate::job::EXIT_OS_ERROR
            }
        }
    }
}
