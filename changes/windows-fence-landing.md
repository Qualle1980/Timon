---
type: added
---
With the Windows worker fence on, a code or merge task hands its result in as a bundle with `timon task done --merged-sha`, and Timon lands it on the base branch with compare-and-swap, closes it as "taken over <sha>", and keeps it in progress with the reason while a dirty checkout or a moved base stops the landing.
