---
type: changed
---
Starting a project's built-in browser from an agent or plugin needs your approval (or is refused); your own signed-in start is enough. The browser containers no longer run with seccomp unconfined: capabilities are dropped, privileges cannot be gained, and a Docker daemon without seccomp support refuses to start them.
