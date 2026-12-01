---
type: added
---
The egress proxy has an `allow` mode: with `host.isolation.egress.mode` set to `"allow"`, a mission's connection through the proxy to a host outside `host.isolation.egress.allowHosts`, to a numeric address or to a local target is refused with 403 and shows in the mission's connection record.
