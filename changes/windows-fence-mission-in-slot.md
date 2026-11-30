---
type: fixed
---
On Windows with the worker fence on, a Claude mission now starts inside its worker account with its system prompt and Timon's tools, and a mission that cannot run there (a CLI on a data drive, Grok for now) is refused with the reason and the next step instead of failing at launch.
