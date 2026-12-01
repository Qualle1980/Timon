---
type: added
---
On Windows, Timon keeps its own record of any process seen outside a worker slot's job and keeps that slot locked, even after its broker is reset, until you run `timon doctor --unlock-slot <slot>`.
