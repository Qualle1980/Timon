// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
use super::*;

const GOLDEN: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../orchestrator/src/host/__fixtures__/winfence-broker-frames-v1.bin");
const RUN_GOLDEN: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../orchestrator/src/host/__fixtures__/winfence-run-v1.bin");

/// The golden frames, written out by hand: the file must hold exactly these.
fn golden_frames() -> Vec<Frame> {
    let run = std::fs::read(RUN_GOLDEN).expect("the run golden file");
    vec![
        Frame::new("launch").with("request", "m-42:nonce_1").data(run),
        Frame::new("job").with("request", "m-42:nonce_1").with("state", "running").with("code", "").with("fresh", "yes"),
        Frame::new("stdout").data(b"hello\n".to_vec()),
        Frame::new("exit").with("code", "0"),
        Frame::new("error").with("code", "too_large").with("detail", "70000 bytes announced, limit 65536"),
        Frame::new("jobs").with("job", "m-42:nonce_1 exited 0").with("job", "m-43:x killed 143"),
        Frame::new("status").with("state", "out_of_job").with("running", "0").with("known", "2").with("write-guard", "off"),
        Frame::new("probe"),
    ]
}

#[test]
fn the_golden_file_holds_exactly_the_hand_written_frames() {
    // Wrong: the Rust and TypeScript codecs drift apart and the hull cannot read the broker.
    let golden = std::fs::read(GOLDEN).expect("orchestrator/src/host/__fixtures__/winfence-broker-frames-v1.bin");
    let frames = split_all(&golden).unwrap();
    assert_eq!(frames, golden_frames());
    let mut again = Vec::new();
    for f in &frames {
        again.extend(encode(f).unwrap());
    }
    assert_eq!(again, golden);
    // The launch frame carries a run the launcher itself accepts.
    let run = crate::wire::decode(frames[0].data.as_ref().unwrap()).unwrap();
    assert_eq!(run.request_id, frames[0].get("request"));
}

fn body(fields: &[&str], data: Option<&[u8]>) -> Vec<u8> {
    let mut out = Vec::new();
    for f in fields {
        out.extend_from_slice(f.as_bytes());
        out.push(0);
    }
    if let Some(d) = data {
        out.extend_from_slice(b"data\0");
        out.extend_from_slice(d);
    }
    out
}

fn code_of(r: Result<Frame, FrameError>) -> &'static str {
    r.unwrap_err().code
}

#[test]
fn refuses_a_frame_announced_past_the_limit_before_reading_it() {
    // Wrong: the broker allocates whatever a client announces (4 GiB) and the slot runs out of memory.
    assert_eq!(body_length(((MAX_FRAME_BYTES + 1) as u32).to_le_bytes()).unwrap_err().code, "too_large");
    assert_eq!(body_length(u32::MAX.to_le_bytes()).unwrap_err().code, "too_large");
    assert_eq!(body_length(0u32.to_le_bytes()).unwrap_err().code, "wire_malformed");
    assert_eq!(body_length((MAX_FRAME_BYTES as u32).to_le_bytes()).unwrap(), MAX_FRAME_BYTES);
}

#[test]
fn an_answer_never_grows_past_64_kib() {
    // Wrong: a long `jobs` list or stdout chunk goes out whole and the hull reads it as two frames.
    let mut f = Frame::new("jobs");
    for i in 0..3000 {
        f = f.with("job", format!("{}-{i} exited 0", "x".repeat(20)));
    }
    assert_eq!(encode(&f).unwrap_err().code, "too_large");
    let big = Frame::new("stdout").data(vec![b'a'; MAX_FRAME_BYTES]);
    assert_eq!(encode(&big).unwrap_err().code, "too_large");
    let fits = Frame::new("stdout").data(vec![b'a'; MAX_CHUNK_BYTES]);
    assert!(encode(&fits).is_ok());
}

#[test]
fn a_cut_stream_is_truncated_never_a_shorter_frame() {
    // Wrong: the reader takes the bytes it has as the whole frame, and a cut `launch` runs a shorter command.
    let whole = encode(&golden_frames()[0]).unwrap();
    for cut in [1, 3, 4, 5, whole.len() / 2, whole.len() - 1] {
        let (frames, used) = split(&whole[..cut]).unwrap();
        assert!(frames.is_empty() && used == 0, "cut {cut}");
        assert_eq!(split_all(&whole[..cut]).unwrap_err().code, "frame_truncated", "cut {cut}");
    }
    // A shorter length prefix over the same bytes: the body no longer parses.
    let mut lying = whole.clone();
    lying[..4].copy_from_slice(&((whole.len() - 4 - 10) as u32).to_le_bytes());
    assert!(split_all(&lying).is_err());
}

#[test]
fn a_repeated_or_reordered_field_is_refused() {
    // Wrong: the second `request` wins, and the broker launches under an id the client never checked.
    let run = std::fs::read(RUN_GOLDEN).unwrap();
    let twice = body(&[BROKER_HEADER, "launch", "request", "a", "request", "b"], Some(&run));
    assert_eq!(code_of(decode_body(&twice)), "wire_malformed");
    let order = body(&[BROKER_HEADER, "job", "state", "running", "request", "a", "code", "", "fresh", "yes"], None);
    assert_eq!(code_of(decode_body(&order)), "wire_malformed");
    let missing = body(&[BROKER_HEADER, "kill"], None);
    assert_eq!(code_of(decode_body(&missing)), "wire_malformed");
    let extra = body(&[BROKER_HEADER, "probe", "x", "y"], None);
    assert_eq!(code_of(decode_body(&extra)), "wire_malformed");
}

#[test]
fn refuses_a_foreign_header_kind_or_value() {
    // Wrong: any message that parses is obeyed, a typo or an old peer included.
    assert_eq!(code_of(decode_body(&body(&["timon-winfence-broker/2", "probe"], None))), "wire_malformed");
    assert_eq!(code_of(decode_body(&body(&[BROKER_HEADER, "shutdown"], None))), "wire_malformed");
    assert_eq!(code_of(decode_body(&body(&[BROKER_HEADER, "kill", "request", "a b"], None))), "wire_malformed");
    assert_eq!(code_of(decode_body(&body(&[BROKER_HEADER, "exit", "code", "007"], None))), "wire_malformed");
    assert_eq!(code_of(decode_body(&body(&[BROKER_HEADER, "error", "code", "anything", "detail", ""], None))), "wire_malformed");
    assert_eq!(code_of(decode_body(&body(&[BROKER_HEADER, "stdin"], Some(b"")))), "wire_malformed");
    assert_eq!(code_of(decode_body(&body(&[BROKER_HEADER, "probe"], Some(b"x")))), "wire_malformed");
    let mut no_nul = body(&[BROKER_HEADER, "probe"], None);
    no_nul.pop();
    assert_eq!(code_of(decode_body(&no_nul)), "wire_malformed");
}

#[test]
fn data_may_hold_any_byte_and_comes_back_whole() {
    // Wrong: stdio bytes with a NUL end the frame early, and the hull loses the rest of the output.
    let bytes: Vec<u8> = (0..=255u8).chain([0, 0, b'd', b'a', b't', b'a', 0]).collect();
    let f = Frame::new("stdout").data(bytes.clone());
    let (frames, used) = split(&encode(&f).unwrap()).unwrap();
    assert_eq!(used, encode(&f).unwrap().len());
    assert_eq!(frames[0].data.as_deref(), Some(bytes.as_slice()));
}

#[test]
fn an_error_detail_is_cut_and_cleaned_never_refused() {
    // Wrong: a long or multi-line OS message makes the error itself unsendable, and the client hears nothing.
    let f = Frame::error("os_error", &format!("line one\nline two {}", "ä".repeat(400)));
    let encoded = encode(&f).unwrap();
    let back = split_all(&encoded).unwrap();
    assert!(back[0].get("detail").len() <= 512);
    assert!(!back[0].get("detail").contains('\n'));
}

#[test]
fn a_status_may_name_who_was_outside_and_reads_the_same_without() {
    // Wrong: the new field breaks the status of a broker that has nothing to name (every
    // ready broker), or a line with a line break rides along into the hull's output.
    let plain = Frame::new("status").with("state", "ready").with("running", "0").with("known", "0").with("write-guard", "off");
    assert_eq!(split_all(&encode(&plain).unwrap()).unwrap()[0], plain);
    let with_low = Frame::new("status").with("state", "ready").with("running", "0").with("known", "0").with("write-guard", "off").with("low", "on");
    assert_eq!(split_all(&encode(&with_low).unwrap()).unwrap()[0], with_low);
    let line = r"at=2026-11-30T12:00:00Z pid=4242 created=2026-11-30T11:59:58Z parent=7 session=0 image=C:\Windows\System32\conhost.exe";
    let named = Frame::new("status").with("state", "out_of_job").with("running", "0").with("known", "0").with("write-guard", "off").with("outside", line);
    assert_eq!(split_all(&encode(&named).unwrap()).unwrap()[0].get("outside"), line);
    let twice = named.clone().with("outside", line);
    assert_eq!(encode(&twice).unwrap_err().code, "wire_malformed");
    let broken = plain.clone().with("outside", "a\nb");
    assert_eq!(encode(&broken).unwrap_err().code, "wire_malformed");
    let long = plain.with("outside", "x".repeat(513));
    assert_eq!(encode(&long).unwrap_err().code, "wire_malformed");
}
