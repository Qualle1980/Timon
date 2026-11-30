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
// A finished state never changes. `killed` is recorded before the job object
// drains; `drained` becomes true once `job::wait` has seen the job empty (or
// on exited/failed). An undrained killed entry still occupies a slot: eviction
// and `busy`/`running` treat it like running. The ledger holds at most CAPACITY
// entries; when full, the oldest finished-and-drained one goes; when every
// entry still occupies a slot, a new launch is `busy`.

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
    /// True once the job object is empty (exited/failed finish drained; killed
    /// starts undrained until `drained()`).
    pub drained: bool,
}

impl Entry {
    /// Occupies a worker slot: still running, or killed but not yet empty.
    pub fn occupies_slot(self) -> bool {
        self.state == State::Running || (self.state == State::Killed && !self.drained)
    }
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
            match self.entries.iter().position(|(_, e)| !e.occupies_slot()) {
                Some(i) => {
                    self.entries.remove(i);
                }
                None => return Begin::Busy,
            }
        }
        self.entries.push((
            id.to_string(),
            Entry { state: State::Running, code: None, drained: false },
        ));
        Begin::Fresh
    }

    fn finish(&mut self, id: &str, state: State, code: u32, drained: bool) {
        if let Some(e) = self.find(id) {
            if e.state == State::Running {
                *e = Entry { state, code: Some(code), drained };
            }
        }
    }

    pub fn exited(&mut self, id: &str, code: u32) {
        self.finish(id, State::Exited, code, true);
    }
    pub fn killed(&mut self, id: &str, code: u32) {
        self.finish(id, State::Killed, code, false);
    }
    pub fn failed(&mut self, id: &str, code: u32) {
        self.finish(id, State::Failed, code, true);
    }

    /// Marks the job object empty without changing state or code (killed stays killed).
    pub fn drained(&mut self, id: &str) {
        if let Some(e) = self.find(id) {
            e.drained = true;
        }
    }

    /// None: this broker never saw the id (the launch never arrived; starting it is safe).
    pub fn resolve(&self, id: &str) -> Option<Entry> {
        self.entries.iter().find(|(k, _)| k == id).map(|(_, e)| *e)
    }

    pub fn running(&self) -> usize {
        self.entries.iter().filter(|(_, e)| e.occupies_slot()).count()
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
        assert_eq!(
            l.resolve("m-1:a"),
            Some(Entry { state: State::Running, code: None, drained: false })
        );
        assert_eq!(
            l.begin("m-1:a"),
            Begin::Known(Entry { state: State::Running, code: None, drained: false })
        );
        l.exited("m-1:a", 3);
        assert_eq!(
            l.begin("m-1:a"),
            Begin::Known(Entry { state: State::Exited, code: Some(3), drained: true })
        );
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
        assert_eq!(
            l.resolve("k"),
            Some(Entry { state: State::Killed, code: Some(143), drained: false })
        );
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
        assert_eq!(
            l.begin("r0"),
            Begin::Known(Entry { state: State::Running, code: None, drained: false })
        );
        assert_eq!(l.running(), CAPACITY);
    }

    #[test]
    fn killed_is_undrained_until_drained_then_state_and_code_stay() {
        // Wrong: killed is treated as empty before the job object drains, so the slot is reused early.
        let mut l = Ledger::new();
        l.begin("k");
        l.killed("k", 143);
        let e = l.resolve("k").unwrap();
        assert_eq!(e.state, State::Killed);
        assert_eq!(e.code, Some(143));
        assert!(!e.drained);
        l.drained("k");
        let e = l.resolve("k").unwrap();
        assert_eq!(e.state, State::Killed);
        assert_eq!(e.code, Some(143));
        assert!(e.drained);
        // Wrong: exited after killed flips the state, and a stop reads as a normal end.
        l.exited("k", 0);
        assert_eq!(
            l.resolve("k"),
            Some(Entry { state: State::Killed, code: Some(143), drained: true })
        );
    }

    #[test]
    fn undrained_killed_is_not_evicted_and_counts_for_busy() {
        // Wrong: a killed-but-still-draining entry is evicted at CAPACITY, and a relaunch starts a second copy.
        let mut l = Ledger::new();
        for i in 0..CAPACITY {
            assert_eq!(l.begin(&format!("r{i}")), Begin::Fresh);
        }
        l.killed("r0", 143);
        assert!(!l.resolve("r0").unwrap().drained);
        assert_eq!(l.begin("one-more"), Begin::Busy);
        assert_eq!(l.running(), CAPACITY);
        assert_eq!(
            l.resolve("r0"),
            Some(Entry { state: State::Killed, code: Some(143), drained: false })
        );
        l.drained("r0");
        assert_eq!(l.begin("one-more"), Begin::Fresh);
        assert_eq!(l.resolve("r0"), None);
    }
}
