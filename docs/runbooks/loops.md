# Loops runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Loop stalled

**Meaning.** A background loop has not ticked for three intervals.

**Check.** The alert subject is `loop:<name>`; `loop_tick`; backend log for that loop.

**Act.** If the process is healthy, the loop is hung on an external call: restart the backend. `/livez` fails only for liveness loops and Kubernetes restarts the pod.
