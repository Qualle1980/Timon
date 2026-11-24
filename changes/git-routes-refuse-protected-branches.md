---
type: changed
---
Pushing or deleting `main`, `master`, or the target remote's default branch through the Git HTTP routes is refused. Only a plain branch name or `refs/heads/<name>` is accepted as a push target; other forms (refspecs, `+`, `refs/remotes/…`) are refused without being reinterpreted. The default branch is taken from the remote the push uses (or every remote for delete). A feature branch still works.
