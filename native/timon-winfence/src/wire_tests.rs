// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// Tests of the `timon-winfence/1` reader. The golden request is the file the
// TypeScript writer is tested against (windows-fence-contract.test.ts): one
// file, read by both sides, so writer and reader cannot drift apart.
use super::*;

const GOLDEN: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../orchestrator/src/host/__fixtures__/winfence-run-v1.bin");

fn golden() -> Vec<u8> {
    std::fs::read(GOLDEN).expect("the golden file orchestrator/src/host/__fixtures__/winfence-run-v1.bin")
}

fn wire(fields: &[&str]) -> Vec<u8> {
    let mut out = Vec::new();
    for f in fields {
        out.extend_from_slice(f.as_bytes());
        out.push(0);
    }
    out
}

/// The golden fields with one replaced (by index of the directive's value).
fn golden_fields() -> Vec<String> {
    let bytes = golden();
    let text = std::str::from_utf8(&bytes[..bytes.len() - 1]).unwrap();
    text.split('\0').map(str::to_string).collect()
}

fn with(edit: impl FnOnce(&mut Vec<String>)) -> Vec<u8> {
    let mut f = golden_fields();
    edit(&mut f);
    wire(&f.iter().map(String::as_str).collect::<Vec<_>>())
}

fn code(bytes: &[u8]) -> &'static str {
    match decode(bytes) {
        Ok(_) => "ok",
        Err(e) => e.code,
    }
}

fn set(f: &mut [String], directive: &str, value: &str) {
    let i = f.iter().position(|x| x == directive).unwrap();
    f[i + 1] = value.to_string();
}

#[test]
fn reads_the_golden_request_field_for_field() {
    // Wrong: the Rust reader and the TypeScript writer disagree on a field.
    let run = decode(&golden()).expect("golden decodes");
    assert_eq!(run.mode, Mode::JobWriteGuard);
    assert_eq!(run.request_id, "m-42:nonce_1");
    assert_eq!(run.program, "C:\\TimonTest\\bin\\cli.exe");
    assert_eq!(run.args, vec!["--print".to_string(), "a b".to_string()]);
    assert_eq!(run.cwd, "C:\\TimonTest\\w1\\repo");
    assert_eq!(
        run.env,
        vec![
            ("LANG".to_string(), "C.UTF-8".to_string()),
            ("PATH".to_string(), "C:\\TimonTest\\bin".to_string()),
            ("TIMON_MISSION_ID".to_string(), "m-42".to_string()),
        ]
    );
    assert_eq!(run.rw, vec!["C:\\TimonTest\\w1\\repo".to_string(), "C:\\TimonTest\\w1\\tmp".to_string()]);
    assert_eq!(run.ro, vec!["C:\\TimonTest\\bin".to_string()]);
    assert_eq!(run.cap.as_deref(), Some("S-1-5-21-1-2-3-4"));
    assert_eq!(run.job_memory, 536_870_912);
    assert_eq!(run.job_procs, 64);
    assert_eq!(run.poll_ms, 2000);
}

#[test]
fn writes_back_the_golden_bytes() {
    // Wrong: a field dropped or reordered on the way through the reader.
    let bytes = golden();
    assert_eq!(encode(&decode(&bytes).unwrap()), bytes);
}

#[test]
fn refuses_a_read_only_root_under_a_writable_root_in_mode_job() {
    // Wrong: a ro folder inherits the write ACE of its rw parent (plan addendum of 29.11.);
    // mode `job` sets no deny ACE, so the shape stays refused there.
    let job = |ro: &'static str| with(move |f| {
        set(f, "mode", "job");
        set(f, "cap", "");
        set(f, "ro", ro);
    });
    assert_eq!(code(&job("C:\\TimonTest\\w1\\repo\\docs")), "ro_under_rw");
    assert_eq!(code(&job("C:\\TIMONTEST\\W1\\TMP")), "ro_under_rw");
    // A sibling with the same prefix is not beneath it.
    assert_eq!(code(&job("C:\\TimonTest\\w1\\repository")), "ok");
    // Under the write guard the reader lets it through: the launcher then
    // demands the deny-write ACE before it starts anything (tests/token.rs).
    assert_eq!(code(&with(|f| set(f, "ro", "C:\\TimonTest\\w1\\repo\\docs"))), "ok");
}

#[test]
fn refuses_every_path_form_but_an_absolute_drive_path() {
    // Wrong: a path form the TypeScript side refuses gets through the launcher.
    let cases = [
        ("relative\\x", "path_relative"),
        ("\\\\server\\share\\x", "path_unc"),
        ("\\\\?\\C:\\x", "path_device"),
        ("\\??\\C:\\x", "path_device"),
        ("C:\\TimonTest\\NUL", "path_device"),
        ("C:\\TimonTest\\com1.txt", "path_device"),
        ("C:\\TimonTest\\a:stream", "path_stream"),
        ("C:\\TimonTest\\..\\x", "path_dotdot"),
        ("C:\\TimonTest\\x.", "path_trailing"),
        ("C:\\TimonTest\\x ", "path_trailing"),
        ("C:\\PROGRA~1\\x", "path_short_name"),
    ];
    for (path, expected) in cases {
        assert_eq!(code(&with(|f| set(f, "program", path))), expected, "{path}");
    }
    // Not normalized: the writer never sends this spelling.
    assert_eq!(code(&with(|f| set(f, "program", "c:\\TimonTest\\bin\\cli.exe"))), "wire_malformed");
    assert_eq!(code(&with(|f| set(f, "program", "C:/TimonTest/bin/cli.exe"))), "wire_malformed");
}

#[test]
fn refuses_a_malformed_frame() {
    // Wrong: a truncated or padded request is read as a shorter or longer one.
    let bytes = golden();
    assert_eq!(code(&bytes[..bytes.len() - 1]), "wire_malformed");
    assert_eq!(code(&[]), "wire_malformed");
    let mut extra = bytes.clone();
    extra.extend_from_slice(b"rw\0C:\\\0");
    assert_eq!(code(&extra), "wire_malformed");
    assert_eq!(code(&with(|f| f[0] = "timon-winfence/2".to_string())), "wire_malformed");
    assert_eq!(code(&with(|f| { f.pop(); })), "wire_malformed");
    let mut bad_utf8 = bytes.clone();
    bad_utf8[20] = 0xff;
    assert_eq!(code(&bad_utf8), "wire_malformed");
    assert_eq!(code(&vec![b'a'; MAX_REQUEST_BYTES + 1]), "too_large");
}

#[test]
fn refuses_limits_the_writer_never_sends() {
    // Wrong: a request without a process limit or with a busy poll runs.
    assert_eq!(code(&with(|f| set(f, "job-procs", "0"))), "limits_invalid");
    assert_eq!(code(&with(|f| set(f, "job-procs", "1025"))), "limits_invalid");
    assert_eq!(code(&with(|f| set(f, "poll-ms", "499"))), "limits_invalid");
    assert_eq!(code(&with(|f| set(f, "poll-ms", "10001"))), "limits_invalid");
    assert_eq!(code(&with(|f| set(f, "job-memory", "9999999999999999"))), "limits_invalid");
    assert_eq!(code(&with(|f| set(f, "job-memory", "01"))), "wire_malformed");
    assert_eq!(code(&with(|f| set(f, "job-memory", "-1"))), "wire_malformed");
    assert_eq!(code(&with(|f| set(f, "job-memory", "0"))), "ok");
}

#[test]
fn refuses_a_forbidden_or_unsorted_environment() {
    // Wrong: the daemon token or a profile path reaches the fenced child.
    assert_eq!(code(&with(|f| set(f, "env", "TIMON_DAEMON_TOKEN=x"))), "env_forbidden");
    assert_eq!(code(&with(|f| set(f, "env", "timon_vault_key=x"))), "env_forbidden");
    assert_eq!(code(&with(|f| set(f, "env", "UserProfile=C:\\x"))), "env_forbidden");
    assert_eq!(code(&with(|f| set(f, "env", "=x"))), "wire_malformed");
    let unsorted = with(|f| {
        let i = f.iter().position(|x| x == "env").unwrap();
        f.swap(i + 1, i + 3);
    });
    assert_eq!(code(&unsorted), "wire_malformed");
    let twice = with(|f| {
        let i = f.iter().position(|x| x == "env").unwrap();
        f[i + 3] = "lang=C".to_string();
    });
    assert_eq!(code(&twice), "wire_malformed");
}

#[test]
fn refuses_a_capability_sid_that_does_not_fit_the_mode() {
    // Wrong: Everyone as restricting SID voids the write guard; mode job with a SID is ambiguous.
    assert_eq!(code(&with(|f| set(f, "cap", "S-1-1-0"))), "sid_forbidden");
    assert_eq!(code(&with(|f| set(f, "cap", "S-1-5-21-1-2-3"))), "sid_malformed");
    assert_eq!(code(&with(|f| set(f, "cap", "S-1-5-21-1-2-3-4294967296"))), "sid_malformed");
    assert_eq!(code(&with(|f| set(f, "cap", ""))), "sid_malformed");
    assert_eq!(code(&with(|f| set(f, "mode", "job"))), "sid_malformed");
    assert_eq!(code(&with(|f| { set(f, "mode", "job"); set(f, "cap", ""); })), "ok");
    assert_eq!(code(&with(|f| { set(f, "mode", "job+low"); set(f, "cap", ""); })), "ok");
    assert_eq!(code(&with(|f| set(f, "mode", "job+low"))), "sid_malformed");
    assert_eq!(code(&with(|f| set(f, "mode", "admin"))), "wire_malformed");
    assert_eq!(code(&with(|f| set(f, "request", "a b"))), "wire_malformed");
}

#[test]
fn reads_mode_job_low_and_refuses_a_capability_sid() {
    // Wrong: job+low with a capability SID is ambiguous with the write guard.
    let run = decode(&with(|f| {
        set(f, "mode", "job+low");
        set(f, "cap", "");
    }))
    .expect("job+low decodes");
    assert_eq!(run.mode, Mode::JobLow);
    assert!(run.cap.is_none());
    let err = decode(&with(|f| set(f, "mode", "job+low"))).unwrap_err();
    assert_eq!(err.code, "sid_malformed");
    assert!(err.detail.contains("job+low"), "{}", err.detail);
}

#[test]
fn refuses_a_cwd_outside_every_root() {
    // Wrong: the child starts in a folder the request never granted.
    assert_eq!(code(&with(|f| set(f, "cwd", "C:\\Elsewhere"))), "wire_malformed");
}

#[test]
fn folds_names_like_the_typescript_side() {
    // Wrong: ß and SS, or a long upper case, compare equal and merge two roots.
    assert_eq!(win_fold("abc"), "ABC");
    assert_eq!(win_fold("ß"), "\0SS\0");
    assert!(!is_under("C:\\STRASSE\\x", "C:\\Straße"));
    assert!(is_under("C:\\Straße\\x", "C:\\STRAßE"));
    assert!(is_under("C:\\x", "C:\\"));
}
