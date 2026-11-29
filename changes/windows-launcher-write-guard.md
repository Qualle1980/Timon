---
type: added
---
On Windows, the Timon launcher can now start a program under a write guard (not used by missions yet): the program runs at low integrity with a restricted token and can change files only in folders the launcher granted it, while a read-only folder inside such a folder stays read-only. The launcher refuses a guard whose folder is a junction or holds a hard link, and `timon-winfence acl --restore` puts back every permission it changed. Node.js programs that start child processes with pipes do not yet work under the guard.
