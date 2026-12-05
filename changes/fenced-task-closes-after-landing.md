---
type: fixed
---
A task run in a worker slot is marked done only once its result has landed on its branch, and the worker no longer reads a malformed result when it hands the work in.
