---
"@mark1russell7/backup": patch
---

A mirror to an SSH host. `sshBytes` is a byte store over the SSH client of the system, with new tries after a cut. `mirrorBytes` copies a store byte for byte with no key, and gives a report of each failure. `compareBytes` compares the SHA-256 of each key on the two sides. The new error code `unreachable` tells that a host does not answer. The operations give OpenTelemetry spans, metrics and log records.
