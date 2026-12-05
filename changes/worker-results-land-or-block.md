---
type: fixed
---
A result a worker handed in no longer waits forever when its task branch is open in the task's own worktree: it lands, and a result that keeps failing to land blocks its task with the reason instead of being lost.
