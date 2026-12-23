---
"@mark1russell7/backup": patch
---

`replicate` and `snapshotFolder` have the option `admit`: a gate of the target store. When the gate throws, the store gets no byte.
