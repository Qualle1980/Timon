---
type: changed
---
The web interface now listens on this machine alone (`127.0.0.1`) when `HOSTNAME_BIND` is unset; containers that need every interface set that variable explicitly, and an empty or invalid value refuses to start.
