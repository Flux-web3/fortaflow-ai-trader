# SPR-09: owner decisions and release gate

Prepared 2026-12-23 from application commit `27b8330`. Updated the same day after D1 to D3 were prepared. Read with
`release-readiness.md`.

**Nothing here is approved.** Every "Recommended" line is a recommendation from engineering. It is not
legal advice, and it takes effect only when the owner records a decision in the last table.

**D1, D2 and D3 are implemented and tested, not merged.** The owner asked for them to be prepared. Merging, deploying and publishing
still need approval.

| Decision   | Pull request | Based on | What is left for the owner                                       |
| ---------- | ------------ | -------- | ---------------------------------------------------------------- |
| D3 MetaApi | #40          | `main`   | Approve the merge; finish D23                                    |
| D2 Fonts   | #41          | `main`   | Approve the merge, which deploys the app                         |
| D1 Notice  | #42          | #41      | Counsel review, D4, the publication date, then approve the merge |

Sources: the seven canonical pages (FFB-021, 022, 023, 024, 046, 047, 048), the pages they point to
(Requirements NAC-001 to NAC-006, 08 Privacy Framework, 09 Production Operations, 10 Event Taxonomy,
KPI Framework, SPR-09 sprint page), pull request #39, and read-only production metadata.

## 1. Decide before merging

A merge publishes the notice and is followed by Edge Function deployments, so these come first.

### D1. Correct the privacy notice, then publish it

- **Specification:** "Privacy notice matches actual data flows" (FFB-022). Notices must "match the
  actual enabled product behavior" (NAC-006.6). They must not be published before qualified counsel has reviewed them.
- **Now:** corrected in #42. The live notice, dated 24 August, is still wrong.
- **Choices:** (a) counsel reviews #42, then it is published. (b) Publish #42 now and have it reviewed later: replaces a notice known
  to be wrong, but departs from the canonical rule. (c) Leave the live notice as it is: it stays wrong.
- **Recommended:** (a). If counsel cannot review it soon, (b) is the owner's exception to make and record.

### D2. Google Fonts

- **Specification:** as D1; each recipient of personal data must be documented (NAC-001.1).
- **Now:** fixed in #41, which bundles the same fonts. The live site still contacts Google on every page.
- **Recommended:** merge #41. It must go live before or with #42, whose sentence about Google depends on it.

### D3. Which `broker` source reaches production

- **Specification:** no MetaApi (owner decision, removal approved and deployed 20 December). Read-only
  scopes (NAC-002.6). The deployed artifact is tied to a reviewed commit (NAC-002.5).
- **Now:** #40 holds only the removal, its tests and its record; its `broker` folder is identical to #35. This branch includes it,
  and `account-data` no longer imports the client. **`main` still contains MetaApi: do not deploy `broker` from it.**
- **Recommended:** merge #40. No deployment is needed, because production already runs this version.

### D4. Contact, legal entity and jurisdiction

- **Specification:** 08 Privacy Framework, section 12, leaves open the "operating legal entity,
  controller/processor roles", "initial countries/regions" and the "DPO/privacy lead arrangement".
- **Now:** the live notice tells people to ask for deletion or a copy at "[contact email to be added]", which cannot
  work. The corrected notice says plainly that no address exists yet, so there is still no way to exercise those rights. The legal entity and the governing law in the
  terms are also blank.
- **Choices:** (a) publish a monitored address now and the entity when settled. (b) Wait for both: the
  rights route stays broken. (c) Turn on self-service deletion instead: helps, but does not replace a contact.
- **Recommended:** (a), and name the countries you will launch in, so that review covers only those.

### D5. Legal and privacy review

- **Specification:** "legal/privacy review recorded" (FFB-022); "privacy review passes" (FFB-021);
  documents 1 to 9 in 08 Privacy Framework, section 9, before public launch. FFB-084 owns this. It is
  Backlog and in no sprint.
- **Now:** no review is recorded. The live page says so.
- **Choices:** (a) qualified review before any public launch, with a small invited group until then.
  (b) Public launch without review: conflicts with the canonical gate. (c) Pause: safest, no learning.
- **Recommended:** (a). An invited group still needs D1, D2 and D4. Whether it may start before review is
  itself a question for counsel. Give counsel sections 5 and 7 of this file.

## 2. Privacy and retention

### D6. AI: optional consent or a disclosed core feature

- **Specification:** 08 Privacy Framework, section 12: "whether optional AI processing is opt-in or part of
  a clearly disclosed core service". Section 3: the vendor and its data agreement must be "selected and
  reviewed before transmitting production user data".
- **Now:** a person starts each request. No screen says the content goes to Anthropic. "Describe your
  strategy" always uses the AI when it is connected; only "Build with blocks" does not. No vendor
  review is recorded. Whether production has the AI key was not checked.
- **Choices:** (a) disclosed feature: one line naming Anthropic beside each of the three buttons. (b) A
  stored opt-in: stronger, adds a step and a consent record. (c) Notice only, as now: weakest.
- **Recommended:** (a), plus a dated record of Anthropic's processing, retention and training terms.
  Use (b) if counsel requires it.

### D7. Measurement against the "no analytics" promise

- **Specification:** FFB-021 requires activation events. "Consent/opt-out strategy by jurisdiction" is
  open (10 Event Taxonomy, section 8).
- **Now:** off behind three separate controls. If turned on, it is opt-in, stays in our database, and
  the notice changes in the same build.
- **Choices:** (a) stay off at release and turn on opt-in later. (b) Opt-in from day one: needs D5, D8, D12
  and D13 first. (c) Opt-out: more data, more legal risk, and not built.
- **Recommended:** (a).

### D8. Retention periods

- **Specification:** "Do not invent universal durations" (08 Privacy Framework, section 6). Retention tests
  "verify the documented schedule, including backup expiry" (NAC-001.5).
- **Now:** nothing expires. Only events have a purge function, unscheduled, and it refuses to run without
  an approved period.

| Data                                   | Choices and consequence                                                                                                     | Recommended                                                    | Needs building              |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------- |
| Strategies, runs, journal, images      | Delete with the account; or keep for a period after closing, which allows recovery but holds private data without a purpose | While the account exists; delete with it                       | No                          |
| Provider credentials                   | Delete on disconnect; or keep for easy reconnection, which adds risk                                                        | Delete on disconnect                                           | No                          |
| Measurement events                     | Short limits trends; long holds more than the measures need                                                                 | 90 days: long enough for the 30-day return measure             | A schedule                  |
| Backtest attempt records               | As above, for failure rates                                                                                                 | 90 days                                                        | A purge and a schedule      |
| Deletion receipts                      | Forever is simple but indefinite; too short, and a restored backup brings deleted people back                               | Until every backup older than the deletion has gone, + 30 days | A purge, after D16          |
| Backups                                | Longer recovers older mistakes; shorter honours deletion sooner                                                             | 30 days, encrypted                                             | Part of D16                 |
| Function and platform logs             | Set by Supabase and Vercel plans                                                                                            | Publish the providers' real periods                            | No; the owner confirms them |
| Coach questions, answers, chart images | FortaFlow keeps no copy of coach chats or strategy chart images. Anthropic's copy follows its terms                         | Publish Anthropic's period once D6 is recorded                 | No                          |

Journal attribution events are already decided (SPR-08): kept until the account is deleted.

### D9. Does withdrawing consent delete earlier events?

- **Specification:** withdrawal "stops future processing for that purpose" (NAC-001.2). Records must state
  the "downstream effect".
- **Now:** recording stops at once. Earlier events stay until the period ends or the account is deleted,
  and the notice says so.
- **Choices:** (a) keep, as now: meets the text and keeps past figures stable. (b) Delete at once: kinder
  to the person; past figures change; needs a migration change.
- **Recommended:** (a) with the 90 days in D8, unless counsel requires (b).

### D10. How account deletion behaves

- **Specification:** "deletion follows documented retention rules" (FFB-048).
- **Now:** immediate and permanent, after typing the email address. If a provider does not confirm its own
  deletion, ours stops unless the person chooses to continue.
- **Choices:** (a) immediate, as built. (b) A waiting period: protects against mistakes, but holds data
  after a request and needs building.
- **Recommended:** (a), offering the export first, as the screen does.

### D11. What "disconnect revokes credentials" means

- **Specification:** "disconnect revokes credentials/tokens" (FFB-048).
- **Now:** our copy is deleted and tested. Access at a cTrader broker or an exchange stays until the person
  removes it there. The notice says so.
- **Choices:** (a) accept, and reword the criterion to "deletes our copy and tells the person how to revoke
  the rest". (b) Hold the task until provider-side revocation exists: whether each provider offers it was
  not researched, and an exchange key is normally removed by its owner.
- **Recommended:** (a), with a follow-up to check cTrader.

## 3. KPI definitions

### D12. Funnel order

- **Specification:** "rules explicitly confirmed → immutable version saved" (10 Event Taxonomy, section 4).
- **Now:** a version is saved, then that exact version is confirmed (migration 0022). The query follows
  the product. The order changes how many people reach each step, not the final step.
- **Choices:** (a) change the specification. (b) Change the product: the confirmation would no longer be tied to
  a fixed version. (c) Report the steps without an order: loses drop-off.
- **Recommended:** (a).

### D13. Event names

- **Specification:** AC-017.1 needs confirmation and planned-against-actual. The taxonomy names neither.
- **Now:** `strategy_rules_confirmed` and `planned_vs_actual_viewed`, both marked as not canonical.
- **Choices:** (a) accept both. (b) Rename now: a small migration edit, free before 0030 is applied. (c) Omit:
  the criterion fails.
- **Recommended:** (a), before 0030 is applied anywhere.

### D14. The first-session window and the 30% hypothesis

- **Specification:** "eligible new users with defined session window" (10 Event Taxonomy, section 5). Each KPI
  needs a "reporting window" (NAC-005.1).
- **Now:** no session window is defined, so first-session activation **cannot be measured**. The query
  reports how many people reached each step since signing up.
- **Choices:** (a) 24 hours from sign-up: simple and needs no session tracking, but counts a second visit
  that day. (b) A true session: closer to the words, but needs new tracking. (c) No window: 30% cannot
  be tested.
- **Recommended:** (a), named "activation within 24 hours", with 30% still a hypothesis. It needs a query change.

### D15. North Star, data rights and stored inputs

- **Specification:** an "approved/licensed historical source" and an "exact input snapshot or lawful
  immutable dataset reference retrievable" (10 Event Taxonomy, section 4). The sprint exit gate requires
  licensing gates to pass.
- **Now:** 0, for **two** separate reasons: no source is approved, and no run keeps its input. Live backtests
  use Binance and an undocumented Yahoo endpoint. `docs/mvp-implementation-map.md` records that Yahoo's
  terms do not allow commercial use.
- **Choices:** (a) report "not measurable yet". (b) Approve a source after a rights check and store inputs:
  makes it real, needs a licence that allows storage, and more space. (c) Drop conditions: gives a number that
  does not mean what it says.
- **Recommended:** (a) now, (b) later. Separately, decide whether Yahoo data may stay live before any
  charging or public launch. Pull requests #23 and #29 hold earlier work on that.

## 4. Operations

### D16. Backups and recovery targets

- **Specification:** "Record approved RPO/RTO and service thresholds before production release; do not invent
  numeric targets" (FFB-024).
- **Now:** free plan, no managed backup. No backup has been taken on, or restored from, production. A restore
  works on the local stack. Images need a separate copy.
- **Choices:** (a) manual encrypted backups: free, depends on a person, and everything since the last one can be
  lost. (b) A paid plan with managed backups: less work, monthly cost. (c) None: every migration risks
  permanent loss.
- **Recommended:** (a): before every migration and weekly, by a named person, with one rehearsed restore into an
  isolated local database. Set the targets from that rehearsal. Promise users none until then.
- **Decided on 24 December 2026:** two named custodians only, passphrases kept apart from the files, access logged;
  `backup_20261213` is obsolete and is removed only after a verified backup and restore, with explicit approval and a
  separate named operator; self-service deletion stays paused until the gap is fixed.
- **Proposed by the owner, waiting for legal review:** backups deleted within 30 days; an exceptional copy inside
  production within 7 days. Neither is a legal requirement or a promise to users.
- **Still open:** the custodians' names, where files and passphrases are kept, the two stores for deletion records and how
  long the records are kept, recovery targets, and all legal review.

### D17. Where staging evidence comes from

- **Specification:** staging checks are the stated next step for FFB-023 and FFB-046; the sprint plan runs
  the golden path "in staging" (SQA-01).
- **Now:** no staging. Both free slots are used. CI rebuilds production's schema and tests against it. Vercel
  Preview settings are labelled "staging-only", but the project they meant is not in this account.
- **Choices:** (a) a written, one-time waiver: accept CI plus a backup-first, one-step-at-a-time production
  release. Real Auth email, OAuth, function secrets and platform limits are first tested live. (b) Pay for a
  staging project: real evidence. (c) Reuse the SPATIUM slot: harms another product. (d) Wait: no release.
- **Recommended:** (b) when affordable. Until then (a), limited to one release and to invited users, with the
  canonical pages recording the waiver. A waiver is not evidence, and the criteria stay open.

### D18. Who receives alerts and runs incidents

- **Specification:** "stale sources and backlogs trigger alerts" (FFB-046). "Critical alerts have
  owners/runbooks" (FFB-024). "Named owners" for severity, escalation and rollback (NAC-003.6).
- **Now:** problems are detected, but nothing runs the check or sends anything. No one is named.
- **Choices:** (a) name one person and an email address, then build a scheduled check. (b) That person runs the
  query by hand: free now, but slow, and the criterion stays unmet. (c) A paid service: quickest, costs money.
- **Recommended:** name the person now, use (b) from the day 0028 is live, and approve (a) as a small follow-up.

### D19. Failures that are not counted

- **Specification:** observe "auth, data provider, backtest, import, sync and operational failures" (FFB-046).
- **Now:** sign-in failures and browser file-import failures are not counted.
- **Choices:** (a) add content-free counts. (b) Read sign-in failures in Supabase's own logs and leave imports
  out: needs a change to the criterion.
- **Recommended:** (a) for imports in a follow-up; Supabase's logs for sign-in.

### D20. Service limits

- **Specification:** thresholds "are approved from a measured workload baseline before release", with p50, p95
  and failure rates (NAC-003.3).
- **Now:** `ops_thresholds` is empty. The 200,000-bar and 150-second ceilings are technical limits, not
  approved targets. The local baseline covers replay only.
- **Choices:** (a) approve numbers now: no real basis. (b) Turn on attempt records, measure, then approve:
  needs a waiver, because the text says before release. (c) Hold the release: there is nowhere else to measure.
- **Recommended:** (b), after two weeks or 200 real attempts, whichever is later.

### D21. Accessibility standard, browsers and testers

- **Specification:** WCAG 2.2 AA is "a proposed target until the release standard is formally adopted". User
  testing covers keyboard, screen-reader and mobile journeys (NAC-004.5).
- **Now:** automated checks pass at 375, 768 and 1440 px. Chrome, Firefox and WebKit are tested in CI. No
  screen reader and no person has tried it.
- **Choices:** (a) adopt WCAG 2.2 AA as the target, claim nothing, and arrange tests. (b) Set a lower
  standard: less work, more people excluded. (c) Leave it undecided: the task cannot close.
- **Recommended:** (a), with the tested widths and browsers as the supported list, and at least one session each
  with a keyboard-only, a screen-reader and a phone user.

### D22. Known package advisories

- **Specification:** critical and high issues are "remediated or formally risk-accepted by the authorised owner"
  before release (NAC-002.5).
- **Now:** 28, the same as `main`; 2 critical. All are in build and test tools, and none was found in the
  built app.
- **Choices:** (a) upgrade in a separate change (FFB-087 is Ready). (b) Sign a dated acceptance. (c) Do nothing: the
  criterion fails.
- **Recommended:** (a) for the two critical and the high ones, (b) for the rest.

### D23. Unfinished MetaApi steps

- **Specification:** no orphaned token remains accessible (FFB-048).
- **Now:** the 20 December record leaves three steps with you: delete `METAAPI_TOKEN` in Supabase and revoke it
  at MetaApi, delete the one remaining MetaApi account, and tell the affected person to change their password.
  Checked 23 December, counts only: no MetaTrader connection and no stored broker credential
  is left in our database. There is no record that any of the three steps was done, and secret names cannot be listed with the
  access available, so treat the token as still valid. Steps: `f3-broker-function-metaapi.md`.
- **Choices:** (a) finish them. (b) Leave them: a trade-capable token and a stored broker password may
  still exist.
- **Recommended:** (a), now. It does not depend on SPR-09.

### D24. Sprint scope and closure

- **Specification:** the sprint is "MVP hardening, beta & release gate" with 14 items. This work covers seven.
  Your request called it "Strategy Validation Hardening".
- **Now:** four of the seven depend on FFB-018, the full golden path, which is Backlog. FFB-004 is In
  Progress; FFB-007 and FFB-011 are Backlog.
- **Choices:** (a) keep the canonical name and treat this pull request as part of the sprint. (b) Split off a new
  sprint: cleaner, more bookkeeping.
- **Recommended:** (a). Merging this would not close the sprint or any of the seven items.

## 5. Privacy notice against the real data flows

Checked: every outbound address in the source, the source of the deployed AI, price and broker functions,
the live page, and the field names Supabase Auth keeps for each sign-in method.

| Flow                                                | What is sent                                                                                                                                                                        | In the corrected notice                         |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| **Coach** → Anthropic                               | Question, up to 12 earlier turns, strategy names and rules, totals from runs and journal, how often rules were broken, net profit, equity if set. No notes, images or single trades | Yes                                             |
| **Chart reading** → Anthropic                       | The image and the typed note. Also images attached when describing a strategy                                                                                                       | Yes. **The live notice does not say so**        |
| **Strategy description** → Anthropic                | The description, and what was read from attached charts                                                                                                                             | Yes. **The live notice does not say so**        |
| Every page → Google Fonts                           | Nothing, once #41 is live. Today: IP address and browser details                                                                                                                    | Yes, after #41                                  |
| Every page → Vercel (functions in the US)           | IP address, browser details, requests                                                                                                                                               | Named                                           |
| All data → Supabase (database in Ireland)           | Everything stored; sign-in sessions with IP address and browser                                                                                                                     | Named                                           |
| Google sign-in, if chosen                           | We receive and keep the email, name, Google account number and a link to the photo                                                                                                  | Yes. **The live notice denies keeping a photo** |
| Price data → Yahoo, Binance                         | Instrument and dates, from our server. Nothing about the person                                                                                                                     | Named                                           |
| cTrader (Spotware), if connected                    | Sign-in code and tokens; reads account and trades                                                                                                                                   | Named                                           |
| Binance, OKX, Bybit, Kraken, Coinbase, if connected | The person's API key; reads account and trades                                                                                                                                      | Named                                           |
| MetaTrader 5 connector                              | The connector on the person's own PC sends account details and trades to us                                                                                                         | Yes                                             |
| Account emails                                      | Email address and code                                                                                                                                                              | Yes. Who delivers them is not confirmed         |
| This browser                                        | Three cookies, the sign-in session, imported files, unsaved strategies                                                                                                              | Yes                                             |
| Analytics or advertising                            | None found. Vercel Analytics is off                                                                                                                                                 | Yes                                             |

N1 to N6 are corrected in #41 and #42. `tests/privacy/privacy-notice.test.ts` fails if a cookie, an outside host in the
server functions, or an AI feature is added without updating the notice.

**Also found and corrected** while checking each sentence:

- The notice offered deletion and export by contacting an address that does not exist, password-reset emails, and advance notice of
  changes. None of these exists.
- An earlier version of this branch said Pine scripts are stored, and that images can be attached to a journal entry. Scripts are
  not stored, and no screen attaches images.
- The Disconnect dialog for exchanges and MetaTrader 5 said synced trades are deleted. They are kept unless the person ticks the
  box, and journal entries are always kept.

**Still open:**

- **N7.** The contact, the legal entity, the retention periods and the email delivery company (D4, D8). They are shown as missing.
  Set the date on the day the notice is published.
- **N8.** In production, disconnecting MetaTrader 5 does not stop a paired connector. Fixed in #44, which this branch contains:
  the server refuses the computer from that moment. The notice and dialog here describe the fixed behaviour, so they must not be
  published before migration 0031 and the two functions are live.

## 6. Acceptance matrix

Each criterion appears once, under what is stopping it. **None may be marked Done or Verified yet:** the
canonical pages also ask for a recorded review, and for hosted evidence where relevant.

### A. Implemented and verified in CI

| Task    | Criterion                                                                                       | Limit of the proof                                          |
| ------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| FFB-021 | Event definitions and denominators are documented                                               | Names and one window await D13 and D14                      |
| FFB-021 | North Star counts only reproducibly evaluated strategies                                        | The value is 0 (D15)                                        |
| FFB-021 | 30% remains a hypothesis                                                                        | Documented                                                  |
| FFB-022 | Unnecessary account and trade details are not sent to models                                    | The person chooses what is in an image or a description     |
| FFB-023 | Retries are safe                                                                                | Local database                                              |
| FFB-046 | Retries are idempotent                                                                          | Local database                                              |
| FFB-046 | Support runbooks are linked                                                                     | Never used in a real incident                               |
| FFB-047 | Golden path at three widths, no critical overflow, actionable states, caveats visible, keyboard | The journeys tested. Keyboard: running, exporting, deleting |
| FFB-048 | Evidence is recorded                                                                            | Receipts, local only                                        |

### B. Implemented; needs hosted or staging evidence

| Task         | Criterion                                                  | Evidence still needed                                                             |
| ------------ | ---------------------------------------------------------- | --------------------------------------------------------------------------------- |
| FFB-021      | Activation funnel is measurable                            | A sample group on a hosted project, after D5, D7, D13                             |
| FFB-022      | Export, deletion and disconnect semantics tested           | The deployed function with real Auth and Storage                                  |
| FFB-022, 046 | Logs redact personal data and secrets                      | Read real logs after deployment. The deployed functions do not have this code yet |
| FFB-023      | Slow and failing runs have explicit states                 | Failure simulation on a hosted project                                            |
| FFB-023      | Resource limits prevent unbounded requests                 | The same                                                                          |
| FFB-023      | Provider and engine failures are measurable                | 0028 applied and its switch on                                                    |
| FFB-024      | Rollback and migration plan is tested                      | A run on a hosted project. Passes locally from 0024, 0026 and 0027                |
| FFB-024      | Smoke tests: sign-in, versions, backtest, journal, tenancy | The same journeys, signed in, on the released build                               |
| FFB-046      | Logs and metrics have actionable states                    | Failure simulation. Two sources are not counted (D19)                             |
| FFB-048      | Export is complete and usable                              | A real account on a hosted project                                                |
| FFB-048      | No orphaned file or token remains accessible               | The same, including Storage                                                       |

### C. Blocked by infrastructure or by having no named owner

| Task    | Criterion                                       | Blocked by                                                             |
| ------- | ----------------------------------------------- | ---------------------------------------------------------------------- |
| FFB-024 | Restore drill succeeds                          | No hosted backup or isolated target (D16, D17). The local drill passes |
| FFB-024 | Critical alerts have owners and runbooks        | No named person (D18). Runbooks exist                                  |
| FFB-046 | Stale sources and backlogs trigger alerts       | No channel, schedule or recipient (D18)                                |
| FFB-047 | Screen-reader use is viable; user testing       | No testers or devices (D21)                                            |
| FFB-048 | Backup expiry and restore behaviour (NAC-001.5) | No backups exist (D16)                                                 |

### D. Awaiting owner or legal approval

| Task    | Criterion                                      | Decision                                                                                                    |
| ------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| FFB-021 | Privacy review passes                          | D5, D7, D8, D9                                                                                              |
| FFB-022 | Privacy notice matches actual data flows       | D1, D4. **Not met:** corrected and tested, but not reviewed or live, and N7 is open                         |
| FFB-022 | Legal and privacy review recorded              | D5, D6                                                                                                      |
| FFB-023 | Runtime thresholds set from measured baselines | D20                                                                                                         |
| FFB-024 | Critical risks are dispositioned               | D3 (#40 unmerged), D16, D22, D23                                                                            |
| FFB-024 | Approved RPO, RTO and service thresholds       | D16, D20                                                                                                    |
| FFB-048 | Disconnect revokes credentials and tokens      | D11. Our copy of keys and tokens is deleted and tested. MetaTrader 5 is fixed in this branch, not live (N8) |
| FFB-048 | Deletion follows documented retention rules    | D8, D10                                                                                                     |

## 7. Production check, 2026-12-23

Read-only: project details, migration history, function source, and the names of hosting settings. **Tables were read only for row counts and
sign-in field names. No customer value was read. No setting value was decrypted. Nothing was changed.**

| Assumption                                        | Result                                                                                                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Database is at 0024; none of 0026 to 0030 applied | **Unchanged.** History is 0000 to 0024                                                                                                                                         |
| Free plan, no managed backup, no branch           | **Unchanged**                                                                                                                                                                  |
| Production runs `main` (`c33cd09`)                | **Unchanged.** `dpl_ATpZSmLXku2YbzSeRu5Dp2VDFp6a`, ready                                                                                                                       |
| No SPR-08, SPR-09 or VIE switch is set            | **Unchanged.** No such name exists in any environment                                                                                                                          |
| `account-data` and `vie-alerts` are not deployed  | **Unchanged**                                                                                                                                                                  |
| Deployed functions match `main`                   | **False for `broker`** until #40 is merged. `coach`, `chart-vision` and `market-data` match exactly. `strategy-interpret` is a bundle, so its text cannot be compared directly |

Two leftover functions, `tickscalper-authorize` and `metaapi-decommission`, are still listed. The first only
answers "disabled". The second was retired on 20 December. Both can be deleted when convenient.

Not checked: function secrets, Auth and email settings, scheduled jobs, and the live schema itself (only its
migration history).

## 8. Record of decisions

Empty until the owner fills it in.

| Decision | Choice | Decided by | Date | Reference |
| -------- | ------ | ---------- | ---- | --------- |
|          |        |            |      |           |
