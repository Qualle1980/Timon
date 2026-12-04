---
type: fixed
---
On Windows with the worker fence, a worker's code task no longer lands its result straight in the base branch: it goes to its task branch and through the review its pipeline asks for, parallel tasks no longer send each other back to Pending, and a repair round continues from the reviewed result instead of starting over from the base.
