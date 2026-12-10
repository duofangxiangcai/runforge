# Disk runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## High disk use

**Meaning.** The SSD or the artifact filesystem is at 85 % or more.

**Check.** `sto_disk_pressure` view; `du` of `/srv/workbench/artifacts`; `wb_reclaim_backlog`.

**Act.** A reclaim tick runs at once. If it frees little, find large referenced Artifacts (`artifact_ref`) and the Runs that hold them; end or erase those. At 80 % new dispatch is deferred (`disk-pressure`).

## reclaim

**Meaning.** The reclaim loop `sto.reclaim` failed three ticks in a row.

**Check.** Latest `retention_run.errors`; backend log lines `STO`.

**Act.** Fix the error shown (permissions on the artifact root, a table that is locked or missing). A foreign-key wait is not an error.

## lost

**Meaning.** The hourly scan found artifact rows marked `stored` whose file is gone (typical after a database restore: artifacts are not in the backup, only their manifest). They are now state `lost`; a Run whose required source needs one is held with that artifact id.

**Check.** Alert evidence has the count and sample ids. Compare with the newest `workbench-*.dump.manifest.jsonl` in `/var/lib/postgresql/backups` and the artifact filesystem `/srv/workbench/artifacts` (mounted?).

**Act.** If the filesystem was not mounted, mount it and set the rows back (`update artifact set state = 'stored' where state = 'lost'`, the next scan re-checks). Otherwise re-run the affected Visits so the artifacts are produced again.
