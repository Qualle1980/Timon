---
type: changed
---
On Windows with the worker fence, a task branch whose review passed is no longer merged by a worker: the General is told it is ready and integrates it into its base with `task_integrate` (or `timon task integrate <id>`), a conflict leaves the base untouched and blocks the merge task with the files named, and projects that land through a pull request are not handled this way yet.
