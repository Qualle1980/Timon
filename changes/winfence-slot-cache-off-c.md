---
type: changed
---
Windows worker slots keep npm, Playwright and pip caches under the slot folder on the worker drive, and a finished mission's slot folder is removed once its conversation is past the provider-session retention (30 days by default), so it stays resumable until then.
