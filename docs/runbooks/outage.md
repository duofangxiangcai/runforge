# Outage runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## gitlab-read

**Meaning.** GitLab reads have failed for 10 min (circuit breaker `gitlab-read` open).

**Check.** Open the GitLab URL from the backend host; look at `outage_window` rows with `closed_at is null`; check GitLab status and the bot token (`credential-rejected`).

**Act.** Restore GitLab or its network path. The breaker half-opens every 60 s and closes the window by itself; one recovery notice is sent. No Run is failed meanwhile: Attempts overlapping the window are retried as `infra-retry`, never `agent-failure`.

## gitlab-write

**Meaning.** GitLab writes (MR publish, comments, merge) have failed for 10 min.

**Check.** Same as gitlab-read; then `effect_execution` rows in state `confirming` show what is waiting.

**Act.** Restore GitLab. Pending effects resume after the breaker closes; each is confirmed by re-reading before it is retried, so nothing is applied twice.

## gitlab-git

**Meaning.** git clone/push to GitLab has failed for 10 min.

**Check.** Check the GitLab git endpoint and SSH/HTTP reachability from the Workspace Pods and the backend.

**Act.** Restore connectivity; Unit branch pushes retry on their own (`push_next_at`).

## ticket:erpnext

**Meaning.** The ERPNext ticket system has been unreachable for 10 min.

**Check.** Open the ERPNext URL; check the integration credential in connector settings.

**Act.** Restore ERPNext. Ticket projection catches up on the next round.

## ticket:jira

**Meaning.** Jira has been unreachable for 10 min.

**Check.** Open the Jira URL; check the integration credential.

**Act.** Restore Jira. Projection catches up on the next round.

## ticket:internal

**Meaning.** The in-process ticket source failed repeatedly.

**Check.** Backend logs for `ticket:internal`; database health.

**Act.** Fix the database or the relay module error shown in the logs.

## deploy

**Meaning.** The deploy observation port (Argo CD) is unreachable.

**Check.** Open the Argo CD URL; check its token.

**Act.** Restore Argo CD; deploy facts are observed again on the next sweep round.

## wiki

**Meaning.** The wiki is unreachable.

**Check.** Open the wiki URL; check the wiki credential.

**Act.** Restore the wiki; held wiki writes retry from the outbox.

## cluster

**Meaning.** The backend cannot read the Kubernetes cluster (k3s).

**Check.** `kubectl get nodes` as the backend service account; k3s service status on the host.

**Act.** Restore the cluster API. Dispatch of new Workspaces pauses; running Attempts are adopted again on recovery.

## registry

**Meaning.** The image registry (Harbor) is unreachable or rejecting pulls.

**Check.** Open the Harbor URL; check the robot account secret `harbor-robot`.

**Act.** Restore Harbor or renew the robot secret; image probes re-run on their own.

## notify

**Meaning.** The notification channel is unreachable.

**Check.** Check the channel adapter configuration and its endpoint.

**Act.** Restore the channel; undelivered notification rows are retried by EXT.drain.

## database

**Meaning.** The backend could not reach Postgres for 10 min. This alert is sent by the direct sender, not through the database.

**Check.** Is container `workbench-pg` running on the deployment host; disk space; connections.

**Act.** Restore Postgres. Loops pause during the outage and `/livez` stays green so the backend is not restarted; buffered alerts are flushed on recovery.

## provider

**Meaning.** A model provider route (`provider:<name>`) is unreachable.

**Check.** Provider status page; the route endpoint in `provider_route`.

**Act.** Restore the provider or disable the route; lanes queue and do not fail Runs.
