---
type: fixed
---
`provision-winfence.ps1 -Apply` now produces a working Windows fence: it sets the slot folder permissions, installs the launcher with its real hash, writes the broker policies, grants the worker group the batch logon right and starts the slot brokers; the broker no longer trips its own out-of-job check through its console window.
