---
type: added
---
On Windows with the worker fence, setting `host.isolation.windows.generalSlot` to `"wg"` runs the General in its own slot and Windows account (`timon-general`, provisioned by `provision-winfence.ps1`), so its conversations no longer sit in a worker slot's profile and no worker mission ever runs as the General; without the setting the General shares the worker slots as before.
