---
type: changed
---
Starting a project's built-in browser from an agent or plugin needs your approval (or is refused); your own signed-in start is enough. The browser containers no longer run with seccomp unconfined: capabilities are dropped, privileges cannot be gained, and a Docker daemon without seccomp support refuses to start them. A browser still running from before is started again with these settings, after the same approval. Only a signed-in person can approve the start card.
