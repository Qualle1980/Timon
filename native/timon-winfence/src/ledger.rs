// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) Timon
//
// What the broker remembers per `requestId` (P16b slice 5): the reason
// `launch` is idempotent. A request id the broker has seen is never started
// again, whatever happened to the answer: a client whose answer was lost asks
// `resolve` and gets the same job. Pure, so the same state machine runs in
// orchestrator/src/host/windows-fence-contract.ts (WinfenceBrokerLedger) and
// both sides are tested with the same steps.
//
//   (none) --begin--> running --exited--> exited
//                             --killed--> killed   (kill, or the client died)
//                             --failed--> failed   (the start itself failed)
//
// A finished state never changes. The ledger holds at most CAPACITY entries;
// when full, the oldest finished one goes; when every entry still runs, a new
// launch is `busy`.

pub const CAPACITY: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Running,
    Exited,
    Killed,
    Failed,
}

impl State {
    pub fn name(self) -> &'static str {
        match self {
            State::Running => "running",
            State::Exited => "exited",
            State::Killed => "killed",
            State::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry {
    pub state: State,
    pub code: Option<u32>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Begin {
    /// Not seen before: the caller starts it now.
    Fresh,
    /// Seen before: never started again.
    Known(Entry),
    /// Every entry still runs.
    Busy,
}

#[derive(Default)]
pub struct Ledger {
    /// Oldest first.
    entries: Vec<(String, Entry)>,
}

impl Ledger {
    pub fn new() -> Ledger {
        Ledger { entries: Vec::new() }
    }

    fn find(&mut self, id: &str) -> Option<&mut Entry> {
        self.entries.iter_mut().find(|(k, _)| k == id).map(|(_, e)| e)
    }

    pub fn begin(&mut self, id: &str) -> Begin {
        if let Some(e) = self.find(id) {
            return Begin::Known(*e);
        }
        if self.entries.len() >= CAPACITY {
            match self.entries.iter().position(|(_, e)| e.state != State::Running) {
                Some(i) => {
                    self.entries.remove(i);
                }
                None => return Begin::Busy,
            }
        }
        self.entries.push((id.to_string(), Entry { state: State::Running, code: None }));
        Begin::Fresh
    }

    fn finish(&mut self, id: &str, state: State, code: u32) {
        if let Some(e) = self.find(id) {
            if e.state == State::Running {
                *e = Entry { state, code: Some(code) };
            }
        }
    }

    pub fn exited(&mut self, id: &str, code: u32) {
        self.finish(id, State::Exited, code);
    }
    pub fn killed(&mut self, id: &str, code: u32) {
        self.finish(id, State::Killed, code);
    }
    pub fn failed(&mut self, id: &str, code: u32) {
        self.finish(id, State::Failed, code);
    }

    /// None: this broker never saw the id (the launch never arrived; starting it is safe).
    pub fn resolve(&self, id: &str) -> Option<Entry> {
        self.entries.iter().find(|(k, _)| k == id).map(|(_, e)| *e)
    }

    pub fn running(&self) -> usize {
        self.entries.iter().filter(|(_, e)| e.state == State::Running).count()
    }
    pub fn known(&self) -> usize {
        self.entries.len()
    }
    pub fn iter(&self) -> impl Iterator<Item = &(String, Entry)> {
        self.entries.iter()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lost_answer_resolves_to_the_same_job_and_a_second_launch_starts_nothing() {
        // Wrong: the client retries `launch` after a lost answer and the mission runs twice.
        let mut l = Ledger::new();
        assert_eq!(l.begin("m-1:a"), Begin::Fresh);
        // ... the answer is lost here; the client asks:
        assert_eq!(l.resolve("m-1:a"), Some(Entry { state: State::Running, code: None }));
        assert_eq!(l.begin("m-1:a"), Begin::Known(Entry { state: State::Running, code: None }));
        l.exited("m-1:a", 3);
        assert_eq!(l.begin("m-1:a"), Begin::Known(Entry { state: State::Exited, code: Some(3) }));
        assert_eq!(l.known(), 1);
        // Wrong: an id the broker never saw reads as a job, and Timon waits for it forever.
        assert_eq!(l.resolve("m-1:b"), None);
    }

    #[test]
    fn a_finished_state_never_changes() {
        // Wrong: the exit a kill causes overwrites `killed`, and a killed mission reads as a normal end.
        let mut l = Ledger::new();
        l.begin("k");
        l.killed("k", 143);
        l.exited("k", 0);
        assert_eq!(l.resolve("k"), Some(Entry { state: State::Killed, code: Some(143) }));
        l.begin("f");
        l.failed("f", 127);
        l.exited("f", 0);
        assert_eq!(l.resolve("f").unwrap().state, State::Failed);
    }

    #[test]
    fn when_full_the_oldest_finished_entry_goes_and_running_ones_never() {
        // Wrong: eviction drops a running job, and a repeated launch of it starts a second copy.
        let mut l = Ledger::new();
        for i in 0..CAPACITY {
            assert_eq!(l.begin(&format!("r{i}")), Begin::Fresh);
        }
        assert_eq!(l.begin("one-more"), Begin::Busy);
        l.exited("r7", 0);
        assert_eq!(l.begin("one-more"), Begin::Fresh);
        assert_eq!(l.resolve("r7"), None);
        assert_eq!(l.begin("r0"), Begin::Known(Entry { state: State::Running, code: None }));
        assert_eq!(l.running(), CAPACITY);
    }
}
