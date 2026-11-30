# Historical Notion update proposals — superseded by the 30 November 2026 reconciliation

This file records the update proposals drafted when the SPR-06/07 work was first documented. The “NOT APPLIED” label was accurate at that time, but is no longer the current state: the canonical Notion requirements, Strategy Builder, Security Architecture, FPDI/FFB-131, FFB-132, Risk Register and audit records were reconciled on 30 November 2026.

This historical proposal table is retained as provenance, not as a live action list. The Product Backlog and Sprint Registry remain the sole sources of task/sprint state. No task was marked Done or Verified solely because local CI passed, no sprint was completed, and the proposed new backlog items at the bottom were not automatically created.

| Page / item                 | Proposed change                                                                                                                                                               | Evidence                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| FFB-009 (FFR-007)           | Status → "Implemented — CI verified (Vercel Preview only; no Staging/Production)". Note: 007.4 is reconciled to hand-worked pip-value examples, not a live broker calculator. | `docs/quant/traceability-matrix.md` |
| FFB-010 (FFR-008)           | Same status. Note: financing not modelled; no cost inputs on personal runs yet.                                                                                               | idem                                |
| FFB-011 (FFR-009)           | Same status.                                                                                                                                                                  | idem                                |
| FFB-007 (FFR-006)           | "Partial". Server runs are not retained by design (no provider retention right). Personal runs are retained and verifiable.                                                   | idem                                |
| FFB-008                     | Same status as FFB-009.                                                                                                                                                       | idem                                |
| FFB-012 (FFR-010)           | Same status. Open item: 010.6 session minimum-sample policy.                                                                                                                  | idem                                |
| FFB-013 (FFR-011)           | Same status. Record that the composite robustness score was withdrawn from the UI per AC-011.5.                                                                               | idem                                |
| New backlog item (proposed) | "Review or withdraw the DNA consistency /100 composite" (FFR-020/026 scope).                                                                                                  | `metrics-methodology.md`            |
| New backlog item (proposed) | "Cost inputs on personal runs; swap/funding model" (FFR-008 remainder).                                                                                                       | idem                                |
| New backlog item (proposed) | "Provider retention rights → retained server datasets" (FFR-006 006.2/006.7 remainder).                                                                                       | `provenance-and-data-quality.md`    |
| SPR-06 / SPR-07             | Historical proposal; last completed green CI checkpoint was 44baddd / 45993733215. Subsequent PR #31 branch changes are documentation-only; later queued CI runs had no jobs assigned at the last check. Use the live PR page for the newest SHA/run state. PR #31 remains open/Draft/unmerged; not Done or MVP-ready.                                               | PR                                  |


## Reconciliation — 30 November 2026

The current Notion source pages and the 30 November audit have been updated. This does not mean every proposal in the table was accepted: no new tasks were created for the DNA consistency score, personal-run costs/swap/funding or server data retention; these remain separate backlog/scope decisions. No task/sprint status was promoted because of this documentation work.
