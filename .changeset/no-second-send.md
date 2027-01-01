---
"@mark1russell7/backup": patch
---

A put of `sshBytes` does not send a finished blob two times. A cut of the connection can take only the answer of the host. Before, the next try then sent all the bytes again. Now it asks first if the host has the bytes under the key. When the host still works on them, it waits for that work, at most 30 seconds.
