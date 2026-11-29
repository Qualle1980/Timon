// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// timon-winfence: the Windows mission launcher (P16b slice 2).
//
//   timon-winfence run --request <file>   runs the request's program in a job
//   timon-winfence --probe                prints "timon-winfence/1 job-object=yes|no outer-job=yes|no"
//   timon-winfence --version
//   timon-winfence fixture <case> ...     test program (src/fixture.rs)
//
// The request is the `timon-winfence/1` wire format (src/wire.rs) Timon
// writes after its own checks (orchestrator/src/host/windows-fence-contract.ts);
// the launcher refuses any request that would not pass them. Only mode `job`
// runs in this slice; `job+write-guard` (the restricted token) is refused.
//
// Exit codes before the program runs (sysexits values, also in
// orchestrator/src/host/windows-fence-binary.ts): 64 usage, 69 unavailable,
// 71 a Win32 step failed (the suspended child was ended), 75 the job reached
// its memory limit, 78 invalid request, 127 the program could not start.
// Any other code is the program's own.
//
// Written from the Win32 documentation; no code is taken from other projects.

mod ffi;
mod fixture;
mod job;
mod wire;

use std::io::Read;

const EXIT_USAGE: i32 = 64;
const EXIT_INVALID_REQUEST: i32 = 78;

fn usage() -> i32 {
    eprintln!("usage: timon-winfence run --request <file>\n       timon-winfence --probe | --version");
    EXIT_USAGE
}

fn probe() -> i32 {
    let outer = if job::in_outer_job() { "yes" } else { "no" };
    let available = job::create_job(64 * 1024 * 1024, 4).is_ok();
    println!("{} job-object={} outer-job={outer}", wire::HEADER, if available { "yes" } else { "no" });
    if available { 0 } else { job::EXIT_UNAVAILABLE }
}

fn read_request(path: &str) -> Result<wire::Run, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("cannot open the request: {e}"))?;
    let mut bytes = Vec::new();
    // One byte past the limit is enough to know it is too large.
    file.take(wire::MAX_REQUEST_BYTES as u64 + 1).read_to_end(&mut bytes).map_err(|e| format!("cannot read the request: {e}"))?;
    wire::decode(&bytes).map_err(|e| format!("{}: {}", e.code, e.detail))
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["--probe"] => probe(),
        ["--version"] => {
            println!("timon-winfence {}", env!("CARGO_PKG_VERSION"));
            0
        }
        ["run", "--request", path] => match read_request(path) {
            Ok(request) => job::run(&request),
            Err(message) => {
                eprintln!("timon-winfence: invalid request: {message}");
                EXIT_INVALID_REQUEST
            }
        },
        ["fixture", ..] => fixture::main(&args[1..]),
        _ => usage(),
    };
    std::process::exit(code);
}
