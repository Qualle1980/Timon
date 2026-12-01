// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// `timon-winfence client ...` (P16b slice 5): the hull Timon starts like any
// wrapper. It checks the broker before it says a word (src/peer.rs: server
// process, image path, SHA-256, token user = slot SID, not restricted), then
// sends one request. For `launch` it stays attached: its stdin goes to the
// child, the child's stdout and stderr come out of it, and it ends with the
// child's exit code. When the hull dies, the broker ends the job.
//
//   timon-winfence client --pipe <name> --broker-exe <path> --broker-sha256 <hex> --slot <SID>
//       probe | query | reset | resolve <requestId> | kill <requestId> | launch <request-file>
//
// Exit codes of the hull itself (also in orchestrator/src/host/windows-fence-contract.ts,
// WINFENCE_CLIENT_EXIT): 64 usage, 69 no broker listens (or it is busy),
// 70 the request id was launched before (the answer names the job; not
// started again), 71 os error in the broker, 74 the connection broke after
// `launch` was sent: the outcome is unknown, ask `resolve`, 76 the broker
// failed the peer check or broke the protocol, 77 the broker refused us
// (peer, out_of_job, write guard off), 78 invalid request, 127 the program
// could not start. Any other code is the child's own.
use crate::frame::{self, Frame};
use crate::peer::{self, Expected};
use crate::pipe::{self, Pipe, ReadError};
use crate::token::Sid;
use crate::wire;
use std::io::{Read, Write};
use std::sync::Arc;

pub const EXIT_UNAVAILABLE: i32 = 69;
pub const EXIT_ALREADY_LAUNCHED: i32 = 70;
pub const EXIT_OUTCOME_UNKNOWN: i32 = 74;
pub const EXIT_PROTOCOL: i32 = 76;
pub const EXIT_REFUSED: i32 = 77;

fn usage() -> i32 {
    eprintln!(
        "usage: timon-winfence client --pipe <name> --broker-exe <path> --broker-sha256 <hex> --slot <SID> [--broker-parent task|any]\n       \
         probe | query | reset | resolve <requestId> | kill <requestId> | launch <request-file>"
    );
    crate::EXIT_USAGE
}

/// The hull's exit code for a broker error code.
pub fn exit_for(code: &str) -> i32 {
    match code {
        "peer_refused" | "out_of_job" | "write_guard_off" | "low_off" => EXIT_REFUSED,
        "busy" => EXIT_UNAVAILABLE,
        "os_error" => crate::job::EXIT_OS_ERROR,
        "launch_failed" => crate::job::EXIT_LAUNCH_FAILED,
        "not_attached" => EXIT_PROTOCOL,
        _ => crate::job::EXIT_INVALID_REQUEST,
    }
}

fn say_error(f: &Frame) -> i32 {
    eprintln!("timon-winfence client: the broker refused: {}: {}", f.get("code"), f.get("detail"));
    exit_for(f.get("code"))
}

/// Prints an answer as one line per item; an `error` answer goes to stderr.
fn print_answer(f: &Frame) -> i32 {
    match f.kind.as_str() {
        "status" => {
            // `low` is optional on older brokers; absent means off.
            let low = if f.get("low").is_empty() { "off" } else { f.get("low") };
            println!(
                "status state={} running={} known={} write-guard={} low={}",
                f.get("state"),
                f.get("running"),
                f.get("known"),
                f.get("write-guard"),
                low
            );
            // A second line, so a reader of the first one alone (an older Timon) is not disturbed.
            if !f.get("outside").is_empty() {
                println!("outside {}", f.get("outside"));
            }
        }
        "job" => println!(
            "job request={} state={} code={} fresh={} empty={}",
            f.get("request"),
            f.get("state"),
            f.get("code"),
            f.get("fresh"),
            f.get("empty")
        ),
        "jobs" => {
            let all = f.all("job");
            println!("jobs {}", all.len());
            for j in all {
                println!("job {j}");
            }
        }
        "error" => return say_error(f),
        other => {
            eprintln!("timon-winfence client: the broker answered with {other:?}");
            return EXIT_PROTOCOL;
        }
    }
    0
}

struct Args {
    pipe: String,
    exe: String,
    sha256: String,
    slot: String,
    /// `--broker-parent any`: tests that start a broker themselves; default: the Task Scheduler.
    task_parent: bool,
    op: Vec<String>,
}

fn parse(args: &[String]) -> Option<Args> {
    let (mut pipe, mut exe, mut sha, mut slot, mut parent) = (None, None, None, None, None);
    let mut i = 0;
    while i + 1 < args.len() && args[i].starts_with("--") {
        let v = Some(args[i + 1].clone());
        match args[i].as_str() {
            "--pipe" if pipe.is_none() => pipe = v,
            "--broker-exe" if exe.is_none() => exe = v,
            "--broker-sha256" if sha.is_none() => sha = v,
            "--slot" if slot.is_none() => slot = v,
            "--broker-parent" if parent.is_none() => parent = v,
            _ => return None,
        }
        i += 2;
    }
    let task_parent = match parent.as_deref() {
        None | Some("task") => true,
        Some("any") => false,
        Some(_) => return None,
    };
    Some(Args { pipe: pipe?, exe: exe?, sha256: sha?, slot: slot?, task_parent, op: args[i..].to_vec() })
}

pub fn main(args: &[String]) -> i32 {
    let Some(a) = parse(args) else { return usage() };
    let sha_ok = a.sha256.len() == 64 && a.sha256.bytes().all(|b| b.is_ascii_hexdigit());
    if !pipe::name_ok(&a.pipe) || !sha_ok || wire::sid_problem(&a.slot).is_some() {
        eprintln!("timon-winfence client: --pipe, --broker-sha256 or --slot is not of its form");
        return crate::EXIT_USAGE;
    }
    let request = match a.op.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["probe"] => Frame::new("probe"),
        ["query"] => Frame::new("query"),
        ["reset"] => Frame::new("reset"),
        ["resolve", id] if frame::request_id_ok(id) => Frame::new("resolve").with("request", *id),
        ["kill", id] if frame::request_id_ok(id) => Frame::new("kill").with("request", *id),
        ["launch", file] => match launch_frame(file) {
            Ok(f) => f,
            Err(message) => {
                eprintln!("timon-winfence client: invalid request: {message}");
                return crate::job::EXIT_INVALID_REQUEST;
            }
        },
        _ => return usage(),
    };
    let slot = match Sid::parse(&a.slot) {
        Ok(s) => s,
        Err(_) => return crate::EXIT_USAGE,
    };
    let conn = match Pipe::open(&pipe::full_name(&a.pipe)) {
        Ok(p) => Arc::new(p),
        Err(e) => {
            eprintln!("timon-winfence client: cannot open the broker's pipe {} (Win32 error {e})", a.pipe);
            return if e == crate::ffi::ERROR_ACCESS_DENIED { EXIT_REFUSED } else { EXIT_UNAVAILABLE };
        }
    };
    if let Err(why) = peer::check_server(&conn, &Expected { exe: &a.exe, sha256: &a.sha256, slot: &slot, task_parent: a.task_parent }) {
        eprintln!("timon-winfence client: the broker failed the check: {why}");
        return EXIT_PROTOCOL;
    }
    if request.kind != "launch" {
        if conn.send(&request).is_err() {
            eprintln!("timon-winfence client: the broker closed the pipe");
            return EXIT_UNAVAILABLE;
        }
        return match conn.read_frame() {
            Ok(answer) => print_answer(&answer),
            Err(e) => {
                eprintln!("timon-winfence client: no answer from the broker: {e:?}");
                EXIT_UNAVAILABLE
            }
        };
    }
    attached(conn, &request)
}

fn launch_frame(file: &str) -> Result<Frame, String> {
    let f = std::fs::File::open(file).map_err(|e| format!("cannot open the request: {e}"))?;
    let mut bytes = Vec::new();
    f.take(wire::MAX_REQUEST_BYTES as u64 + 1).read_to_end(&mut bytes).map_err(|e| format!("cannot read the request: {e}"))?;
    let run = wire::decode(&bytes).map_err(|e| format!("{}: {}", e.code, e.detail))?;
    Ok(Frame::new("launch").with("request", run.request_id).data(bytes))
}

fn unknown(id: &str) -> i32 {
    eprintln!("timon-winfence client: the connection broke after the launch was sent: the outcome is unknown (resolve {id})");
    EXIT_OUTCOME_UNKNOWN
}

fn attached(conn: Arc<Pipe>, request: &Frame) -> i32 {
    let id = request.get("request").to_string();
    if conn.send(request).is_err() {
        return unknown(&id);
    }
    let answer = match conn.read_frame() {
        Ok(f) => f,
        Err(ReadError::Bad(e)) => {
            eprintln!("timon-winfence client: the broker broke the protocol: {}: {}", e.code, e.detail);
            return unknown(&id);
        }
        Err(ReadError::Gone(_)) => return unknown(&id),
    };
    match (answer.kind.as_str(), answer.get("fresh")) {
        ("error", _) => return say_error(&answer),
        ("job", "yes") if answer.get("request") == id => {}
        ("job", "no") if answer.get("request") == id => {
            eprintln!("timon-winfence client: request {id} was launched before (state={}, code={}): not started again",
                answer.get("state"), answer.get("code"));
            return EXIT_ALREADY_LAUNCHED;
        }
        _ => {
            eprintln!("timon-winfence client: the broker answered the launch with {:?}", answer.kind);
            return EXIT_PROTOCOL;
        }
    }
    let feeder = conn.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; frame::MAX_CHUNK_BYTES];
        let mut stdin = std::io::stdin();
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => {
                    let _ = feeder.send(&Frame::new("stdin-eof"));
                    break;
                }
                Ok(n) => {
                    if feeder.send(&Frame::new("stdin").data(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let (mut out, mut err) = (std::io::stdout(), std::io::stderr());
    loop {
        match conn.read_frame() {
            Ok(f) if f.kind == "stdout" => {
                let _ = out.write_all(f.data.as_deref().unwrap_or(&[]));
                let _ = out.flush();
            }
            Ok(f) if f.kind == "stderr" => {
                let _ = err.write_all(f.data.as_deref().unwrap_or(&[]));
                let _ = err.flush();
            }
            Ok(f) if f.kind == "exit" => return f.get("code").parse::<u32>().map(|c| c as i32).unwrap_or(EXIT_PROTOCOL),
            Ok(f) if f.kind == "error" => {
                eprintln!("timon-winfence client: broker: {}: {}", f.get("code"), f.get("detail"));
            }
            Ok(f) => {
                eprintln!("timon-winfence client: unexpected {:?} from the broker", f.kind);
                return unknown(&id);
            }
            Err(_) => return unknown(&id),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_never_reads_as_the_childs_exit_code() {
        // Wrong: peer_refused maps to 1 or 0, and Timon reads a refused launch as the CLI's own failure or success.
        for code in frame::ERROR_CODES {
            let exit = exit_for(code);
            assert!([EXIT_UNAVAILABLE, EXIT_PROTOCOL, EXIT_REFUSED, 71, 78, 127].contains(&exit), "{code} -> {exit}");
        }
        assert_eq!(exit_for("peer_refused"), EXIT_REFUSED);
        assert_eq!(exit_for("too_large"), 78);
    }
}
