---
type: fixed
---
A spawn with an idempotency key now keeps that key across a daemon restart: a retry returns the same mission instead of starting a second one, and an interrupted attempt is marked ambiguous until a person resolves it.
