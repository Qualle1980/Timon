---
type: changed
---
With `host.isolation.windows.generalSlot` set, your conversations with the main agent now run in the General's own slot and Windows account, not in a worker slot; the tasks, sub-agents, routines and workflow steps it hands out still run in the worker slots. A conversation that began in a worker slot continues in the General's slot with a fresh session of its CLI, its history in Timon stays readable.
