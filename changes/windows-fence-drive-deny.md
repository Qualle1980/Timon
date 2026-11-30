---
type: fixed
---
Windows fence worker accounts can no longer read or write the operator's data drives: provisioning puts them in `timon-fence-deny`, denies that group on every fixed drive except the system drive, and restarts the slot brokers so they carry the group.
