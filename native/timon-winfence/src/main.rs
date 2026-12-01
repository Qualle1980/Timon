// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// timon-winfence: the Windows mission launcher (P16b slices 2 and 4).
//
//   timon-winfence run --request <file> [--sids a|b|c|r|n]
//                                         runs the request's program in a job;
//                                         mode `job+write-guard` also under a
//                                         write-restricted token (src/token.rs).
//                                         --sids picks the restricting SID set
//                                         for the measurement (default: c; n = Low IL only)
//   timon-winfence acl --apply|--restore|--show ...   the capability SID's ACEs (src/acl.rs)
//   timon-winfence --probe                prints "timon-winfence/1 job-object=yes|no outer-job=yes|no"
//   timon-winfence --version
//   timon-winfence fixture <case> ...     test program (src/fixture.rs)
//   timon-winfence broker --policy <file> the long-running broker (slice 5, src/broker.rs)
//   timon-winfence client ...             the hull Timon starts; checks the broker,
//                                         sends one request, pumps a launch's stdio
//                                         (src/client.rs)
//
// The request is the `timon-winfence/1` wire format (src/wire.rs) Timon
// writes after its own checks (orchestrator/src/host/windows-fence-contract.ts);
// the launcher refuses any request that would not pass them, and in mode
// `job+write-guard` also a capability SID of its own token, a root that is or
// crosses a reparse point, and a read-only root under a writable one that
// holds no deny-write ACE.
//
// Exit codes before the program runs (sysexits values, also in
// orchestrator/src/host/windows-fence-binary.ts): 64 usage, 69 unavailable,
// 71 a Win32 step failed (the suspended child was ended), 75 the job reached
// its memory limit, 78 invalid request, 127 the program could not start.
// Any other code is the program's own.

mod acl;
mod broker;
mod client;
mod ffi;
mod fixture;
mod frame;
mod job;
mod ledger;
mod outside_log;
mod peer;
mod pipe;
mod sweep;
mod token;
mod wire;

use std::io::Read;

const EXIT_USAGE: i32 = 64;

pub fn usage() -> i32 {
    eprintln!(
        "usage: timon-winfence run --request <file> [--sids a|b|c|r|n]\n       \
         timon-winfence acl --apply --sid <SID> --backup <file> [--rw <dir>]... [--ro <dir>]...\n       \
         timon-winfence acl --restore <file> | acl --show <dir>\n       \
         timon-winfence broker --policy <file> [--exit-when-stdin-closes]\n       \
         timon-winfence client --pipe <name> --broker-exe <path> --broker-sha256 <hex> --slot <SID> <request>\n       \
         timon-winfence --probe | --version"
    );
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

/// `run --request <file> [--sids a|b|c|r|n] [--integrity low|medium]`
fn run(rest: &[&str]) -> i32 {
    let mut options = job::GuardOptions::new();
    let mut path = None;
    for pair in rest.chunks(2) {
        match pair {
            ["--request", p] if path.is_none() => path = Some(*p),
            ["--sids", s] => match token::SidSet::parse(s) {
                Some(sids) => options.sids = sids,
                None => return usage(),
            },
            ["--integrity", "low"] => options.low_integrity = true,
            ["--integrity", "medium"] => options.low_integrity = false,
            _ => return usage(),
        }
    }
    let Some(path) = path else { return usage() };
    match read_request(path) {
        Ok(request) => job::run(&request, options),
        Err(message) => {
            eprintln!("timon-winfence: invalid request: {message}");
            job::EXIT_INVALID_REQUEST
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["--probe"] => probe(),
        ["--version"] => {
            println!("timon-winfence {}", env!("CARGO_PKG_VERSION"));
            0
        }
        ["run", rest @ ..] => run(rest),
        ["acl", ..] => acl::main(&args[1..]),
        ["fixture", ..] => fixture::main(&args[1..]),
        ["broker", ..] => broker::main(&args[1..]),
        ["client", ..] => client::main(&args[1..]),
        _ => usage(),
    };
    std::process::exit(code);
}
