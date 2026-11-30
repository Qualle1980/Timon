---
type: added
---
Two opt-in settings, both off by default: "Spread retry waits" staggers when stopped tasks come back so they do not all retry on the same second, and on Windows "Check the secret key file ACL" refuses a vault key file another account can read; `timon doctor` now shows a secret key file line.
