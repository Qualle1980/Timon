---
type: added
---
On Windows with the worker fence, a mission that has to run in a worker slot holding another mission's folders is no longer placed there silently: by default the daemon log says so, and with `host.isolation.windows.shareSlots` set to `"wait"` the mission waits for a slot without them.
