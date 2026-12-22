---
type: added
---
At end of day, work that exists only in a project folder, including uncommitted and new files, is secured as a checked git bundle without touching the project. Ignored files and anything that looks like credentials are left out and counted; a project that could not be secured is named with the reason. A copy on the same physical disk, including a virtual disk whose file is on it, is reported as not secured. The folder is a setting.
