// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// Who made a slot `out_of_job` (P16d-11). The sweep (src/sweep.rs) only says
// that a process of the slot account ran outside the broker's jobs; the
// operator then has to guess which one. Here the broker writes one line per
// such process into `<state-dir>\out-of-job.log`, at the moment it sees it:
//
//   at=<UTC> pid=<n> created=<UTC|unknown> parent=<n|unknown> session=<n> image=<path>
//
// The pid alone names nothing a minute later (ids are reused): the creation
// time goes with it. Neither the command line nor the environment is read or
// written: both can hold a credential. A process the broker cannot open keeps
// the name the process list gave and `unknown` for the rest; it is still
// reported.
//
// The file stays small: past `MAX_LOG_BYTES` it becomes `out-of-job.log.1`
// (the one before it goes) and a new one begins. The broker also hands the
// last line to its operator in the `status` answer (`outside`), since the
// state folder is the slot account's and the operator does not read it.
//
// The slot account writes its own state folder, so this file is evidence for
// a diagnosis, never a proof against a slot that wants to hide.
use crate::ffi::*;
use crate::{peer, sweep};
use std::io::Write;

pub const LOG_NAME: &str = "out-of-job.log";
pub const MAX_LOG_BYTES: u64 = 64 * 1024;
/// Lines written by one sweep: a slot with hundreds of stray processes must not fill the file at once.
pub const MAX_RECORDS_PER_SWEEP: usize = 32;
/// A line also travels in a `status` frame, whose values end at 512 bytes.
const MAX_LINE_BYTES: usize = 500;
const FILETIME_UNIX_EPOCH_SECS: u64 = 11_644_473_600;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    pub pid: u32,
    /// Seconds since 1970 (UTC); None when the process could not be opened.
    pub created: Option<u64>,
    pub parent: Option<u32>,
    pub session: u32,
    /// The full image path, or the bare name of the process list when the path cannot be read.
    pub image: String,
}

fn created_of(process: HANDLE) -> Option<u64> {
    let zero = || FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut creation, mut exit, mut kernel, mut user) = (zero(), zero(), zero(), zero());
    if unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) } == FALSE {
        return None;
    }
    let ticks = ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64;
    (ticks / 10_000_000).checked_sub(FILETIME_UNIX_EPOCH_SECS)
}

/// What can be told about one process the sweep found, without its command line or environment.
pub fn describe(found: &sweep::Found) -> Record {
    let (created, image) = match peer::open_limited(found.pid) {
        Ok(process) => (created_of(process.0), peer::image_of(process.0).ok()),
        Err(_) => (None, None),
    };
    Record {
        pid: found.pid,
        created,
        parent: peer::parent_of(found.pid).ok(),
        session: found.session,
        image: image.filter(|path| !path.is_empty()).unwrap_or_else(|| found.name.clone()),
    }
}

/// `YYYY-MM-DDTHH:MM:SSZ` for seconds since 1970 (days to a civil date, after H. Hinnant).
pub fn utc(unix: u64) -> String {
    let (days, rest) = ((unix / 86_400) as i64, unix % 86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rest / 3_600, rest % 3_600 / 60, rest % 60)
}

pub fn now_unix() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// One line without control characters, never longer than a `status` value may be.
pub fn fit(text: &str) -> String {
    let clean: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let mut cut = clean.len().min(MAX_LINE_BYTES);
    while !clean.is_char_boundary(cut) {
        cut -= 1;
    }
    clean[..cut].trim_end().to_string()
}

/// The log line of one process. The image comes last: a path may hold spaces.
pub fn line(now: u64, r: &Record) -> String {
    let or_unknown = |v: Option<String>| v.unwrap_or_else(|| "unknown".into());
    fit(&format!(
        "at={} pid={} created={} parent={} session={} image={}",
        utc(now),
        r.pid,
        or_unknown(r.created.map(utc)),
        or_unknown(r.parent.map(|p| p.to_string())),
        r.session,
        r.image
    ))
}

/// The line of a sweep that could not look at all.
pub fn failure_line(now: u64, error: &str) -> String {
    fit(&format!("at={} sweep-failed error={error}", utc(now)))
}

/// Appends the lines; a file that would pass the limit is set aside first.
pub fn append(state_dir: &str, lines: &[String]) -> std::io::Result<()> {
    if lines.is_empty() {
        return Ok(());
    }
    let path = format!("{state_dir}\\{LOG_NAME}");
    let adds: u64 = lines.iter().map(|l| l.len() as u64 + 2).sum();
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if size > 0 && size + adds > MAX_LOG_BYTES {
        let older = format!("{path}.1");
        let _ = std::fs::remove_file(&older);
        std::fs::rename(&path, &older)?;
    }
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
    for l in lines {
        file.write_all(l.as_bytes())?;
        file.write_all(b"\r\n")?;
    }
    file.sync_all()
}

/// The last line of the log, as a broker started after the fact reads it.
pub fn last(state_dir: &str) -> Option<String> {
    let path = format!("{state_dir}\\{LOG_NAME}");
    // Never more than the limit and one sweep's lines: a file grown past that is not ours.
    if std::fs::metadata(&path).ok()?.len() > 2 * MAX_LOG_BYTES {
        return None;
    }
    let text = String::from_utf8_lossy(&std::fs::read(&path).ok()?).to_string();
    text.lines().rev().map(str::trim).find(|l| l.starts_with("at=")).map(fit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("timon-ooj-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.to_string_lossy().to_string()
    }

    #[test]
    fn a_time_reads_as_the_utc_date_it_is() {
        // Wrong: a leap day or the turn of a year shifts every date after it.
        assert_eq!(utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(utc(1_796_083_199), "2026-11-30T23:59:59Z");
        assert_eq!(utc(1_798_761_600), "2027-01-01T00:00:00Z");
    }

    #[test]
    fn a_line_names_the_process_and_nothing_a_command_line_would_hold() {
        // Wrong: the line carries the command line (a token on it lands in a log), or a
        // path with a line break forges a second record.
        let r = Record { pid: 4242, created: Some(1_796_083_199), parent: Some(7), session: 0, image: "C:\\Program Files\\x y\\tool.exe\r\nat=forged".into() };
        let l = line(1_798_761_600, &r);
        assert_eq!(l, "at=2027-01-01T00:00:00Z pid=4242 created=2026-11-30T23:59:59Z parent=7 session=0 image=C:\\Program Files\\x y\\tool.exe  at=forged");
        assert!(!l.contains('\n') && !l.contains('\r'));
        let blind = line(0, &Record { pid: 1, created: None, parent: None, session: 3, image: "conhost.exe".into() });
        assert_eq!(blind, "at=1970-01-01T00:00:00Z pid=1 created=unknown parent=unknown session=3 image=conhost.exe");
        // Wrong: a long path makes a line the status frame refuses, and the broker stops answering its probe.
        let long = line(0, &Record { pid: 1, created: None, parent: None, session: 0, image: "\u{00e4}".repeat(4000) });
        assert!(long.len() <= 500, "{}", long.len());
    }

    #[test]
    fn this_process_is_described_with_its_image_creation_time_and_parent() {
        // Wrong: the record of a process the broker can open still says `unknown`.
        let me = std::process::id();
        let r = describe(&sweep::Found { pid: me, session: 0, name: "fallback.exe".into() });
        assert_eq!(r.pid, me);
        assert!(r.image.to_ascii_lowercase().ends_with(".exe") && r.image.contains('\\'), "{}", r.image);
        let created = r.created.expect("the creation time of this process");
        assert!(created <= now_unix() && now_unix() - created < 3_600, "{created}");
        assert!(r.parent.is_some());
        // A process that is gone keeps the list's name.
        let gone = describe(&sweep::Found { pid: 0xFFFF_FFF0, session: 2, name: "gone.exe".into() });
        assert_eq!((gone.created, gone.image.as_str(), gone.session), (None, "gone.exe", 2));
    }

    #[test]
    fn the_log_is_set_aside_before_it_passes_its_limit() {
        // Wrong: a slot that trips the sweep again and again fills the disk of the state folder.
        let dir = temp("rotate");
        let one = format!("at={} pid=1 created=unknown parent=unknown session=0 image={}", utc(0), "x".repeat(400));
        for _ in 0..400 {
            append(&dir, std::slice::from_ref(&one)).unwrap();
        }
        let size = std::fs::metadata(format!("{dir}\\{LOG_NAME}")).unwrap().len();
        let older = std::fs::metadata(format!("{dir}\\{LOG_NAME}.1")).unwrap().len();
        assert!(size <= MAX_LOG_BYTES && older <= MAX_LOG_BYTES, "{size} {older}");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "one file and the one before it, never more");
        assert_eq!(last(&dir).as_deref(), Some(one.as_str()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_last_line_is_read_back_and_a_scribbled_file_gives_nothing_dangerous() {
        // Wrong: a line the slot wrote into the file reaches the status frame with a control
        // character or at any length.
        let dir = temp("last");
        assert_eq!(last(&dir), None);
        std::fs::write(format!("{dir}\\{LOG_NAME}"), format!("garbage\r\nat=1 pid=2 image=a\tb{}\r\n\r\n", "z".repeat(900))).unwrap();
        let l = last(&dir).unwrap();
        assert!(l.starts_with("at=1 pid=2 image=a b") && l.len() <= 500 && !l.chars().any(char::is_control), "{l}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
