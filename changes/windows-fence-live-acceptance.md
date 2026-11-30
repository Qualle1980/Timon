---
type: fixed
---
`timon doctor --accept-winfence` now runs real checks through each slot's broker (probe, `whoami` witness, canaries for the operator's home, a canary file and every data drive, out-of-job), and the hull accepts only a broker the Task Scheduler started.
