---
"@mark1russell7/backup": patch
---

A put of `sshBytes` does not send a finished blob two times. A cut of the connection can take only the answer of the host. Before, the next try then sent all the bytes again. Now it asks the host for the SHA-256 of the key first.
