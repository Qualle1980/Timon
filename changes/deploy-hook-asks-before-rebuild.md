---
type: changed
---
A finished merge no longer rebuilds Docker services on its own: the post-merge deploy hook is off by default, and when you switch it on Timon asks you before rebuilding — an agent cannot turn it on or approve the rebuild, and neither can the daemon token. The approved rebuild builds only the fixed services (app, telegram-poll, reply-worker, docs, tts) from committed files of their context directories in that merge, never from the live checkout folder, and only while the checkout is still exactly that merge.
