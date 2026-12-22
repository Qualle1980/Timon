---
type: added
---
At end of day, work that exists only in a project folder, including uncommitted and new files, is secured as a checked git bundle without touching the project. Ignored files and anything that looks like credentials are left out and named; a copy on the same drive is reported as not secured. The folder is a setting.
