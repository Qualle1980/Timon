---
type: added
---
On Windows with the worker fence, setting `host.isolation.windows.claudeHome` to `"mission"` gives each Claude mission its own configuration folder inside its worker slot, so it no longer shares its conversations with the slot's other Claude missions; the default, `"profile"`, keeps today's behaviour.
