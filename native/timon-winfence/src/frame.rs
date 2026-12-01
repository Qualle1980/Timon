// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// The broker's wire (P16b slice 5): what the client (the hull Timon starts)
// and the broker say to each other over the pipe. The same codec is written
// in orchestrator/src/host/windows-fence-contract.ts; both read the golden
// file orchestrator/src/host/__fixtures__/winfence-broker-frames-v1.bin.
//
//   frame = u32 little-endian body length (1..=65536), then the body
//   body  = "timon-winfence-broker/1" NUL kind NUL (key NUL value NUL)*
//           [ "data" NUL raw-bytes ]
//
// Each kind has a fixed key order and says whether raw data follows (a
// `timon-winfence/1` run for `launch`, stdio bytes for `stdin`, `stdout`,
// `stderr`). A byte sequence the writer would not produce is refused, never
// read as something close to it.

pub const BROKER_HEADER: &str = "timon-winfence-broker/1";
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
/// Stdio bytes per frame: well below the limit, so a frame never needs splitting twice.
pub const MAX_CHUNK_BYTES: usize = 32 * 1024;
const MAX_DETAIL_BYTES: usize = 512;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Count {
    One,
    Many,
    /// Absent on older writers; at most one when present.
    Optional,
}

/// kind, keys in order, raw data follows
type Spec = (&'static str, &'static [(&'static str, Count)], bool);

const KINDS: &[Spec] = &[
    // client -> broker
    ("probe", &[], false),
    ("launch", &[("request", Count::One)], true),
    ("resolve", &[("request", Count::One)], false),
    ("kill", &[("request", Count::One)], false),
    ("query", &[], false),
    ("reset", &[], false),
    ("stdin", &[], true),
    ("stdin-eof", &[], false),
    // broker -> client
    // `low` (S10): absent on older brokers (= off). `outside` (P16d-11): the last
    // line of the out-of-job log; absent on older brokers and while ready.
    ("status", &[("state", Count::One), ("running", Count::One), ("known", Count::One), ("write-guard", Count::One),
        ("low", Count::Optional), ("outside", Count::Optional)], false),
    // `empty` is optional so the golden fixture and older brokers still decode.
    ("job", &[("request", Count::One), ("state", Count::One), ("code", Count::One), ("fresh", Count::One), ("empty", Count::Optional)], false),
    ("jobs", &[("job", Count::Many)], false),
    ("error", &[("code", Count::One), ("detail", Count::One)], false),
    ("stdout", &[], true),
    ("stderr", &[], true),
    ("exit", &[("code", Count::One)], false),
];

/// The codes an `error` frame may carry: the contract's own, then the broker's.
pub const ERROR_CODES: &[&str] = &[
    "path_relative", "path_unc", "path_device", "path_stream", "path_dotdot", "path_trailing", "path_short_name", "path_nul",
    "protected_exposed", "env_forbidden", "limits_invalid", "sid_forbidden", "sid_malformed", "too_large", "wire_malformed",
    "ro_under_rw", "path_encoding", "frame_truncated", "peer_refused", "out_of_job", "busy", "write_guard_off", "low_off",
    "launch_failed", "not_attached", "os_error",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: String,
    pub fields: Vec<(String, String)>,
    pub data: Option<Vec<u8>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct FrameError {
    pub code: &'static str,
    pub detail: String,
}

fn fail<T>(code: &'static str, detail: impl Into<String>) -> Result<T, FrameError> {
    Err(FrameError { code, detail: detail.into() })
}

impl Frame {
    pub fn new(kind: &str) -> Frame {
        Frame { kind: kind.into(), fields: vec![], data: None }
    }
    pub fn with(mut self, key: &str, value: impl Into<String>) -> Frame {
        self.fields.push((key.into(), value.into()));
        self
    }
    pub fn data(mut self, bytes: Vec<u8>) -> Frame {
        self.data = Some(bytes);
        self
    }
    /// The first value of `key` ("" when absent; decode guarantees presence).
    pub fn get(&self, key: &str) -> &str {
        self.fields.iter().find(|(k, _)| k == key).map_or("", |(_, v)| v.as_str())
    }
    pub fn all(&self, key: &str) -> Vec<&str> {
        self.fields.iter().filter(|(k, _)| k == key).map(|(_, v)| v.as_str()).collect()
    }
    pub fn error(code: &'static str, detail: &str) -> Frame {
        // A detail never grows past the limit, and never splits a character.
        let mut cut = detail.len().min(MAX_DETAIL_BYTES);
        while !detail.is_char_boundary(cut) {
            cut -= 1;
        }
        let clean: String = detail[..cut].chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
        Frame::new("error").with("code", code).with("detail", clean)
    }
}

pub fn request_id_ok(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b':' || b == b'_' || b == b'-')
}

fn decimal_ok(v: &str, max: u64) -> bool {
    !v.is_empty() && v.len() <= 10 && v.bytes().all(|b| b.is_ascii_digit()) && (v == "0" || !v.starts_with('0'))
        && v.parse::<u64>().is_ok_and(|n| n <= max)
}

const JOB_STATES: &[&str] = &["unknown", "running", "exited", "killed", "failed"];

/// One `jobs` entry: `<request> <state> <code>` (code may be empty: then the line ends in a space).
fn job_line_ok(line: &str) -> bool {
    let parts: Vec<&str> = line.split(' ').collect();
    parts.len() == 3 && request_id_ok(parts[0]) && JOB_STATES.contains(&parts[1]) && parts[1] != "unknown"
        && (parts[2].is_empty() || decimal_ok(parts[2], u32::MAX as u64))
}

fn value_ok(kind: &str, key: &str, v: &str) -> bool {
    match (kind, key) {
        (_, "request") => request_id_ok(v),
        ("status", "state") => v == "ready" || v == "out_of_job",
        ("job", "state") => JOB_STATES.contains(&v),
        ("status", "running") | ("status", "known") => decimal_ok(v, 65535),
        ("status", "write-guard") | ("status", "low") => v == "on" || v == "off",
        ("job", "fresh") | ("job", "empty") => v == "yes" || v == "no",
        ("job", "code") => v.is_empty() || decimal_ok(v, u32::MAX as u64),
        ("exit", "code") => decimal_ok(v, u32::MAX as u64),
        ("error", "code") => ERROR_CODES.contains(&v),
        ("error", "detail") | ("status", "outside") => v.len() <= MAX_DETAIL_BYTES && !v.chars().any(char::is_control),
        ("jobs", "job") => job_line_ok(v),
        _ => false,
    }
}

fn spec(kind: &str) -> Option<&'static Spec> {
    KINDS.iter().find(|(k, _, _)| *k == kind)
}

/// Checks the frame against its kind's spec: the same rules decode applies.
fn check(frame: &Frame) -> Result<(), FrameError> {
    let Some((_, keys, has_data)) = spec(&frame.kind) else { return fail("wire_malformed", "unknown kind") };
    let mut i = 0;
    for (key, count) in keys.iter() {
        let mut got = 0;
        while i < frame.fields.len() && frame.fields[i].0 == *key && (*count == Count::Many || got == 0) {
            if !value_ok(&frame.kind, key, &frame.fields[i].1) {
                return fail("wire_malformed", format!("{} {key}: value refused", frame.kind));
            }
            got += 1;
            i += 1;
        }
        if *count == Count::One && got != 1 {
            return fail("wire_malformed", format!("{}: expected {key}", frame.kind));
        }
        if *count == Count::Optional && got > 1 {
            return fail("wire_malformed", format!("{}: repeated {key}", frame.kind));
        }
    }
    if i != frame.fields.len() {
        return fail("wire_malformed", format!("{}: unexpected field {i}", frame.kind));
    }
    match (&frame.data, has_data) {
        (Some(d), true) if !d.is_empty() => Ok(()),
        (None, false) => Ok(()),
        (_, true) => fail("wire_malformed", format!("{} needs data", frame.kind)),
        (Some(_), false) => fail("wire_malformed", format!("{} takes no data", frame.kind)),
    }
}

/// The body only (no length prefix).
pub fn encode_body(frame: &Frame) -> Result<Vec<u8>, FrameError> {
    check(frame)?;
    let mut out = Vec::new();
    let mut push = |s: &str| {
        out.extend_from_slice(s.as_bytes());
        out.push(0);
    };
    push(BROKER_HEADER);
    push(&frame.kind);
    for (k, v) in &frame.fields {
        push(k);
        push(v);
    }
    if let Some(d) = &frame.data {
        push("data");
        out.extend_from_slice(d);
    }
    if out.len() > MAX_FRAME_BYTES {
        return fail("too_large", format!("{} bytes, limit {MAX_FRAME_BYTES}", out.len()));
    }
    Ok(out)
}

/// Length prefix and body, ready for the pipe.
pub fn encode(frame: &Frame) -> Result<Vec<u8>, FrameError> {
    let body = encode_body(frame)?;
    let mut out = (body.len() as u32).to_le_bytes().to_vec();
    out.extend_from_slice(&body);
    Ok(out)
}

/// The length a prefix announces, or why the frame is refused before its body is read.
pub fn body_length(prefix: [u8; 4]) -> Result<usize, FrameError> {
    let n = u32::from_le_bytes(prefix) as usize;
    if n == 0 {
        return fail("wire_malformed", "an empty frame");
    }
    if n > MAX_FRAME_BYTES {
        return fail("too_large", format!("{n} bytes announced, limit {MAX_FRAME_BYTES}"));
    }
    Ok(n)
}

pub fn decode_body(body: &[u8]) -> Result<Frame, FrameError> {
    if body.len() > MAX_FRAME_BYTES {
        return fail("too_large", format!("{} bytes, limit {MAX_FRAME_BYTES}", body.len()));
    }
    let mut pos = 0;
    let next_field = |pos: &mut usize| -> Result<String, FrameError> {
        let Some(end) = body[*pos..].iter().position(|b| *b == 0) else {
            return fail("wire_malformed", "a field has no terminator");
        };
        let text = std::str::from_utf8(&body[*pos..*pos + end]).map_err(|_| FrameError { code: "wire_malformed", detail: "not valid UTF-8".into() })?;
        *pos += end + 1;
        Ok(text.to_string())
    };
    if next_field(&mut pos)? != BROKER_HEADER {
        return fail("wire_malformed", format!("the header is not {BROKER_HEADER}"));
    }
    let kind = next_field(&mut pos)?;
    let Some((_, keys, has_data)) = spec(&kind) else { return fail("wire_malformed", "unknown kind") };
    let mut frame = Frame::new(&kind);
    // Read key/value pairs while the next field is the expected key, then data.
    'keys: for (key, count) in keys.iter() {
        loop {
            if pos >= body.len() {
                break 'keys;
            }
            let save = pos;
            let k = next_field(&mut pos)?;
            if k != *key
                || ((*count == Count::One || *count == Count::Optional)
                    && frame.fields.iter().any(|(fk, _)| fk == key))
            {
                pos = save;
                break;
            }
            let v = next_field(&mut pos)?;
            frame.fields.push((k, v));
            if *count == Count::One || *count == Count::Optional {
                break;
            }
        }
    }
    if *has_data {
        if next_field(&mut pos)? != "data" {
            return fail("wire_malformed", format!("{kind} needs data"));
        }
        frame.data = Some(body[pos..].to_vec());
        pos = body.len();
    }
    if pos != body.len() {
        return fail("wire_malformed", "bytes after the last field");
    }
    check(&frame)?;
    Ok(frame)
}

/// Splits a byte stream into frames; `rest` keeps an incomplete tail. At the
/// end of a stream a non-empty tail is `frame_truncated`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn split(stream: &[u8]) -> Result<(Vec<Frame>, usize), FrameError> {
    let mut frames = Vec::new();
    let mut at = 0;
    while stream.len() - at >= 4 {
        let n = body_length(stream[at..at + 4].try_into().expect("four bytes"))?;
        if stream.len() - at - 4 < n {
            break;
        }
        frames.push(decode_body(&stream[at + 4..at + 4 + n])?);
        at += 4 + n;
    }
    Ok((frames, at))
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn split_all(stream: &[u8]) -> Result<Vec<Frame>, FrameError> {
    let (frames, used) = split(stream)?;
    if used != stream.len() {
        return fail("frame_truncated", format!("{} bytes after the last whole frame", stream.len() - used));
    }
    Ok(frames)
}

#[cfg(test)]
#[path = "frame_tests.rs"]
mod tests;
