# Plugins runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## undeclared

**Meaning.** A plugin failed with a reason it did not declare.

**Check.** Evidence holds the plugin id and the raw reason.

**Act.** Declare the reason in the plugin or fix the plugin; owner is notified.

## catalogue

**Meaning.** The plugin catalogue was refused at startup.

**Check.** Backend startup log; `plugin_catalogue` fingerprints.

**Act.** Rebuild the image so the plugin set matches the bound workflow versions.
