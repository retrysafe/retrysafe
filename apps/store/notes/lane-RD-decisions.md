# Lane RD decisions (16 November)

- The race: it was a real order dependence in the store, not only the test. When a signed run landed first, its source link stayed on the server row after RetrySafe's own upload, and the name depended on arrival order. Fixed by making each field's rule independent of order: a signed run always sets the name and source link; RetrySafe's own run sets the name only when no signed run exists; anonymous uploads never set either once a RetrySafe or signed run exists.
- The page picks its report at read time (newer of RetrySafe's and the signed run), so nothing about the choice depends on arrival order. On a tie in time, the maintainer's signed run is shown, because it is the maintainer's own.
- /results now reads the server name from RetrySafe's own report, so a signed run's spelling cannot change it. No migration was needed (0005 unused).
- The "other run" note appears only on the unpinned page; pinned pages show exactly their report.

## 16 November, second dispatch

- "Newer" now means the run that ran later: each report's own generated_at, never later than its upload time, with the upload time used when a report has no usable run time. A tie goes to the maintainer's signed run. The choice is read at page time from stored data, so it is the same in every upload order. No migration (0005 unused).
- The cap at upload time is my choice: a report cannot win by claiming to have run in the future.
