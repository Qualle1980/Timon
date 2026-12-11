---
type: fixed
---
Starting a mission for an agent whose working directory the Windows worker fence surely closes (a fixed data drive, the Timon home) is now refused at once, naming the folder, instead of failing at the worker's first file access. When the daemon cannot be sure (unreadable fence manifest, unknown drive label, a granted folder), the mission starts and the answer carries a warning.
