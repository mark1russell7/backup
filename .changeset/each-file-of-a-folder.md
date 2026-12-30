---
"@mark1russell7/backup": minor
---

A snapshot takes each file of a folder, as its documentation tells. Before, `snapshotFolder` left out each folder with the name `.git` or `node_modules`, with no word. To leave them out, give `ignore` the globs `**/.git/**` and `**/node_modules/**`.

The manifest has the new optional list `leftOut`. It names each link, each special file and each empty folder that the snapshot does not hold. A manifest with no such path has the same bytes as before.

`snapshotFolder` gives the span `backup snapshot`, with the count of the files and of the left-out paths.
