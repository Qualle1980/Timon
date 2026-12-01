// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// Reader of the `timon-winfence/1` request (orchestrator/src/host/
// windows-fence-contract.ts writes it): UTF-8, every field NUL-terminated,
// the header, then directive/value pairs in a fixed order (mode, request,
// program, cwd, arg*, env*, rw*, ro*, cap, job-memory, job-procs, poll-ms).
//
// The launcher checks again what Timon already checked: a byte sequence the
// writer would not produce is refused, never read as something close to it.
// Errors carry the contract's codes and never repeat an env value.

pub const HEADER: &str = "timon-winfence/1";
pub const MAX_REQUEST_BYTES: usize = 64 * 1024;
pub const MAX_ROOTS: usize = 64;
const MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Mode {
    Job,
    JobWriteGuard,
    /// Job limits plus a Low-integrity primary token (no restricting SIDs).
    JobLow,
}

// rw, ro, cap and the request id are read by the write guard (slice 4); this slice checks them only.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct Run {
    pub mode: Mode,
    pub request_id: String,
    pub program: String,
    pub cwd: String,
    pub args: Vec<String>,
    /// Sorted by upper-cased name, as the environment block wants it.
    pub env: Vec<(String, String)>,
    pub rw: Vec<String>,
    pub ro: Vec<String>,
    pub cap: Option<String>,
    /// Bytes; 0 = no memory limit.
    pub job_memory: u64,
    pub job_procs: u32,
    pub poll_ms: u32,
}

#[derive(Debug)]
pub struct WireError {
    pub code: &'static str,
    pub detail: String,
}

fn fail<T>(code: &'static str, detail: impl Into<String>) -> Result<T, WireError> {
    Err(WireError { code, detail: detail.into() })
}

// Paths ----------------------------------------------------------------------

/// Backslashes, upper-case drive letter, no repeated or trailing separator except the root's.
pub fn normalize(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for c in path.chars() {
        let c = if c == '/' { '\\' } else { c };
        if c == '\\' && out.ends_with('\\') {
            continue;
        }
        out.push(c);
    }
    let bytes = out.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_lowercase() && bytes[1] == b':' {
        let upper = (bytes[0] as char).to_ascii_uppercase();
        out.replace_range(0..1, &upper.to_string());
    }
    if out.len() > 3 && out.ends_with('\\') {
        out.pop();
    }
    out
}

fn is_reserved_device(segment: &str) -> bool {
    let chars: Vec<char> = segment.chars().collect();
    let up = |i: usize| chars.get(i).map(|c| c.to_ascii_uppercase());
    let head: String = (0..3).filter_map(up).collect();
    let rest_from = match head.as_str() {
        "CON" | "PRN" | "AUX" | "NUL" => 3,
        "COM" | "LPT" => match chars.get(3) {
            Some(c) if ('1'..='9').contains(c) || ['¹', '²', '³'].contains(c) => 4,
            _ => return false,
        },
        _ => return false,
    };
    let mut rest = chars[rest_from..].iter().skip_while(|c| c.is_whitespace());
    match rest.next() {
        None => chars.len() == rest_from, // "CON " is trailing, not a device: refused as trailing
        Some('.') => true,
        Some(_) => false,
    }
}

/// Why a path cannot cross the wire, or None (same codes as winfencePathProblem).
pub fn path_problem(path: &str) -> Option<&'static str> {
    if path.contains('\0') {
        return Some("path_nul");
    }
    let slashed = path.replace('/', "\\");
    if slashed.starts_with("\\\\?\\") || slashed.starts_with("\\\\.\\") || slashed.starts_with("\\??\\") {
        return Some("path_device");
    }
    if slashed.starts_with("\\\\") {
        return Some("path_unc");
    }
    let b = slashed.as_bytes();
    if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' || b[2] != b'\\' {
        return Some("path_relative");
    }
    if slashed[2..].contains(':') {
        return Some("path_stream");
    }
    let normal = normalize(&slashed);
    for segment in normal[3..].split('\\').filter(|s| !s.is_empty()) {
        if segment == ".." {
            return Some("path_dotdot");
        }
        if is_reserved_device(segment) {
            return Some("path_device");
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Some("path_trailing");
        }
        let chars: Vec<char> = segment.chars().collect();
        if chars.windows(2).any(|w| w[0] == '~' && w[1].is_ascii_digit()) {
            return Some("path_short_name");
        }
    }
    None
}

/// Upper case one code point at a time; a longer upper case gets its own
/// NUL-fenced key (winFold in the TypeScript side), so ß never equals SS.
pub fn win_fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        let upper: String = c.to_uppercase().collect();
        if upper.encode_utf16().count() == c.len_utf16() {
            out.push_str(&upper);
        } else {
            out.push('\0');
            out.push_str(&upper);
            out.push('\0');
        }
    }
    out
}

/// True when `child` is `parent` or beneath it; a path with a problem is beneath nothing.
pub fn is_under(child: &str, parent: &str) -> bool {
    if path_problem(child).is_some() || path_problem(parent).is_some() {
        return false;
    }
    let c = win_fold(&normalize(child));
    let p = win_fold(&normalize(parent));
    if c == p {
        return true;
    }
    let prefix = if p.ends_with('\\') { p } else { p + "\\" };
    c.starts_with(&prefix)
}

/// JavaScript compares strings by UTF-16 code unit; so does this.
fn utf16_less(a: &str, b: &str) -> bool {
    a.encode_utf16().lt(b.encode_utf16())
}

// Environment and SIDs ---------------------------------------------------------

const ENV_NEVER: &[&str] = &[
    "TIMON_HOME", "TIMON_DAEMON_TOKEN", "TIMON_VAULT_*", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
    "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP",
];

fn is_never_env(name: &str) -> bool {
    let upper = win_fold(name);
    ENV_NEVER.iter().any(|entry| match entry.strip_suffix('*') {
        Some(prefix) => upper.starts_with(prefix),
        None => upper == *entry,
    })
}

/// An env name an error may show: a plain short name, else only its length.
fn shown_env_name(name: &str) -> String {
    let plain = !name.is_empty()
        && name.len() <= 64
        && name.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if plain { name.to_string() } else { format!("a variable name of {} characters", name.encode_utf16().count()) }
}

fn is_forbidden_sid(sid: &str) -> bool {
    let s = sid.to_ascii_uppercase();
    ["S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-18", "S-1-5-32-544"].contains(&s.as_str()) || s.starts_with("S-1-5-5-")
}

pub fn sid_problem(sid: &str) -> Option<&'static str> {
    if is_forbidden_sid(sid) {
        return Some("sid_forbidden");
    }
    let Some(rest) = sid.strip_prefix("S-1-5-21-") else { return Some("sid_malformed") };
    let subs: Vec<&str> = rest.split('-').collect();
    let ok = subs.len() == 4
        && subs.iter().all(|s| {
            !s.is_empty()
                && s.len() <= 10
                && s.bytes().all(|b| b.is_ascii_digit())
                && (s.len() == 1 || !s.starts_with('0'))
                && s.parse::<u64>().is_ok_and(|n| n <= u32::MAX as u64)
        });
    if ok { None } else { Some("sid_malformed") }
}

// Decode -----------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq)]
enum Count {
    One,
    Many,
}

const ORDER: [(&str, Count); 12] = [
    ("mode", Count::One), ("request", Count::One), ("program", Count::One), ("cwd", Count::One),
    ("arg", Count::Many), ("env", Count::Many), ("rw", Count::Many), ("ro", Count::Many),
    ("cap", Count::One), ("job-memory", Count::One), ("job-procs", Count::One), ("poll-ms", Count::One),
];

fn canonical_number(directive: &str, value: &str) -> Result<u64, WireError> {
    let ok = !value.is_empty()
        && value.len() <= 16
        && value.bytes().all(|b| b.is_ascii_digit())
        && (value == "0" || !value.starts_with('0'));
    if !ok {
        return fail("wire_malformed", format!("{directive} is not a canonical number"));
    }
    Ok(value.parse::<u64>().expect("at most 16 digits"))
}

fn check_path(what: &str, path: &str) -> Result<(), WireError> {
    if let Some(code) = path_problem(path) {
        return fail(code, format!("{what}: {path:?}"));
    }
    if normalize(path) != path {
        return fail("wire_malformed", format!("path not normalized: {path:?}"));
    }
    Ok(())
}

/// The inverse of encodeWinfenceRun; refuses any byte sequence it would not write.
pub fn decode(bytes: &[u8]) -> Result<Run, WireError> {
    if bytes.len() > MAX_REQUEST_BYTES {
        return fail("too_large", format!("{} bytes, limit {MAX_REQUEST_BYTES}", bytes.len()));
    }
    if bytes.last() != Some(&0) {
        return fail("wire_malformed", "the last field has no terminator");
    }
    let Ok(text) = std::str::from_utf8(&bytes[..bytes.len() - 1]) else {
        return fail("wire_malformed", "not valid UTF-8");
    };
    let fields: Vec<&str> = text.split('\0').collect();
    if fields[0] != HEADER {
        return fail("wire_malformed", format!("the header is not {HEADER}"));
    }
    if (fields.len() - 1) % 2 != 0 {
        return fail("wire_malformed", "a directive without a value");
    }
    let mut values: Vec<Vec<String>> = Vec::with_capacity(ORDER.len());
    let mut i = 1;
    for (directive, count) in ORDER {
        let mut got = Vec::new();
        while i < fields.len() && fields[i] == directive && (count == Count::Many || got.is_empty()) {
            got.push(fields[i + 1].to_string());
            i += 2;
        }
        if count == Count::One && got.len() != 1 {
            return fail("wire_malformed", format!("expected {directive} at field {i}"));
        }
        values.push(got);
    }
    if i != fields.len() {
        return fail("wire_malformed", format!("unexpected field {i}"));
    }
    let mut it = values.into_iter();
    let mut next = || it.next().expect("one entry per directive");
    let (mode, request, program, cwd) = (next().remove(0), next().remove(0), next().remove(0), next().remove(0));
    let (args, env_pairs, rw, ro) = (next(), next(), next(), next());
    let (cap, memory, procs, poll) = (next().remove(0), next().remove(0), next().remove(0), next().remove(0));

    let mode = match mode.as_str() {
        "job" => Mode::Job,
        "job+write-guard" => Mode::JobWriteGuard,
        "job+low" => Mode::JobLow,
        _ => return fail("wire_malformed", "unknown mode"),
    };
    let id_ok = (1..=128).contains(&request.len())
        && request.bytes().all(|b| b.is_ascii_alphanumeric() || b == b':' || b == b'_' || b == b'-');
    if !id_ok {
        return fail("wire_malformed", "requestId must match [A-Za-z0-9:_-]{1,128}");
    }

    let job_memory = canonical_number("job-memory", &memory)?;
    let job_procs = canonical_number("job-procs", &procs)?;
    let poll_ms = canonical_number("poll-ms", &poll)?;
    if job_memory > MAX_SAFE_INTEGER {
        return fail("limits_invalid", "jobMemoryBytes must be null or a positive integer");
    }
    if !(1..=1024).contains(&job_procs) {
        return fail("limits_invalid", "activeProcesses must be 1..1024");
    }
    if !(500..=10000).contains(&poll_ms) {
        return fail("limits_invalid", "pollMs must be 500..10000");
    }

    let cap = if cap.is_empty() { None } else { Some(cap) };
    match (mode, &cap) {
        (Mode::JobWriteGuard, None) => return fail("sid_malformed", "mode 'job+write-guard' needs a capability SID"),
        (Mode::JobWriteGuard, Some(_)) if rw.is_empty() => {
            return fail("wire_malformed", "mode 'job+write-guard' needs at least one writable root")
        }
        (Mode::Job, Some(_)) => return fail("sid_malformed", "mode 'job' takes no capability SID"),
        (Mode::JobLow, Some(_)) => return fail("sid_malformed", "mode 'job+low' takes no capability SID"),
        _ => {}
    }
    if let Some(sid) = &cap {
        if let Some(code) = sid_problem(sid) {
            // The value itself never reaches a log.
            return fail(code, "the capability SID is refused");
        }
    }
    if rw.len() > MAX_ROOTS || ro.len() > MAX_ROOTS {
        return fail("too_large", format!("at most {MAX_ROOTS} rw and {MAX_ROOTS} ro roots"));
    }
    check_path("program", &program)?;
    check_path("cwd", &cwd)?;
    for p in &rw {
        check_path("rw", p)?;
    }
    for p in &ro {
        check_path("ro", p)?;
    }
    // A read-only root stays read-only even beneath a writable one: on Windows
    // a child folder inherits the parent's write ACE. Mode `job` and `job+low`
    // guard no file and refuse this shape; under the write guard the launcher
    // starts it only when the ro root holds the deny-write ACE `acl --apply`
    // sets (job.rs).
    if matches!(mode, Mode::Job | Mode::JobLow) {
        for r in &ro {
            if let Some(parent) = rw.iter().find(|w| is_under(r, w)) {
                return fail("ro_under_rw", format!("read-only root {r} lies under writable root {parent}"));
            }
        }
    }
    if !rw.iter().chain(ro.iter()).any(|root| is_under(&cwd, root)) {
        return fail("wire_malformed", "cwd lies under no rw or ro root");
    }

    let mut env: Vec<(String, String)> = Vec::with_capacity(env_pairs.len());
    for (index, pair) in env_pairs.into_iter().enumerate() {
        let eq = match pair.find('=') {
            Some(eq) if eq > 0 => eq,
            _ => return fail("wire_malformed", format!("env field {index} has no name")),
        };
        let (name, value) = (pair[..eq].to_string(), pair[eq + 1..].to_string());
        if name == "__proto__" {
            return fail("env_forbidden", format!("invalid variable {}", shown_env_name(&name)));
        }
        if is_never_env(&name) {
            return fail("env_forbidden", format!("{} is never passed to a fenced child", shown_env_name(&name)));
        }
        if let Some((last, _)) = env.last() {
            if !utf16_less(&win_fold(last), &win_fold(&name)) {
                return fail("wire_malformed", "env not sorted by upper-cased name, or a name twice");
            }
        }
        env.push((name, value));
    }

    Ok(Run { mode, request_id: request, program, cwd, args, env, rw, ro, cap, job_memory, job_procs: job_procs as u32, poll_ms: poll_ms as u32 })
}

/// The writer's byte layout, for the round trip against the golden file.
#[cfg(test)]
pub fn encode(run: &Run) -> Vec<u8> {
    let mode = match run.mode {
        Mode::Job => "job",
        Mode::JobWriteGuard => "job+write-guard",
        Mode::JobLow => "job+low",
    };
    let mut fields: Vec<String> = vec![HEADER.into(), "mode".into(), mode.into(), "request".into(), run.request_id.clone(),
        "program".into(), run.program.clone(), "cwd".into(), run.cwd.clone()];
    for a in &run.args {
        fields.extend(["arg".into(), a.clone()]);
    }
    for (k, v) in &run.env {
        fields.extend(["env".into(), format!("{k}={v}")]);
    }
    for p in &run.rw {
        fields.extend(["rw".into(), p.clone()]);
    }
    for p in &run.ro {
        fields.extend(["ro".into(), p.clone()]);
    }
    fields.extend(["cap".into(), run.cap.clone().unwrap_or_default(), "job-memory".into(), run.job_memory.to_string(),
        "job-procs".into(), run.job_procs.to_string(), "poll-ms".into(), run.poll_ms.to_string()]);
    let mut out = Vec::new();
    for f in fields {
        out.extend_from_slice(f.as_bytes());
        out.push(0);
    }
    out
}

#[cfg(test)]
#[path = "wire_tests.rs"]
mod tests;
