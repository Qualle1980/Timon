---
type: fixed
---
On Windows, a mission in a worker slot starts Timon's MCP servers again: the slots work on a drive of their own (`W:`), the servers start from a folder the worker accounts can only read, and the slot's Claude no longer loads the claude.ai connectors of the signed-in account. `timon doctor` names the process that put a slot out of its job.
