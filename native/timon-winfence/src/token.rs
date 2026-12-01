// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// The write guard's child token (P16b slice 4): the launcher's own token made
// smaller with CreateRestrictedToken(DISABLE_MAX_PRIVILEGE | LUA_TOKEN |
// WRITE_RESTRICTED). The child keeps the user's account and read access, but
// every write access check runs a second time against the restricting SIDs
// only: the child writes where the capability SID (or another SID of the
// chosen set) holds a write ACE, and nowhere else.
//
// Procedure as in openai/codex, codex-rs/windows-sandbox-rs (SHA 6bf1e3e6):
// the flag combination, a capability SID as first restricting SID, and a
// default DACL that names the restricting SIDs so the child can still open
// the objects it creates itself (pipes, processes). Ideas only; this file is
// written from the Win32 documentation and copies no code.
use crate::ffi::*;
use crate::job::wide;
use core::ffi::c_void;
use core::mem::size_of;
use core::ptr::{null, null_mut};

/// Which SIDs restrict the child's writes, beside the capability SID (plan slice 4, D10).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidSet {
    /// (a) the capability SID only
    Capability,
    /// (b) + the logon SID of the session
    WithLogon,
    /// (c) + the logon SID + Everyone
    WithEveryone,
    /// (r, measured beside the plan's three) + RESTRICTED (S-1-5-12), the SID
    /// Windows grants where restricted code is meant to reach (the NUL device)
    WithRestricted,
    /// (n) no restricting SIDs: not a restricted token; only the integrity
    /// level is lowered to Low (Zaun-Bauplan S2 / Stufe 2 candidate). Writes
    /// above Low fail on mandatory integrity alone; DACLs still see the user.
    NoRestricting,
}

/// The default (measured 29.11., Timon-Build reviews/p16b4-lokal.md): no set
/// runs all three fixtures, since a node child with piped stdio fails under
/// every one (libuv's named pipes, made without security attributes, grant
/// writes to SYSTEM, Administrators and the user SID only). (c) is the
/// narrowest set under which git commit (it opens the NUL device, writable
/// for Everyone) and a file in TEMP run; at Low integrity the write probe on
/// C:\Users\Public, C:\ProgramData, C:\Windows\Temp and D:\ found nothing open.
pub const DEFAULT_SID_SET: SidSet = SidSet::WithEveryone;
/// The child runs at Low integrity unless `run --integrity medium` (measurement).
pub const DEFAULT_LOW_INTEGRITY: bool = true;

impl SidSet {
    pub fn parse(text: &str) -> Option<SidSet> {
        match text {
            "a" => Some(SidSet::Capability),
            "b" => Some(SidSet::WithLogon),
            "c" => Some(SidSet::WithEveryone),
            "r" => Some(SidSet::WithRestricted),
            "n" => Some(SidSet::NoRestricting),
            _ => None,
        }
    }
}

fn last_error(step: &str) -> String {
    format!("{step} failed (Win32 error {})", unsafe { GetLastError() })
}

/// A SID the system allocated with LocalAlloc.
pub struct Sid(PSID);

impl Sid {
    pub fn parse(text: &str) -> Result<Sid, String> {
        let mut sid: PSID = null_mut();
        if unsafe { ConvertStringSidToSidW(wide(text).as_ptr(), &mut sid) } == FALSE || sid.is_null() {
            return Err(last_error("ConvertStringSidToSidW"));
        }
        Ok(Sid(sid))
    }
    pub fn ptr(&self) -> PSID {
        self.0
    }
    pub fn equals(&self, other: PSID) -> bool {
        unsafe { IsValidSid(other) != FALSE && EqualSid(self.0, other) != FALSE }
    }
}

impl Drop for Sid {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn sid_text(sid: PSID) -> String {
    let mut text: *mut u16 = null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == FALSE {
        return String::from("?");
    }
    let mut n = 0usize;
    while unsafe { *text.add(n) } != 0 {
        n += 1;
    }
    let out = String::from_utf16_lossy(unsafe { core::slice::from_raw_parts(text, n) });
    unsafe { LocalFree(text as *mut c_void) };
    out
}

pub struct Token(pub HANDLE);

impl Drop for Token {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CloseHandle(self.0) };
        }
    }
}

/// GetTokenInformation into a buffer of the size Windows asks for (8-byte aligned).
fn token_info(token: HANDLE, class: DWORD) -> Result<Vec<u64>, String> {
    let mut size = 0u32;
    unsafe { GetTokenInformation(token, class, null_mut(), 0, &mut size) };
    if size == 0 {
        return Err(last_error("GetTokenInformation(size)"));
    }
    let mut buf = vec![0u64; (size as usize).div_ceil(8)];
    if unsafe { GetTokenInformation(token, class, buf.as_mut_ptr() as *mut c_void, size, &mut size) } == FALSE {
        return Err(last_error("GetTokenInformation"));
    }
    Ok(buf)
}

/// The SIDs of a token: its user first, then every group with its attributes.
pub struct TokenSids {
    _user_buf: Vec<u64>,
    _groups_buf: Vec<u64>,
    pub user: PSID,
    pub groups: Vec<SID_AND_ATTRIBUTES>,
}

impl TokenSids {
    pub fn of(token: HANDLE) -> Result<TokenSids, String> {
        let user_buf = token_info(token, TOKEN_USER_CLASS)?;
        let user = unsafe { (*(user_buf.as_ptr() as *const SID_AND_ATTRIBUTES)).Sid };
        let groups_buf = token_info(token, TOKEN_GROUPS_CLASS)?;
        let count = unsafe { *(groups_buf.as_ptr() as *const u32) } as usize;
        // TOKEN_GROUPS: a DWORD count, then the array at offset 8 on x64.
        let first = unsafe { (groups_buf.as_ptr() as *const u8).add(size_of::<usize>()) as *const SID_AND_ATTRIBUTES };
        let groups = (0..count).map(|i| unsafe { *first.add(i) }).collect();
        Ok(TokenSids { _user_buf: user_buf, _groups_buf: groups_buf, user, groups })
    }
    pub fn logon(&self) -> Option<PSID> {
        self.groups.iter().find(|g| g.Attributes & SE_GROUP_LOGON_ID == SE_GROUP_LOGON_ID).map(|g| g.Sid)
    }
}

pub fn own_token(access: DWORD) -> Result<Token, String> {
    let mut token: HANDLE = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut token) } == FALSE {
        return Err(last_error("OpenProcessToken"));
    }
    Ok(Token(token))
}

/// Refuses a capability SID that is the launcher's own user or one of its
/// groups: as a restricting SID it would grant the child every write the
/// user or that group may make (TICKETS 2026-11-29, launcher slice).
pub fn refuse_own_sid(cap: &str) -> Result<(), String> {
    let token = own_token(TOKEN_QUERY)?;
    let sids = TokenSids::of(token.0)?;
    let cap = Sid::parse(cap)?;
    if cap.equals(sids.user) {
        return Err("sid_own_token: the capability SID is this account's own user SID".into());
    }
    if sids.groups.iter().any(|g| cap.equals(g.Sid)) {
        return Err("sid_own_token: the capability SID is a group of this account's token".into());
    }
    Ok(())
}

/// A primary token for the child: restricted, write-restricted to `set`,
/// with a default DACL for the user, SYSTEM and the restricting SIDs (never Everyone).
pub fn restricted_token(cap: &str, set: SidSet, low_integrity: bool) -> Result<Token, String> {
    let own = own_token(OWN_TOKEN_ACCESS)?;
    restricted_token_from(own.0, cap, set, low_integrity)
}

/// What the child token needs of the own token: CreateRestrictedToken hands
/// the new token the same access, and its default DACL and label are set through it.
pub const OWN_TOKEN_ACCESS: DWORD = TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT;

/// Primary token at Low integrity with no restricting SIDs (mode `job+low`).
/// Exactly `primary_token_from(own, true)`.
pub fn low_token_from(own: HANDLE) -> Result<Token, String> {
    primary_token_from(own, true)
}

/// Primary token copied from `own`, optionally at Low integrity, with no
/// restricting SIDs (`SidSet::NoRestricting` / `--sids n`).
fn primary_token_from(own: HANDLE, low_integrity: bool) -> Result<Token, String> {
    // TokenPrimary; ffi only names the impersonation kind used elsewhere.
    const TOKEN_TYPE_PRIMARY: DWORD = 1;
    let mut child: HANDLE = null_mut();
    let ok = unsafe {
        DuplicateTokenEx(own, OWN_TOKEN_ACCESS, null_mut(), SECURITY_IMPERSONATION, TOKEN_TYPE_PRIMARY, &mut child)
    };
    if ok == FALSE {
        return Err(last_error("DuplicateTokenEx"));
    }
    let child = Token(child);
    if low_integrity {
        let low = Sid::parse(LOW_INTEGRITY_SID)?;
        let mut label = TOKEN_MANDATORY_LABEL {
            Label: SID_AND_ATTRIBUTES { Sid: low.ptr(), Attributes: SE_GROUP_INTEGRITY },
        };
        let label_size = size_of::<TOKEN_MANDATORY_LABEL>() as u32 + unsafe { GetLengthSid(low.ptr()) };
        if unsafe {
            SetTokenInformation(child.0, TOKEN_INTEGRITY_LEVEL_CLASS, &mut label as *mut _ as *mut c_void, label_size)
        } == FALSE
        {
            return Err(last_error("SetTokenInformation(integrity level)"));
        }
    }
    let restricted = token_info(child.0, TOKEN_RESTRICTED_SIDS_CLASS)?;
    if unsafe { *(restricted.as_ptr() as *const u32) } as usize != 0 {
        return Err("the child token holds restricting SIDs".into());
    }
    Ok(child)
}

/// As restricted_token, from a token handle opened before (with OWN_TOKEN_ACCESS) (the broker keeps
/// one, since its hardened token DACL refuses TOKEN_DUPLICATE afterwards).
pub fn restricted_token_from(own: HANDLE, cap: &str, set: SidSet, low_integrity: bool) -> Result<Token, String> {
    if set == SidSet::NoRestricting {
        return primary_token_from(own, low_integrity);
    }
    let sids = TokenSids::of(own)?;
    let cap = Sid::parse(cap)?;
    let everyone = Sid::parse("S-1-1-0")?;
    let restricted_code = Sid::parse("S-1-5-12")?;
    let system = Sid::parse("S-1-5-18")?;
    let low = Sid::parse(LOW_INTEGRITY_SID)?;
    let logon = match set {
        SidSet::WithLogon | SidSet::WithEveryone => Some(sids.logon().ok_or("the launcher's token has no logon SID")?),
        _ => None,
    };
    let mut restricting = vec![SID_AND_ATTRIBUTES { Sid: cap.ptr(), Attributes: 0 }];
    if let Some(l) = logon {
        restricting.push(SID_AND_ATTRIBUTES { Sid: l, Attributes: 0 });
    }
    if set == SidSet::WithEveryone {
        restricting.push(SID_AND_ATTRIBUTES { Sid: everyone.ptr(), Attributes: 0 });
    }
    if set == SidSet::WithRestricted {
        restricting.push(SID_AND_ATTRIBUTES { Sid: restricted_code.ptr(), Attributes: 0 });
    }
    let mut child: HANDLE = null_mut();
    let ok = unsafe {
        CreateRestrictedToken(own, DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED, 0, null(), 0, null(),
            restricting.len() as u32, restricting.as_ptr(), &mut child)
    };
    if ok == FALSE {
        return Err(last_error("CreateRestrictedToken"));
    }
    let child = Token(child);

    let mut owners = vec![sids.user, system.ptr(), cap.ptr()];
    owners.extend(logon);
    let entries: Vec<EXPLICIT_ACCESS_W> = owners.iter().map(|sid| explicit(*sid, GENERIC_ALL, GRANT_ACCESS, NO_INHERITANCE)).collect();
    let mut dacl: *mut ACL = null_mut();
    let err = unsafe { SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), null_mut(), &mut dacl) };
    if err != 0 {
        return Err(format!("SetEntriesInAclW(default DACL) failed (Win32 error {err})"));
    }
    let mut info = TOKEN_DEFAULT_DACL { DefaultDacl: dacl };
    let set_ok = unsafe { SetTokenInformation(child.0, TOKEN_DEFAULT_DACL_CLASS, &mut info as *mut _ as *mut c_void, size_of::<TOKEN_DEFAULT_DACL>() as u32) };
    unsafe { LocalFree(dacl as *mut c_void) };
    if set_ok == FALSE {
        return Err(last_error("SetTokenInformation(default DACL)"));
    }
    // Low integrity: WRITE_RESTRICTED leaves DELETE (and so rename) and the
    // impersonation of another token of the account to the user SID alone.
    // Mandatory integrity control covers both: no write up (DELETE included)
    // to anything above Low, no impersonation of a higher token. The writable
    // roots carry a Low label for this (acl.rs).
    let mut label = TOKEN_MANDATORY_LABEL { Label: SID_AND_ATTRIBUTES { Sid: low.ptr(), Attributes: SE_GROUP_INTEGRITY } };
    let label_size = size_of::<TOKEN_MANDATORY_LABEL>() as u32 + unsafe { GetLengthSid(low.ptr()) };
    if low_integrity
        && unsafe { SetTokenInformation(child.0, TOKEN_INTEGRITY_LEVEL_CLASS, &mut label as *mut _ as *mut c_void, label_size) } == FALSE
    {
        return Err(last_error("SetTokenInformation(integrity level)"));
    }
    // Read back: a token that lost its restricting SIDs must not pass for guarded.
    let restricted = token_info(child.0, TOKEN_RESTRICTED_SIDS_CLASS)?;
    if unsafe { *(restricted.as_ptr() as *const u32) } as usize != restricting.len() {
        return Err("the child token does not hold the restricting SIDs".into());
    }
    Ok(child)
}

/// Gives this process and its token a Medium label with no-write-up,
/// no-read-up and no-execute-up: the Low child then cannot open its launcher
/// for TERMINATE (an execute right of a process) nor the launcher's token.
/// Processes of the account opened at Medium (the daemon's stop) are not affected.
pub fn harden_self() -> Result<(), String> {
    const SDDL: &str = "S:(ML;;NWNRNX;;;ME)";
    let mut sd: *mut c_void = null_mut();
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(SDDL).as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) } == FALSE {
        return Err(last_error("ConvertStringSecurityDescriptorToSecurityDescriptorW(self label)"));
    }
    let (mut present, mut defaulted, mut sacl): (BOOL, BOOL, *mut ACL) = (FALSE, FALSE, null_mut());
    let got = unsafe { GetSecurityDescriptorSacl(sd, &mut present, &mut sacl, &mut defaulted) } != FALSE && present != FALSE;
    let result = if !got {
        Err(last_error("GetSecurityDescriptorSacl(self label)"))
    } else {
        let process = unsafe { SetSecurityInfo(GetCurrentProcess(), SE_KERNEL_OBJECT, LABEL_SECURITY_INFORMATION, null_mut(), null_mut(), null_mut(), sacl) };
        let token = own_token(WRITE_OWNER).and_then(|t| {
            match unsafe { SetSecurityInfo(t.0, SE_KERNEL_OBJECT, LABEL_SECURITY_INFORMATION, null_mut(), null_mut(), null_mut(), sacl) } {
                0 => Ok(()),
                err => Err(format!("SetSecurityInfo(own token label) failed (Win32 error {err})")),
            }
        });
        match (process, token) {
            (0, Ok(())) => Ok(()),
            (0, Err(e)) => Err(e),
            (err, _) => Err(format!("SetSecurityInfo(own process label) failed (Win32 error {err})")),
        }
    };
    unsafe { LocalFree(sd) };
    result
}

/// One EXPLICIT_ACCESS_W naming `sid` directly (the SID must outlive the call that reads it).
pub fn explicit(sid: PSID, mask: DWORD, mode: DWORD, inheritance: DWORD) -> EXPLICIT_ACCESS_W {
    EXPLICIT_ACCESS_W {
        grfAccessPermissions: mask,
        grfAccessMode: mode,
        grfInheritance: inheritance,
        Trustee: TRUSTEE_W { pMultipleTrustee: null_mut(), MultipleTrusteeOperation: 0, TrusteeForm: TRUSTEE_IS_SID, TrusteeType: 0,
            ptstrName: sid as *mut u16 },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_the_three_measured_sets() {
        // Wrong: a typo selects a wider set than the one asked for.
        assert_eq!(SidSet::parse("a"), Some(SidSet::Capability));
        assert_eq!(SidSet::parse("b"), Some(SidSet::WithLogon));
        assert_eq!(SidSet::parse("c"), Some(SidSet::WithEveryone));
        assert_eq!(SidSet::parse("r"), Some(SidSet::WithRestricted));
        // `n`: Low integrity without restricting SIDs (not a restricted token).
        assert_eq!(SidSet::parse("n"), Some(SidSet::NoRestricting));
        assert_eq!(SidSet::parse("C"), None);
        assert_eq!(SidSet::parse("N"), None);
        assert_eq!(SidSet::parse(""), None);
    }

    #[test]
    fn refuses_the_own_user_sid_and_accepts_a_foreign_one() {
        // Wrong: the launcher only checks the SID's shape, and the account's own SID passes.
        let token = own_token(TOKEN_QUERY).unwrap();
        let user = sid_text(TokenSids::of(token.0).unwrap().user);
        assert!(refuse_own_sid(&user).unwrap_err().starts_with("sid_own_token"));
        assert!(refuse_own_sid("S-1-5-21-1-2-3-4").is_ok());
    }

    #[test]
    fn the_child_token_holds_exactly_the_chosen_restricting_sids() {
        // Wrong: CreateRestrictedToken without the SIDs leaves the child free to write as the user.
        for (set, n) in [
            (SidSet::Capability, 1u32),
            (SidSet::WithLogon, 2),
            (SidSet::WithEveryone, 3),
            (SidSet::WithRestricted, 2),
            (SidSet::NoRestricting, 0),
        ] {
            let token = restricted_token("S-1-5-21-1-2-3-4", set, true).unwrap();
            let info = token_info(token.0, TOKEN_RESTRICTED_SIDS_CLASS).unwrap();
            assert_eq!(unsafe { *(info.as_ptr() as *const u32) }, n, "{set:?}");
        }
    }

    #[test]
    fn low_token_from_is_low_with_no_restricting_sids() {
        // Wrong: job+low keeps Medium or invents restricting SIDs.
        let own = own_token(OWN_TOKEN_ACCESS).unwrap();
        let token = low_token_from(own.0).unwrap();
        let restricted = token_info(token.0, TOKEN_RESTRICTED_SIDS_CLASS).unwrap();
        assert_eq!(unsafe { *(restricted.as_ptr() as *const u32) }, 0);
        let info = token_info(token.0, TOKEN_INTEGRITY_LEVEL_CLASS).unwrap();
        let label = unsafe { *(info.as_ptr() as *const SID_AND_ATTRIBUTES) };
        assert_eq!(sid_text(label.Sid), LOW_INTEGRITY_SID);
    }
}
