---
type: changed
---
A Telegram channel without `allowed_chat_ids`, or with an empty list, now refuses every inbound message until you list both the chat and the sender; previously an empty list let anyone through.
