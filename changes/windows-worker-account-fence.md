---
type: added
---
On Windows, the new setting `host.isolation.windows.enabled` (off by default) prepares running missions as a separate worker account instead of your own; it only fences a mission once the worker accounts are set up and accepted, and until then missions start exactly as before.
