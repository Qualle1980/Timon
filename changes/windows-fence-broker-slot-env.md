---
type: changed
---
The Windows worker broker now gives a fenced child the worker account's own profile environment (USERPROFILE, APPDATA, TEMP) with the mission's variables on top, instead of only the variables the request names; Timon's own secrets are never handed on.
