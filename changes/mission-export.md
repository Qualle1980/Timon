---
type: added
---
`timon mission export <id>` (and `GET /api/missions/:id/export`) writes one mission as a redacted JSON Lines file: its tasks, events, spans, token usage, tool calls, incidents and audit entries, with secret values masked.
