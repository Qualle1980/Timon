---
type: fixed
---
A Grok task running inside the Windows worker fence can now use its tools (Kanban, shell, file edits) instead of failing in read-only plan mode; outside the fence, such a task is blocked at once with the reason instead of being retried without effect.
