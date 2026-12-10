# Panels runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## starved

**Meaning.** A review panel has waited too long for lane capacity.

**Check.** `wb_lane_inflight`, lane queue depth.

**Act.** Raise lane concurrency or reduce panel size.

## refusals

**Meaning.** Three or more reviewer lane refusals in 10 min.

**Check.** `v_attempt_refusals` and the refusal reasons.

**Act.** Check provider status and model access; same-model refusals mean a routing mistake.
