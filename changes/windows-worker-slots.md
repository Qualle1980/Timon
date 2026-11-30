---
type: added
---
With the Windows worker fence turned on, missions run in two worker slots: a third start waits with a visible reason until a slot's job has really ended, a slot whose job does not end or whose broker stops answering is set aside instead of reused, and the new optional setting `host.isolation.windows.totalJobMemoryMb` caps the memory all worker jobs may commit together. With the fence off (the default) nothing changes.
