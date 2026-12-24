# Operations: which page to follow

**There is one release procedure: [`production-release.md`](production-release.md).** If another page disagrees with it, stop and correct the other page.

Nothing on these pages is approved, applied, deployed or switched on unless it says so with a date and evidence.

| Page                                                                                                                 | State                         | Use it for                                                                                  |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------- |
| [`production-release.md`](production-release.md)                                                                     | **Canonical**                 | Releasing: order, eight gates, evidence, stop conditions, rollback                          |
| [`recovery-certification.md`](recovery-certification.md)                                                             | **Canonical**                 | Restoring a backup, and the report that says whether it is good                             |
| [`approval-register.md`](approval-register.md)                                                                       | **Canonical**                 | Every approval and decision that is still open                                              |
| [`deletion-decision-register.md`](deletion-decision-register.md)                                                     | Supporting                    | What each deletion decision (DD-1 to DD-20) means                                           |
| [`deletion-activation-checklist.md`](deletion-activation-checklist.md)                                               | Supporting                    | The lines behind gates 6 and 7                                                              |
| [`account-data-runbook.md`](account-data-runbook.md)                                                                 | Supporting                    | Deleting by hand, record stores, checkpoints, witness, replay                               |
| [`backup-restore-runbook.md`](backup-restore-runbook.md)                                                             | Supporting                    | Who holds backups, the log, an incident                                                     |
| [`connection-disconnect-runbook.md`](connection-disconnect-runbook.md)                                               | Supporting                    | What a MetaTrader 5 disconnect does, and problems with it                                   |
| [`monitoring-runbook.md`](monitoring-runbook.md)                                                                     | Supporting                    | Health signals                                                                              |
| [`release-readiness.md`](release-readiness.md), [`spr-09-owner-decisions.md`](spr-09-owner-decisions.md)             | Supporting                    | Acceptance by task; decisions D1 to D24                                                     |
| [`f3-broker-function-metaapi.md`](f3-broker-function-metaapi.md)                                                     | Record                        | MetaApi removal, and the clean-up that is still open                                        |
| [`release-runbook.md`](release-runbook.md)                                                                           | **Superseded** as a procedure | History: pull requests #39 to #45, `backup_20261213`, earlier rehearsals                    |
| [`journal-attribution-runbook.md`](journal-attribution-runbook.md), [`vie-alerts-runbook.md`](vie-alerts-runbook.md) | **Not in this release**       | Migrations 0027 and 0026. Each needs its own release, and its backup section is out of date |
| [`staging-edge-functions-and-auth.md`](staging-edge-functions-and-auth.md)                                           | **Not in use**                | There is no staging project. Never use its commands on production                           |
