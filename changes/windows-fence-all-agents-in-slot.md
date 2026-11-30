---
type: added
---
On Windows with the worker fence on, Grok and Codex missions now run inside their worker account like Claude ones, over several turns: the CLI's own folder is kept in the worker slot, the slot's own sign-in is used (never the operator's), and a slot that is not signed in or has no copy of the CLI refuses the mission with the command to run.
