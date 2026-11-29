---
type: added
---
On Windows, the Timon launcher can now run as a broker and as the small client Timon starts in its place (not used by missions yet). The broker serves only its operator over a local named pipe that it must create first, and the client checks the broker before it sends anything: the program file, its SHA-256 and the account it runs as. A launch runs the program in a job, passes its input and output through the client, ends with its exit code, and is never started twice for one request id; when the client goes away, the broker ends the job. A process of the broker's account found outside its jobs blocks further launches until the operator resets it.
