---
type: fixed
---
On Windows with the worker fence, a worker and a chat give their worker slot back a few seconds after their work is done (turn over, no job of their own still running, no question waiting) instead of after one or ten minutes, so a review or the next worker starts at once. A chat keeps its conversation: the next message resumes it, a few seconds slower; a chat whose backend cannot resume keeps the usual idle time.
