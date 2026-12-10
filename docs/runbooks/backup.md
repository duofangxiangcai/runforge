# Backup runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Backup

**Meaning.** No successful nightly dump in the last 26 h (`backup-failed`: the last run failed; `backup-missing`: none recorded).

**Check.** `systemctl status workbench-pg-dump.service` and `journalctl -u workbench-pg-dump` on the deployment host; `ls -l /var/lib/postgresql/backups`; free space on `/`; latest `backup_run` rows.

**Act.** Fix the cause, then `sudo systemctl start workbench-pg-dump.service`. The backend records the new dump within the hour.

## drill

**Meaning.** The restore drill failed, or the last successful drill is older than 35 days.

**Check.** Latest file in `/var/lib/postgresql/backups/drill/`; its `error` field.

**Act.** Run `infra/workbench-restore-drill.sh` on the deployment host and read its output. A failed drill means the newest dump may not be restorable: take a fresh dump first.
