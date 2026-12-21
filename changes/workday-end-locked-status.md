---
type: fixed
---
The end-of-day run no longer stops after its first step, without a backup, when its status file is being read at the very moment it is written; steps that never ran are now reported as failed.
