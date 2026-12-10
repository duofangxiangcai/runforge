# Objectives runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## crash-ready

**Meaning.** After a restart the backend needed more than 120 s to become ready.

**Check.** `wb_backend_ready_seconds`; startup log.

**Act.** Find the slow startup step (takeover scan, workflow load). Check database latency.

## Q-001

**Meaning.** First Workspace p90 over 60 s (7-day window).

**Check.** `wb_first_workspace_seconds`; image pull times; capacity shed level.

**Act.** Pre-pull images; free capacity.

## Q-004

**Meaning.** API latency p95 over 2 s while review lanes are in flight.

**Check.** `wb_http_request_seconds{route}`.

**Act.** Reduce lane concurrency (`provider_route.concurrency`) or find the slow route.

## Q-017

**Meaning.** Awaiting-hold release lag too high.

**Check.** `wb_awaiting_release_lag_seconds`; webhook delivery health.

**Act.** Fix the webhook path; timers are the fallback.

## Q-019

**Meaning.** An agent failure was counted inside an outage window (must be zero).

**Check.** `counter_event` rows overlapping `outage_window`.

**Act.** This is a bug in classification: file it with the Run id; reset the counter by an operator action.

## alert-delivery

**Meaning.** Under 99 % of alerts were delivered within 60 s.

**Check.** `alert_notification` states and delivery times.

**Act.** Fix the notification channel (see notifications).
