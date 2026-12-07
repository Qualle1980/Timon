---
type: fixed
---
The Brain view's graph is now built in the background shortly after the daemon starts, so opening it the first time no longer holds up the daemon and breaks other requests in flight.
