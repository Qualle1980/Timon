---
type: added
---
On Windows, every mission now runs in its own job when the Timon launcher is installed: stopping a mission ends all the processes it started, and a mission whose processes use more than `host.isolation.windows.jobMemoryMb` (4096 MiB by default) is ended with that reason in its history instead of exhausting the computer's memory; this is not a file fence, and missions still show as unprotected.
