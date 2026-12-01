---
type: fixed
---
On Windows with the worker fence, a worker slot whose broker locked itself (a process ran outside its job) takes out that slot only: missions keep running in the other slots, a lock of the second or third slot is noticed, and a mission bound to the locked slot is told so with the exact reset command for that slot's broker.
