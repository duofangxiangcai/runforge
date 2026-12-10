# Images runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Image config

**Meaning.** A Workspace image is missing or cannot be pulled (`image_probe`).

**Check.** `select * from image_probe where state in ('rejected','failed')`.

**Act.** Push the image to Harbor or correct the reference in the station config; probes re-run on their own.
