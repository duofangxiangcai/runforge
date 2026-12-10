# Capacity runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Capacity unreadable

**Meaning.** The backend could not read cluster capacity once (CP5).

**Check.** Cluster outage alert; metrics-server status.

**Act.** Restore the read; dispatch uses the last known pool meanwhile.

## ceiling

**Meaning.** A requested Workspace size is larger than any node can give (CP7).

**Check.** The alert evidence names the size and the node allocatable.

**Act.** Lower the size in the station config or add a larger node.

## cleanup

**Meaning.** A Workspace cleanup job failed three rounds (`cleanup_job_state`).

**Check.** `cleanup_job_state.last_error`; Pod / PVC state in `workbench`.

**Act.** Fix the error shown; delete stuck volumes by hand if needed. Recovers on the next good round.

## shed

**Meaning.** Capacity shedding reached level 4: new dispatch has stopped completely.

**Check.** `shed_level` row and its `signals`.

**Act.** Free capacity (stop other tenants, kill idle Workspaces) or add nodes. Level falls with a hysteresis.
