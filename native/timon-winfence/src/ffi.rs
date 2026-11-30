// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// Every Win32 type, constant and function the launcher uses, declared by hand
// from the Microsoft documentation (no crate). Read this file in one piece:
// each layout below is the x64 one, checked by the size tests at the end.
#![allow(non_snake_case, non_camel_case_types, clippy::upper_case_acronyms, dead_code)]

use core::ffi::c_void;

pub type HANDLE = *mut c_void;
pub type BOOL = i32;
pub type DWORD = u32;

pub const FALSE: BOOL = 0;
pub const TRUE: BOOL = 1;
pub const INVALID_HANDLE_VALUE: HANDLE = -1isize as HANDLE;
pub const INFINITE: DWORD = 0xFFFF_FFFF;
pub const WAIT_OBJECT_0: DWORD = 0;
pub const WAIT_TIMEOUT: DWORD = 0x102;

pub const STD_INPUT_HANDLE: DWORD = -10i32 as DWORD;
pub const STD_OUTPUT_HANDLE: DWORD = -11i32 as DWORD;
pub const STD_ERROR_HANDLE: DWORD = -12i32 as DWORD;
pub const HANDLE_FLAG_INHERIT: DWORD = 0x1;

pub const CREATE_SUSPENDED: DWORD = 0x0000_0004;
pub const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
pub const EXTENDED_STARTUPINFO_PRESENT: DWORD = 0x0008_0000;
pub const CREATE_BREAKAWAY_FROM_JOB: DWORD = 0x0100_0000;
pub const CREATE_NO_WINDOW: DWORD = 0x0800_0000;
pub const STARTF_USESTDHANDLES: DWORD = 0x0000_0100;

pub const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
pub const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;

// Job object information classes and limits.
pub const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION: DWORD = 1;
pub const JOB_OBJECT_ASSOCIATE_COMPLETION_PORT_INFORMATION: DWORD = 7;
pub const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: DWORD = 9;

pub const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: DWORD = 0x0000_0008;
pub const JOB_OBJECT_LIMIT_JOB_MEMORY: DWORD = 0x0000_0200;
pub const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION: DWORD = 0x0000_0400;
pub const JOB_OBJECT_LIMIT_BREAKAWAY_OK: DWORD = 0x0000_0800;
pub const JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK: DWORD = 0x0000_1000;
pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;

// Completion port messages of a job.
pub const JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO: DWORD = 4;
pub const JOB_OBJECT_MSG_EXIT_PROCESS: DWORD = 7;
pub const JOB_OBJECT_MSG_ABNORMAL_EXIT_PROCESS: DWORD = 8;
pub const JOB_OBJECT_MSG_JOB_MEMORY_LIMIT: DWORD = 10;

pub const MEM_COMMIT: DWORD = 0x1000;
pub const MEM_RESERVE: DWORD = 0x2000;
pub const PAGE_READWRITE: DWORD = 0x04;
pub const FILE_TYPE_PIPE: DWORD = 0x0003;

#[repr(C)]
pub struct STARTUPINFOW {
    pub cb: DWORD,
    pub lpReserved: *mut u16,
    pub lpDesktop: *mut u16,
    pub lpTitle: *mut u16,
    pub dwX: DWORD,
    pub dwY: DWORD,
    pub dwXSize: DWORD,
    pub dwYSize: DWORD,
    pub dwXCountChars: DWORD,
    pub dwYCountChars: DWORD,
    pub dwFillAttribute: DWORD,
    pub dwFlags: DWORD,
    pub wShowWindow: u16,
    pub cbReserved2: u16,
    pub lpReserved2: *mut u8,
    pub hStdInput: HANDLE,
    pub hStdOutput: HANDLE,
    pub hStdError: HANDLE,
}

#[repr(C)]
pub struct STARTUPINFOEXW {
    pub StartupInfo: STARTUPINFOW,
    pub lpAttributeList: *mut c_void,
}

#[repr(C)]
pub struct PROCESS_INFORMATION {
    pub hProcess: HANDLE,
    pub hThread: HANDLE,
    pub dwProcessId: DWORD,
    pub dwThreadId: DWORD,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    pub PerProcessUserTimeLimit: i64,
    pub PerJobUserTimeLimit: i64,
    pub LimitFlags: DWORD,
    pub MinimumWorkingSetSize: usize,
    pub MaximumWorkingSetSize: usize,
    pub ActiveProcessLimit: DWORD,
    pub Affinity: usize,
    pub PriorityClass: DWORD,
    pub SchedulingClass: DWORD,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct IO_COUNTERS {
    pub ReadOperationCount: u64,
    pub WriteOperationCount: u64,
    pub OtherOperationCount: u64,
    pub ReadTransferCount: u64,
    pub WriteTransferCount: u64,
    pub OtherTransferCount: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    pub BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
    pub IoInfo: IO_COUNTERS,
    pub ProcessMemoryLimit: usize,
    pub JobMemoryLimit: usize,
    pub PeakProcessMemoryUsed: usize,
    pub PeakJobMemoryUsed: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    pub TotalUserTime: i64,
    pub TotalKernelTime: i64,
    pub ThisPeriodTotalUserTime: i64,
    pub ThisPeriodTotalKernelTime: i64,
    pub TotalPageFaultCount: DWORD,
    pub TotalProcesses: DWORD,
    pub ActiveProcesses: DWORD,
    pub TotalTerminatedProcesses: DWORD,
}

#[repr(C)]
pub struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
    pub CompletionKey: *mut c_void,
    pub CompletionPort: HANDLE,
}

#[link(name = "kernel32")]
extern "system" {
    pub fn GetLastError() -> DWORD;
    pub fn SetLastError(code: DWORD);
    pub fn FreeConsole() -> BOOL;
    pub fn SetStdHandle(which: DWORD, handle: HANDLE) -> BOOL;
    pub fn CloseHandle(h: HANDLE) -> BOOL;
    pub fn GetCurrentProcess() -> HANDLE;
    pub fn GetCurrentProcessId() -> DWORD;
    pub fn GetStdHandle(which: DWORD) -> HANDLE;
    pub fn SetHandleInformation(h: HANDLE, mask: DWORD, flags: DWORD) -> BOOL;
    pub fn GetHandleInformation(h: HANDLE, flags: *mut DWORD) -> BOOL;
    pub fn GetFileType(h: HANDLE) -> DWORD;
    pub fn GetProcessId(h: HANDLE) -> DWORD;
    pub fn GetModuleFileNameW(module: HANDLE, buf: *mut u16, size: DWORD) -> DWORD;
    pub fn Sleep(ms: DWORD);
    pub fn VirtualAlloc(addr: *mut c_void, size: usize, kind: DWORD, protect: DWORD) -> *mut c_void;

    pub fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> HANDLE;
    pub fn SetInformationJobObject(job: HANDLE, class: DWORD, info: *mut c_void, len: DWORD) -> BOOL;
    pub fn QueryInformationJobObject(job: HANDLE, class: DWORD, info: *mut c_void, len: DWORD, ret: *mut DWORD) -> BOOL;
    pub fn IsProcessInJob(process: HANDLE, job: HANDLE, result: *mut BOOL) -> BOOL;
    pub fn TerminateJobObject(job: HANDLE, code: u32) -> BOOL;

    pub fn CreateIoCompletionPort(file: HANDLE, existing: HANDLE, key: usize, threads: DWORD) -> HANDLE;
    pub fn GetQueuedCompletionStatus(port: HANDLE, bytes: *mut DWORD, key: *mut usize, overlapped: *mut *mut c_void, ms: DWORD) -> BOOL;

    pub fn InitializeProcThreadAttributeList(list: *mut c_void, count: DWORD, flags: DWORD, size: *mut usize) -> BOOL;
    pub fn UpdateProcThreadAttribute(
        list: *mut c_void,
        flags: DWORD,
        attribute: usize,
        value: *mut c_void,
        size: usize,
        previous: *mut c_void,
        return_size: *mut usize,
    ) -> BOOL;
    pub fn DeleteProcThreadAttributeList(list: *mut c_void);

    pub fn CreateProcessW(
        application: *const u16,
        command_line: *mut u16,
        process_attributes: *mut c_void,
        thread_attributes: *mut c_void,
        inherit_handles: BOOL,
        flags: DWORD,
        environment: *mut c_void,
        current_directory: *const u16,
        startup_info: *mut STARTUPINFOW,
        process_information: *mut PROCESS_INFORMATION,
    ) -> BOOL;
    pub fn ResumeThread(thread: HANDLE) -> DWORD;
    pub fn TerminateProcess(process: HANDLE, code: u32) -> BOOL;
    pub fn WaitForSingleObject(h: HANDLE, ms: DWORD) -> DWORD;
    pub fn GetExitCodeProcess(process: HANDLE, code: *mut DWORD) -> BOOL;

    pub fn LocalFree(memory: *mut c_void) -> *mut c_void;
    pub fn CreateFileW(name: *const u16, access: DWORD, share: DWORD, security: *mut c_void, disposition: DWORD, flags: DWORD,
        template: HANDLE) -> HANDLE;
    pub fn GetFileInformationByHandle(file: HANDLE, info: *mut BY_HANDLE_FILE_INFORMATION) -> BOOL;
    pub fn GetFinalPathNameByHandleW(file: HANDLE, buf: *mut u16, size: DWORD, flags: DWORD) -> DWORD;
    pub fn WriteFile(file: HANDLE, buf: *const u8, len: DWORD, written: *mut DWORD, overlapped: *mut c_void) -> BOOL;
    pub fn DeleteFileW(name: *const u16) -> BOOL;
    pub fn MoveFileExW(from: *const u16, to: *const u16, flags: DWORD) -> BOOL;
    pub fn CreateHardLinkW(link: *const u16, existing: *const u16, security: *mut c_void) -> BOOL;
    pub fn CreateDirectoryW(name: *const u16, security: *mut c_void) -> BOOL;
    pub fn OpenProcess(access: DWORD, inherit: BOOL, pid: DWORD) -> HANDLE;
    pub fn CreateNamedPipeW(name: *const u16, open_mode: DWORD, pipe_mode: DWORD, instances: DWORD, out_size: DWORD, in_size: DWORD,
        timeout: DWORD, security: *mut c_void) -> HANDLE;
    pub fn CreateToolhelp32Snapshot(flags: DWORD, pid: DWORD) -> HANDLE;
    pub fn Process32FirstW(snapshot: HANDLE, entry: *mut PROCESSENTRY32W) -> BOOL;
    pub fn Process32NextW(snapshot: HANDLE, entry: *mut PROCESSENTRY32W) -> BOOL;
}

// Files, processes and tokens (slice 4: the write guard) ----------------------

pub type PSID = *mut c_void;
pub type HKEY = *mut c_void;

pub const GENERIC_READ: DWORD = 0x8000_0000;
pub const GENERIC_WRITE: DWORD = 0x4000_0000;
pub const GENERIC_ALL: DWORD = 0x1000_0000;
pub const DELETE: DWORD = 0x0001_0000;
pub const READ_CONTROL: DWORD = 0x0002_0000;
pub const WRITE_DAC: DWORD = 0x0004_0000;
pub const WRITE_OWNER: DWORD = 0x0008_0000;
pub const SYNCHRONIZE: DWORD = 0x0010_0000;

pub const FILE_READ_DATA: DWORD = 0x0001;
pub const FILE_WRITE_DATA: DWORD = 0x0002;
pub const FILE_APPEND_DATA: DWORD = 0x0004;
pub const FILE_WRITE_EA: DWORD = 0x0010;
pub const FILE_DELETE_CHILD: DWORD = 0x0040;
pub const FILE_READ_ATTRIBUTES: DWORD = 0x0080;
pub const FILE_WRITE_ATTRIBUTES: DWORD = 0x0100;
/// What icacls calls Modify (M): read, write, execute, delete; not DELETE_CHILD nor WRITE_DAC.
pub const FILE_MODIFY: DWORD = 0x0013_01BF;
/// Every right that changes a file or folder, its name, its security or its children.
pub const FILE_ANY_WRITE: DWORD =
    FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES | FILE_DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER;

pub const FILE_SHARE_ALL: DWORD = 0x7;
pub const CREATE_NEW: DWORD = 1;
pub const OPEN_EXISTING: DWORD = 3;
pub const FILE_FLAG_BACKUP_SEMANTICS: DWORD = 0x0200_0000;
pub const FILE_FLAG_OPEN_REPARSE_POINT: DWORD = 0x0020_0000;
pub const FILE_FLAG_DELETE_ON_CLOSE: DWORD = 0x0400_0000;
pub const FILE_ATTRIBUTE_DIRECTORY: DWORD = 0x10;
pub const FILE_ATTRIBUTE_REPARSE_POINT: DWORD = 0x400;
pub const FILE_NAME_NORMALIZED: DWORD = 0x0;
pub const MOVEFILE_REPLACE_EXISTING: DWORD = 0x1;

pub const PROCESS_TERMINATE: DWORD = 0x0001;
pub const PROCESS_CREATE_THREAD: DWORD = 0x0002;
pub const PROCESS_VM_OPERATION: DWORD = 0x0008;
pub const PROCESS_VM_READ: DWORD = 0x0010;
pub const PROCESS_VM_WRITE: DWORD = 0x0020;
pub const PROCESS_DUP_HANDLE: DWORD = 0x0040;
pub const PROCESS_SET_INFORMATION: DWORD = 0x0200;
pub const PROCESS_QUERY_INFORMATION: DWORD = 0x0400;
pub const PROCESS_SUSPEND_RESUME: DWORD = 0x0800;
pub const PROCESS_QUERY_LIMITED_INFORMATION: DWORD = 0x1000;
pub const TH32CS_SNAPPROCESS: DWORD = 0x2;

pub const TOKEN_ASSIGN_PRIMARY: DWORD = 0x0001;
pub const TOKEN_DUPLICATE: DWORD = 0x0002;
pub const TOKEN_IMPERSONATE: DWORD = 0x0004;
pub const TOKEN_QUERY: DWORD = 0x0008;
pub const TOKEN_ADJUST_PRIVILEGES: DWORD = 0x0020;
pub const TOKEN_ADJUST_GROUPS: DWORD = 0x0040;
pub const TOKEN_ADJUST_DEFAULT: DWORD = 0x0080;

pub const TOKEN_USER_CLASS: DWORD = 1;
pub const TOKEN_GROUPS_CLASS: DWORD = 2;
pub const TOKEN_DEFAULT_DACL_CLASS: DWORD = 6;
pub const TOKEN_RESTRICTED_SIDS_CLASS: DWORD = 11;
pub const SE_GROUP_LOGON_ID: DWORD = 0xC000_0000;

pub const DISABLE_MAX_PRIVILEGE: DWORD = 0x1;
pub const LUA_TOKEN: DWORD = 0x4;
pub const WRITE_RESTRICTED: DWORD = 0x8;

pub const TOKEN_INTEGRITY_LEVEL_CLASS: DWORD = 25;
pub const SE_GROUP_INTEGRITY: DWORD = 0x20;
pub const SECURITY_IMPERSONATION: DWORD = 2;
pub const TOKEN_TYPE_IMPERSONATION: DWORD = 2;
/// Low mandatory level.
pub const LOW_INTEGRITY_SID: &str = "S-1-16-4096";
/// A no-write-up Low label that files and folders below inherit.
pub const LOW_LABEL_SDDL: &str = "S:(ML;OICI;NW;;;LW)";

pub const SE_FILE_OBJECT: DWORD = 1;
pub const SE_KERNEL_OBJECT: DWORD = 6;
pub const PIPE_ACCESS_INBOUND: DWORD = 0x1;
pub const FILE_FLAG_FIRST_PIPE_INSTANCE: DWORD = 0x0008_0000;
pub const DACL_SECURITY_INFORMATION: DWORD = 0x4;
pub const LABEL_SECURITY_INFORMATION: DWORD = 0x10;
pub const PROTECTED_DACL_SECURITY_INFORMATION: DWORD = 0x8000_0000;
pub const UNPROTECTED_DACL_SECURITY_INFORMATION: DWORD = 0x2000_0000;
pub const SE_DACL_PROTECTED: u16 = 0x1000;
pub const SDDL_REVISION_1: DWORD = 1;

pub const GRANT_ACCESS: DWORD = 1;
pub const DENY_ACCESS: DWORD = 3;
pub const NO_INHERITANCE: DWORD = 0;
pub const OBJECT_INHERIT_ACE: DWORD = 0x1;
pub const CONTAINER_INHERIT_ACE: DWORD = 0x2;
pub const INHERITED_ACE: u8 = 0x10;
pub const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
pub const ACCESS_DENIED_ACE_TYPE: u8 = 1;
pub const TRUSTEE_IS_SID: DWORD = 0;

pub const HKEY_CURRENT_USER: HKEY = 0x8000_0001u32 as i32 as isize as HKEY;
pub const KEY_SET_VALUE: DWORD = 0x0002;
pub const KEY_CREATE_SUB_KEY: DWORD = 0x0004;
pub const REG_SZ: DWORD = 1;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct BY_HANDLE_FILE_INFORMATION {
    pub dwFileAttributes: DWORD,
    pub ftCreationTime: [DWORD; 2],
    pub ftLastAccessTime: [DWORD; 2],
    pub ftLastWriteTime: [DWORD; 2],
    pub dwVolumeSerialNumber: DWORD,
    pub nFileSizeHigh: DWORD,
    pub nFileSizeLow: DWORD,
    pub nNumberOfLinks: DWORD,
    pub nFileIndexHigh: DWORD,
    pub nFileIndexLow: DWORD,
}

#[repr(C)]
pub struct PROCESSENTRY32W {
    pub dwSize: DWORD,
    pub cntUsage: DWORD,
    pub th32ProcessID: DWORD,
    pub th32DefaultHeapID: usize,
    pub th32ModuleID: DWORD,
    pub cntThreads: DWORD,
    pub th32ParentProcessID: DWORD,
    pub pcPriClassBase: i32,
    pub dwFlags: DWORD,
    pub szExeFile: [u16; 260],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct SID_AND_ATTRIBUTES {
    pub Sid: PSID,
    pub Attributes: DWORD,
}

#[repr(C)]
pub struct TOKEN_MANDATORY_LABEL {
    pub Label: SID_AND_ATTRIBUTES,
}

#[repr(C)]
pub struct TOKEN_DEFAULT_DACL {
    pub DefaultDacl: *mut ACL,
}

#[repr(C)]
pub struct ACL {
    pub AclRevision: u8,
    pub Sbz1: u8,
    pub AclSize: u16,
    pub AceCount: u16,
    pub Sbz2: u16,
}

/// ACCESS_ALLOWED_ACE and ACCESS_DENIED_ACE share this head; the SID starts at SidStart.
#[repr(C)]
pub struct ACCESS_ACE {
    pub AceType: u8,
    pub AceFlags: u8,
    pub AceSize: u16,
    pub Mask: DWORD,
    pub SidStart: DWORD,
}

#[repr(C)]
pub struct TRUSTEE_W {
    pub pMultipleTrustee: *mut TRUSTEE_W,
    pub MultipleTrusteeOperation: DWORD,
    pub TrusteeForm: DWORD,
    pub TrusteeType: DWORD,
    pub ptstrName: *mut u16,
}

#[repr(C)]
pub struct EXPLICIT_ACCESS_W {
    pub grfAccessPermissions: DWORD,
    pub grfAccessMode: DWORD,
    pub grfInheritance: DWORD,
    pub Trustee: TRUSTEE_W,
}

#[link(name = "advapi32")]
extern "system" {
    pub fn OpenProcessToken(process: HANDLE, access: DWORD, token: *mut HANDLE) -> BOOL;
    pub fn GetTokenInformation(token: HANDLE, class: DWORD, info: *mut c_void, len: DWORD, ret: *mut DWORD) -> BOOL;
    pub fn SetTokenInformation(token: HANDLE, class: DWORD, info: *mut c_void, len: DWORD) -> BOOL;
    pub fn CreateRestrictedToken(
        existing: HANDLE,
        flags: DWORD,
        disable_count: DWORD,
        disable: *const SID_AND_ATTRIBUTES,
        delete_count: DWORD,
        delete: *const c_void,
        restrict_count: DWORD,
        restrict: *const SID_AND_ATTRIBUTES,
        new_token: *mut HANDLE,
    ) -> BOOL;
    pub fn ConvertStringSidToSidW(text: *const u16, sid: *mut PSID) -> BOOL;
    pub fn ConvertSidToStringSidW(sid: PSID, text: *mut *mut u16) -> BOOL;
    pub fn EqualSid(a: PSID, b: PSID) -> BOOL;
    pub fn IsValidSid(sid: PSID) -> BOOL;
    pub fn CreateProcessAsUserW(
        token: HANDLE,
        application: *const u16,
        command_line: *mut u16,
        process_attributes: *mut c_void,
        thread_attributes: *mut c_void,
        inherit_handles: BOOL,
        flags: DWORD,
        environment: *mut c_void,
        current_directory: *const u16,
        startup_info: *mut STARTUPINFOW,
        process_information: *mut PROCESS_INFORMATION,
    ) -> BOOL;
    pub fn GetNamedSecurityInfoW(
        name: *const u16,
        kind: DWORD,
        info: DWORD,
        owner: *mut PSID,
        group: *mut PSID,
        dacl: *mut *mut ACL,
        sacl: *mut *mut ACL,
        descriptor: *mut *mut c_void,
    ) -> DWORD;
    pub fn SetNamedSecurityInfoW(name: *mut u16, kind: DWORD, info: DWORD, owner: PSID, group: PSID, dacl: *mut ACL, sacl: *mut ACL) -> DWORD;
    pub fn SetEntriesInAclW(count: u32, entries: *const EXPLICIT_ACCESS_W, old: *mut ACL, new: *mut *mut ACL) -> DWORD;
    pub fn ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor: *mut c_void, revision: DWORD, info: DWORD,
        text: *mut *mut u16, len: *mut u32) -> BOOL;
    pub fn ConvertStringSecurityDescriptorToSecurityDescriptorW(text: *const u16, revision: DWORD, descriptor: *mut *mut c_void,
        len: *mut u32) -> BOOL;
    pub fn GetSecurityDescriptorDacl(descriptor: *mut c_void, present: *mut BOOL, dacl: *mut *mut ACL, defaulted: *mut BOOL) -> BOOL;
    pub fn GetSecurityDescriptorControl(descriptor: *mut c_void, control: *mut u16, revision: *mut DWORD) -> BOOL;
    pub fn GetSecurityDescriptorSacl(descriptor: *mut c_void, present: *mut BOOL, sacl: *mut *mut ACL, defaulted: *mut BOOL) -> BOOL;
    pub fn GetLengthSid(sid: PSID) -> DWORD;
    pub fn GetSecurityInfo(handle: HANDLE, kind: DWORD, info: DWORD, owner: *mut PSID, group: *mut PSID, dacl: *mut *mut ACL,
        sacl: *mut *mut ACL, descriptor: *mut *mut c_void) -> DWORD;
    pub fn SetSecurityInfo(handle: HANDLE, kind: DWORD, info: DWORD, owner: PSID, group: PSID, dacl: *mut ACL, sacl: *mut ACL) -> DWORD;
    pub fn DuplicateTokenEx(existing: HANDLE, access: DWORD, attributes: *mut c_void, level: DWORD, kind: DWORD, new_token: *mut HANDLE) -> BOOL;
    pub fn SetThreadToken(thread: *mut HANDLE, token: HANDLE) -> BOOL;
    pub fn RevertToSelf() -> BOOL;
    pub fn GetAce(acl: *mut ACL, index: DWORD, ace: *mut *mut c_void) -> BOOL;
    pub fn RegOpenKeyExW(key: HKEY, sub_key: *const u16, options: DWORD, sam: DWORD, result: *mut HKEY) -> i32;
    pub fn RegCreateKeyExW(key: HKEY, sub_key: *const u16, reserved: DWORD, class: *mut u16, options: DWORD, sam: DWORD,
        security: *mut c_void, result: *mut HKEY, disposition: *mut DWORD) -> i32;
    pub fn RegSetValueExW(key: HKEY, name: *const u16, reserved: DWORD, kind: DWORD, data: *const u8, len: DWORD) -> i32;
    pub fn RegCloseKey(key: HKEY) -> i32;
}

// Broker and client (slice 5): the pipe, overlapped I/O, peer checks, SHA-256, the sweep.

pub const PIPE_ACCESS_DUPLEX: DWORD = 0x3;
pub const FILE_FLAG_OVERLAPPED: DWORD = 0x4000_0000;
pub const PIPE_TYPE_BYTE: DWORD = 0x0;
pub const PIPE_REJECT_REMOTE_CLIENTS: DWORD = 0x8;
/// For a pipe this bit (FILE_APPEND_DATA) is the right to create another instance.
pub const FILE_CREATE_PIPE_INSTANCE: DWORD = 0x0004;
pub const SECURITY_SQOS_PRESENT: DWORD = 0x0010_0000;
/// SecurityIdentification << 16, as CreateFileW wants it.
pub const SECURITY_IDENTIFICATION: DWORD = 0x0001_0000;
pub const ERROR_FILE_NOT_FOUND: DWORD = 2;
pub const ERROR_ACCESS_DENIED: DWORD = 5;
pub const ERROR_BROKEN_PIPE: DWORD = 109;
pub const ERROR_PIPE_BUSY: DWORD = 231;
pub const ERROR_PIPE_CONNECTED: DWORD = 535;
pub const ERROR_OPERATION_ABORTED: DWORD = 995;
pub const ERROR_IO_PENDING: DWORD = 997;
pub const JOB_OBJECT_BASIC_PROCESS_ID_LIST: DWORD = 3;
pub const WTS_ANY_SESSION: DWORD = 0xFFFF_FFFE;
pub const WTS_TYPE_PROCESS_INFO_LEVEL1: i32 = 1;

#[repr(C)]
pub struct OVERLAPPED {
    pub Internal: usize,
    pub InternalHigh: usize,
    pub Offset: DWORD,
    pub OffsetHigh: DWORD,
    pub hEvent: HANDLE,
}

#[repr(C)]
pub struct SECURITY_ATTRIBUTES {
    pub nLength: DWORD,
    pub lpSecurityDescriptor: *mut c_void,
    pub bInheritHandle: BOOL,
}

#[repr(C)]
pub struct FILETIME {
    pub dwLowDateTime: DWORD,
    pub dwHighDateTime: DWORD,
}

#[repr(C)]
pub struct WTS_PROCESS_INFO_EXW {
    pub SessionId: DWORD,
    pub ProcessId: DWORD,
    pub pProcessName: *mut u16,
    pub pUserSid: PSID,
    pub NumberOfThreads: DWORD,
    pub HandleCount: DWORD,
    pub PagefileUsage: DWORD,
    pub PeakPagefileUsage: DWORD,
    pub WorkingSetSize: DWORD,
    pub PeakWorkingSetSize: DWORD,
    pub UserTime: i64,
    pub KernelTime: i64,
}

#[link(name = "kernel32")]
extern "system" {
    pub fn ConnectNamedPipe(pipe: HANDLE, overlapped: *mut OVERLAPPED) -> BOOL;
    pub fn DisconnectNamedPipe(pipe: HANDLE) -> BOOL;
    pub fn GetNamedPipeServerProcessId(pipe: HANDLE, pid: *mut DWORD) -> BOOL;
    pub fn ReadFile(file: HANDLE, buf: *mut u8, len: DWORD, read: *mut DWORD, overlapped: *mut OVERLAPPED) -> BOOL;
    pub fn GetOverlappedResult(file: HANDLE, overlapped: *mut OVERLAPPED, bytes: *mut DWORD, wait: BOOL) -> BOOL;
    pub fn CreateEventW(attributes: *mut c_void, manual_reset: BOOL, initial: BOOL, name: *const u16) -> HANDLE;
    pub fn CancelIoEx(file: HANDLE, overlapped: *mut OVERLAPPED) -> BOOL;
    pub fn CreatePipe(read: *mut HANDLE, write: *mut HANDLE, attributes: *mut SECURITY_ATTRIBUTES, size: DWORD) -> BOOL;
    pub fn QueryFullProcessImageNameW(process: HANDLE, flags: DWORD, name: *mut u16, size: *mut DWORD) -> BOOL;
    pub fn GetCurrentThread() -> HANDLE;
    pub fn GetProcessTimes(process: HANDLE, creation: *mut FILETIME, exit: *mut FILETIME, kernel: *mut FILETIME, user: *mut FILETIME) -> BOOL;
}

#[link(name = "advapi32")]
extern "system" {
    pub fn ImpersonateNamedPipeClient(pipe: HANDLE) -> BOOL;
    pub fn OpenThreadToken(thread: HANDLE, access: DWORD, open_as_self: BOOL, token: *mut HANDLE) -> BOOL;
    pub fn IsTokenRestricted(token: HANDLE) -> BOOL;
    pub fn OpenSCManagerW(machine: *const u16, database: *const u16, access: DWORD) -> HANDLE;
    pub fn OpenServiceW(manager: HANDLE, name: *const u16, access: DWORD) -> HANDLE;
    pub fn QueryServiceStatusEx(service: HANDLE, level: DWORD, buffer: *mut u8, size: DWORD, needed: *mut DWORD) -> BOOL;
    pub fn CloseServiceHandle(handle: HANDLE) -> BOOL;
}

pub const SC_MANAGER_CONNECT: DWORD = 0x0001;
pub const SERVICE_QUERY_STATUS: DWORD = 0x0004;
pub const SC_STATUS_PROCESS_INFO: DWORD = 0;

#[repr(C)]
#[derive(Default)]
pub struct SERVICE_STATUS_PROCESS {
    pub dwServiceType: DWORD,
    pub dwCurrentState: DWORD,
    pub dwControlsAccepted: DWORD,
    pub dwWin32ExitCode: DWORD,
    pub dwServiceSpecificExitCode: DWORD,
    pub dwCheckPoint: DWORD,
    pub dwWaitHint: DWORD,
    pub dwProcessId: DWORD,
    pub dwServiceFlags: DWORD,
}

#[link(name = "bcrypt")]
extern "system" {
    pub fn BCryptOpenAlgorithmProvider(algorithm: *mut HANDLE, id: *const u16, implementation: *const u16, flags: DWORD) -> i32;
    pub fn BCryptCreateHash(algorithm: HANDLE, hash: *mut HANDLE, object: *mut u8, object_len: DWORD, secret: *mut u8, secret_len: DWORD,
        flags: DWORD) -> i32;
    pub fn BCryptHashData(hash: HANDLE, input: *const u8, len: DWORD, flags: DWORD) -> i32;
    pub fn BCryptFinishHash(hash: HANDLE, output: *mut u8, len: DWORD, flags: DWORD) -> i32;
    pub fn BCryptDestroyHash(hash: HANDLE) -> i32;
    pub fn BCryptCloseAlgorithmProvider(algorithm: HANDLE, flags: DWORD) -> i32;
}

#[link(name = "wtsapi32")]
extern "system" {
    pub fn WTSEnumerateProcessesExW(server: HANDLE, level: *mut DWORD, session: DWORD, info: *mut *mut WTS_PROCESS_INFO_EXW,
        count: *mut DWORD) -> BOOL;
    pub fn WTSFreeMemoryExW(class: i32, memory: *mut c_void, count: DWORD) -> BOOL;
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::mem::size_of;

    #[test]
    fn broker_layouts_match_the_x64_headers() {
        // Wrong: a shifted hEvent makes every overlapped read wait on garbage.
        assert_eq!(size_of::<OVERLAPPED>(), 32);
        assert_eq!(size_of::<SECURITY_ATTRIBUTES>(), 24);
        assert_eq!(size_of::<WTS_PROCESS_INFO_EXW>(), 64);
    }

    #[test]
    fn layouts_match_the_x64_headers() {
        // Wrong: a field of the wrong width shifts every limit after it.
        assert_eq!(size_of::<STARTUPINFOW>(), 104);
        assert_eq!(size_of::<STARTUPINFOEXW>(), 112);
        assert_eq!(size_of::<PROCESS_INFORMATION>(), 24);
        assert_eq!(size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>(), 64);
        assert_eq!(size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(), 144);
        assert_eq!(size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>(), 48);
        assert_eq!(size_of::<BY_HANDLE_FILE_INFORMATION>(), 52);
        assert_eq!(size_of::<PROCESSENTRY32W>(), 568);
        assert_eq!(size_of::<SID_AND_ATTRIBUTES>(), 16);
        assert_eq!(size_of::<ACL>(), 8);
        assert_eq!(size_of::<TRUSTEE_W>(), 32);
        assert_eq!(size_of::<EXPLICIT_ACCESS_W>(), 48);
    }
}
