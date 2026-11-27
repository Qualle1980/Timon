---
type: changed
---
Work nobody started by hand (routines, webhooks, agents waking up, retries) now runs only inside the mission fence or waits, with the reason and the next step in Settings › System › Security and in `timon doctor`; it never falls back to your account. On Windows, until its fence is ready, it starts as before and says UNGESCHUETZT in its conversation (`TIMON_WINDOWS_UNATTENDED=block` holds it back instead). Trigger scripts run fenced, unless you mark one as an operator script: it then runs on your account once per approval, with your password. On Windows, the first account also needs the setup token, which the desktop app fills in.
