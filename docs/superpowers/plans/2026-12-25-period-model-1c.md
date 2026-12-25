# Period Model 1c, Batch 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Accounting periods become rows in a table, one per month; one month at a time is worked on, months lock in order, and the screens can switch between them.

**Architecture:** A new `services/api/src/period/` module owns the calendar, the table and the active-month rule. Every other module asks it. The quarter formulas, the default period and the web copy of the formula are deleted. Statements that were company-wide become per month.

**Tech Stack:** TypeScript, Fastify, better-sqlite3, vitest, React, React Query, Playwright. No new dependency; time zones come from `Intl`.

**Spec:** `docs/superpowers/specs/2026-12-25-period-model-1c-design.md` (section numbers below refer to it)

## Global Constraints

- Period ids are `YYYY-MM`. The active month is the earliest month that is not locked.
- Defaults: timezone `Asia/Taipei`, fiscal year start month `1`, first month = the month of creation in the company's timezone.
- A period id is valid only when it is a row of that company in `accounting_period`. No default, anywhere.
- Error codes: 400 `PERIOD_ID_REQUIRED`; 404 `PERIOD_NOT_FOUND` (409 with the same code when an event's date has no month); 409 `PERIOD_NOT_ACTIVE`, `PERIOD_NOT_ENDED`, `LATER_PERIOD_POSTED`, `PERIOD_SETTINGS_FIXED`, `OPENING_LOT_NOT_IN_FIRST_PERIOD`; existing `PERIOD_LOCKED`, `POLICY_BASIS_LOCKED`.
- Every rule that guards a write is evaluated inside that write's synchronous transaction, with `auth.now()` as the clock.
- Money and quantities are BigInt. A number that cannot be computed correctly is refused with a reason, never estimated.
- On-chain content and Move code do not change.
- The old quarter database is never modified.
- API tests run with `--pool=forks`. Implementers run affected tests only. Stage files by name only. No attribution trailers.

## Review Focus

- An event a few minutes either side of local midnight at a month end lands in the right month and takes the right day's price (Tasks 1, 2).
- A company whose first month has nothing to post can still close it and go on (Task 3).
- Anchoring a month, reopening it and posting a correction never leaves it impossible to lock again (Task 4).
- A lot impaired in one month and partly sold in the next is not revalued back up (Task 5).
- Switching month while a request is in flight never shows one month's figures under another's name (Task 7).

## Tasks at a glance

```
1 table and calendar ─▶ 2 switch to months ─▶ 3 active month ─▶ 4 per-month guards ─▶ 5 valuation, gas
                                                                                        │
              9 e2e, scripts, monkey ◀─ 8 reports, settings screens ◀─ 7 switcher ◀─ 6 API
```

Tasks 2 to 5 leave the branch green but incomplete; nothing merges before Task 9.

---

### Task 1: The period table and the calendar

**Files:**
- Create: `services/api/src/period/calendar.ts`, `services/api/src/period/store.ts`
- Modify: `services/api/src/store/schema.sql`, `services/api/src/store/db.ts`, `services/api/src/store/entityStore.ts`, `services/api/src/store/tenancyStore.ts` (`createEntity`)
- Test: `services/api/test/period/calendar.test.ts`, `services/api/test/period/store.test.ts`

**Interfaces (produced):**
- `calendar.ts`, pure: `isTimeZone(v: unknown): v is string`; `isMonthId(v: unknown): v is string`; `monthBounds(id, timezone): { startDate; endDate; startAt; endAt }` (dates inclusive, instants ISO UTC, end exclusive); `localDate(instant: string | number, timezone): string`; `nextMonth(id)`, `prevMonth(id)`; `fiscalYearOf(id, startMonth): { from; to }`; `rollups(ids: string[], startMonth): Rollup[]` with `Rollup = { kind: 'QUARTER' | 'YEAR'; label: string; from: string; to: string }`.
- `store.ts`: `PeriodRow = { entityId; periodId; startDate; endDate; startAt; endAt }`; `getPeriodSettings(db, entityId): { timezone; firstPeriod; fiscalYearStartMonth }`; `ensurePeriods(db, entityId, now: number): void`; `listPeriodRows(db, entityId): PeriodRow[]`; `requirePeriod(db, entityId, periodId: unknown): PeriodRow`; `periodOfInstant(db, entityId, iso, now): PeriodRow | null`; `activePeriodId(db, entityId, now): string`.

- [ ] **Step 1: Write the failing calendar tests:**
  - `monthBounds('2026-06','Asia/Taipei')` → dates `2026-06-01`/`2026-06-30`, instants `2026-05-31T16:00:00.000Z`/`2026-06-30T16:00:00.000Z`.
  - `America/New_York` March 2026 (clock change): `2026-03-01T05:00:00.000Z`/`2026-04-01T04:00:00.000Z`. February 2028 ends on the 29th.
  - For `Asia/Taipei`, `America/New_York`, `UTC`, `Asia/Kolkata`: over 36 months each `endAt` equals the next `startAt`, and `localDate` one millisecond before and at each boundary gives the two adjacent dates.
  - `isMonthId` rejects `2026-13`, `2026-00`, `2026-Q2`, `2026-6`, `''`, `['2026-06']`, `null`. `isTimeZone` rejects `Mars/Base`, `+08:00`, `''`.
  - `fiscalYearOf('2026-02', 4)` → `2025-04`..`2026-03`. Labels: start 1 → `Q2 2026`, `2026`; start 4 → `Q1 · Apr–Jun 2026`, `Apr 2026 – Mar 2027`.
- [ ] **Step 2: Write the failing store tests:** rows run without a gap from the first month to the current local month; a second `ensurePeriods` changes nothing; at `2026-06-30T16:00:00Z` a Taipei company gets `2026-07`; `requirePeriod` gives 400 for a missing or non-string id and 404 for an unknown month and for another company's month; `periodOfInstant` is null before the first month and after the current one; `activePeriodId` is the earliest unlocked month; `createEntity` writes the settings and rows in its own transaction.
- [ ] **Step 3: Run** `cd services/api && npx vitest run --pool=forks test/period`. Expected: FAIL, modules missing.
- [ ] **Step 4: Implement** the two modules, `accounting_period` and `period_settings_log` (§5), and the three `entities` columns, both in the schema and as migrations. `first_period` is nullable in SQL; reading settings throws when it is null.
- [ ] **Step 5: Run** the same command, `npx vitest run --pool=forks test/tenancy*`, and root `npm run typecheck`. Expected: PASS, 0 errors.
- [ ] **Step 6: Commit** `feat(api): accounting periods as rows, one per month, in the company's timezone`

### Task 2: Switch every reader and writer to months

**Files:**
- Modify: `services/api/src/http/ingestEvent.ts`, `http/routes.ts`, `http/pricesForEvent.ts`, `http/buildRuleInput.ts`, `store/eventStore.ts`, `store/pricePointStore.ts`, `store/db.ts`, `store/schema.sql`, `store/seed.ts`, `exceptions/collect.ts`, `lots/simulate.ts`, `reports/trialBalance.ts`, `reports/rollForward.ts`, `revaluation/orchestrate.ts`, `periodLock/store.ts`, `server.ts`, `src/fixtures/*.json`; `services/rules-engine/src/index.ts`, `src/domain/types.ts`, `src/domain/schemas.ts`, `src/pipeline/phases/p06_pricefx.ts`
- Delete: `services/api/src/store/backfillPeriod.ts` and its two tests, `services/rules-engine/src/core/period.ts` and its test
- Create: `services/api/test/helpers/periods.ts`
- Test: `services/api/test/period/switch.test.ts`, `services/api/test/period/legacyDb.test.ts`, plus every test that names a quarter

**Interfaces:**
- Consumes: Task 1.
- Produces: `RunContext.eventDate: string` (rules-engine, required); `eventDateOf(db, ev): string` in `http/pricesForEvent.ts`; test helper `withPeriods(db, entityId, { first?: '2026-06', timezone?: 'UTC', fiscalYearStartMonth?: 1 })`.

- [ ] **Step 1: Write the failing tests in `switch.test.ts`:**
  - C1: an event at `2026-06-30T16:30:00Z` in a Taipei company gets `2026-07` and posts with the price dated `2026-07-01`; the same event in a UTC company gets `2026-06` and the price of `2026-06-30`.
  - `2026-06-02T01:00:00+08:00` is stored as `2026-06-01T17:00:00.000Z`, the original kept in `events.event_time_original`; an event at `2026-06-01T20:00:00Z` posts after it. `2026-06-02T01:00:00` without an offset → 400 `VALIDATION`.
  - An event before the first month or after the current one → 409 `PERIOD_NOT_FOUND`, a row in `rejected_event_log`, a message naming the first month.
  - An `OPENING_LOT` outside the first month → 409 `OPENING_LOT_NOT_IN_FIRST_PERIOD`, both at ingest and when a review turns another event into one.
  - Every endpoint that takes a period, listed in one table in the test: missing → 400 `PERIOD_ID_REQUIRED`, `2026-13` and another company's month → 404 `PERIOD_NOT_FOUND`. A scan of `routes.ts` for `periodId` keeps the table complete.
- [ ] **Step 2: Write the failing test in `legacyDb.test.ts`:** a file database holding a quarter id, or an event with a null period, makes `openDb` throw `LEGACY_PERIODS` with a message naming `DB_PATH`; the SHA-256 of the file and of its `-wal` are the same before and after.
- [ ] **Step 3: Run both.** Expected: FAIL.
- [ ] **Step 4: Implement.** The legacy check opens the file read-only before any pragma or schema statement. Period order is plain string order of month ids. Delete `periodOf`, `periodCutoff`, `periodOfDate`, `cutoffPeriod`, `DEFAULT_PERIOD` and the year fallback in `lots/simulate.ts`; a price's date must fall in one of the company's months. The demo company starts at `2026-06`, its opening lot moves to `2026-06-01T00:00:00Z`, and the reconciliation fixture becomes `{ entity: { month: rows } }`.
- [ ] **Step 5: Migrate the tests.** `2026-Q2` becomes `2026-06`; event dates outside June move into it, unless the test is about two periods, which then use two months. An assertion may change only in its period id or date; list every other change in the report with its reason. No test is deleted except those of deleted modules.
- [ ] **Step 6: Run** the full api, rules-engine and snapshot-svc suites (`[FULL-SUITE: schema change and shared test setup]`) and root `npm run typecheck`. Expected: PASS, 0 errors.
- [ ] **Step 7: Add the scan test** `no second source of periods`: non-test source under `services/api/src`, `services/rules-engine/src` and `web/src` has no `20\d\d-Q[1-4]`, no `DEFAULT_PERIOD` and no deleted function name. The web part is `it.todo` until Task 7.
- [ ] **Step 8: Commit** `feat(api)!: every period is a month looked up in the table; the default period is gone`

### Task 3: One active month

**Files:**
- Create: `services/api/src/period/active.ts`
- Modify: `services/api/src/http/routes.ts` (run-rules, revaluation, lock), `services/api/src/revaluation/orchestrate.ts`, `services/api/src/periodLock/store.ts`, `services/api/src/periodLock/cockpit.ts`, `services/api/src/periodLock/reopenRequests.ts`
- Test: `services/api/test/period/active.test.ts`, `services/api/test/period/emptyMonth.test.ts`

**Interfaces (produced):** `assertActivePeriod(db, entityId, periodId, now): void` (`PERIOD_LOCKED` when locked, otherwise `PERIOD_NOT_ACTIVE` naming the month to close first); `hasPostings(db, entityId, periodId?): boolean` (any journal entry, lot movement or revaluation run).

- [ ] **Step 1: Write the failing tests:**
  - C2: with May open, posting, revaluing and locking June each give 409 `PERIOD_NOT_ACTIVE` and change no table; after May locks, each works.
  - Two interleaved lock requests for May and June: June is refused.
  - C5b, first half: locking the month that contains `now` → 409 `PERIOD_NOT_ENDED`; one millisecond after its `endAt` it locks.
  - C3: June has a journal entry, or only a lot movement, or only a revaluation run → a reopen request for May gives 409 `LATER_PERIOD_POSTED`. June empty → the request is accepted; June gets an entry before the approval → the approval gives the same 409, May stays locked and no approval signature is kept. Reopening April while May is locked → 409.
  - C4, last part: an `INGESTED` event in May turns the classification light red with a note; a `NEEDS_REVIEW` event in June does not affect May.
  - C5 in `emptyMonth.test.ts`, each going on to lock the next month: a first month with nothing at all; one whose only event is a dismissed duplicate; one with only a zero-cost opening lot under IFRS; a middle month with holdings but no events, which still needs a revaluation.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** §4. The journal light is green when no event of the month is unposted and the month's entries balance. The revaluation light is green with the note `No holdings` when the month ends without lots.
- [ ] **Step 4: Run** the new tests, `test/periodLock`, `test/reopen.routes.test.ts`, `test/cockpit*`, `test/revaluation*`. Expected: PASS.
- [ ] **Step 5: Mutation check:** move each active-month check out of its transaction, drop the re-check at approval, drop `INGESTED`. Each turns a named test red; restore.
- [ ] **Step 6: Commit** `feat(api): one month is worked on at a time, and months lock in order`

### Task 4: Company-wide checks become monthly

**Files:**
- Modify: `services/api/src/store/snapshotStore.ts`, `http/routes.ts`, `triage/agent.ts`, `store/proposalStore.ts`, `reconciliation/{collect,movement,fixture}.ts`, `store/reconBreakStore.ts`, `periodLock/{cockpit,reopenRequests,store}.ts`, `reports/{meta,rollForward,trialBalance}.ts`, `chain/chainService.ts`, `server.ts`, `store/schema.sql`, `store/db.ts` (`period_lock.policy_version`)
- Test: `services/api/test/period/perMonth.test.ts`, `services/api/test/period/reanchor.test.ts`

**Interfaces (produced):** `isReadOnlyMonth(db, entityId, periodId): boolean` (locked and anchored), replacing every use of `hasAnchoredSnapshot`, which is deleted; `policyForPeriod(db, entityId, periodId): { version; doc }` (pinned when locked, else the active one).

- [ ] **Step 1: Write the failing tests:**
  - C4: May anchored → June's exceptions and reconciliation differences can still be decided, and June's triage proposals neither expire nor stop being made.
  - C5a, over HTTP: lock and anchor May → reopen → post a late receipt → the new difference can be decided → May locks and a new snapshot supersedes the old. On reopening, May's earlier reconciliation decisions are open again and the log keeps them.
  - C5b, second half: reopen May while its anchor proposal waits → approving and executing are refused; relocking does not revive that proposal when the content differs.
  - Reconciliation counts only the month's movements: a receipt in May is no difference in June. A month without a statement lists each moved coin as a difference carrying `statement: 'NONE'`; no movement, no difference.
  - A corrupt journal entry in June does not flag locked May. After June posts, locked May still shows its lights as they were at the lock, not `stale`.
  - C5d: change the policy in June → May's trial balance, roll-forward and report header are identical to before.
  - A price dated in a locked month → 409 `PERIOD_LOCKED`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** §4 (dispositions, anchoring), §8 and §8.2. Triage and its scheduler use the active month. A locked month that is not anchored keeps accepting decisions.
- [ ] **Step 4: Run** the new tests and `npx vitest related --run --pool=forks` on the changed files. Expected: PASS.
- [ ] **Step 5: Mutation check:** `isReadOnlyMonth` without the lock condition; without the month; the movement filter removed; the pinned policy ignored. Each turns a named test red; restore.
- [ ] **Step 6: Commit** `fix(api): anchoring, reconciliation, triage and reports look at one month, not the whole company`

### Task 5: Valuation across months and the gas rebate cap

**Files:**
- Modify: `services/api/src/store/revaluationStore.ts`, `services/api/src/revaluation/orchestrate.ts`, `services/rules-engine/src/revaluation/revalue.ts`, `services/api/src/http/routes.ts` (policy change, gas accumulator)
- Test: `services/api/test/period/valuationAcrossMonths.test.ts`, `services/api/test/period/gasYearToDate.test.ts`

- [ ] **Step 1: Write the failing valuation tests:**
  - C5c, IFRS: 100 units costing 1000, impaired to 800 in month 1; 50 sold and impaired to 350 in month 2; same price in month 3 → month 3 has no reversal and the carrying amount is 350.
  - May revalued twice, June once: the quantity base in July is June's.
  - A table of six sequences (impair, sell part, sell all, buy again, recover up to and beyond cost) over three months, on `IFRS_COST`, `GAAP_COST` and `GAAP_FV`: after every month, the digital asset ledger balance per coin equals the sum of the lots' carrying amounts, recomputed in the test from first principles.
  - Live impairment on the IFRS basis, then a change to US GAAP or ASU 2023-08 → 409 `POLICY_BASIS_LOCKED`, nothing written; without live valuations the change works.
- [ ] **Step 2: Write the failing gas tests (C11):** gas 100 in May, net rebate 60 in June → June expense −60, income 0; net rebate 160 → expense −100, income 60; with a fiscal year starting in June → income 60, expense 0; posting June in two batches gives the same entries as in one.
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement.** A disposal takes its share of the cumulative impairment and of the quantity base with it; valuation rows are ordered by month, then `seq`. The gas total starts from the posted entries between the first month of the fiscal year and the event.
- [ ] **Step 5: Run** the new tests, `test/revaluation*`, `test/lots*`, `test/reports*`, `test/*gas*` and the rules-engine suite. Existing single-period goldens stay unchanged. Expected: PASS.
- [ ] **Step 6: Commit** `fix: impairment leaves with the units sold, and gas rebates offset the fiscal year's gas`

### Task 6: Period, settings and range API

**Files:**
- Create: `services/api/src/http/periodRoutes.ts`, `services/api/src/period/settings.ts`
- Modify: `services/api/src/http/routes.ts`, `http/tenancyRoutes.ts`, `reports/trialBalance.ts`, `reports/rollForward.ts`, `lots/dto.ts`; delete `services/api/src/store/periodQuery.ts`
- Test: `services/api/test/period/routes.test.ts`, `settings.test.ts`, `range.test.ts` (same folder), `services/api/test/tenancy.entities.test.ts` (route map)

**Interfaces (produced, used by the web):**
- `GET /entities/:id/periods` → `{ settings: { timezone, firstPeriod, fiscalYearStartMonth, editable }, activePeriodId, periods: { periodId, startDate, endDate, status: 'LOCKED' | 'ACTIVE' | 'FUTURE', anchored, ended }[], rollups: { kind, label, from, to, hasOpen }[] }`, months ascending.
- `PATCH /entities/:id/period-settings` with any of the three settings → the same body.
- `POST /entities` also takes `timezone`, `firstPeriod`, `fiscalYearStartMonth`, all optional.
- `GET …/trial-balance` and `…/roll-forward` take `from` and `to`; both answer with `hasOpen`. `GET …/events`, `…/journal`, `…/review-queue` take an optional `periodId`; `…/lots` takes `periodId` and answers as of that month's end.

- [ ] **Step 1: Write the failing tests:**
  - The body above for a company with a locked and anchored, a locked, an active and a future month. A stranger gets the same 404 as for an unknown company.
  - Settings: each field changes while nothing is posted, re-dating stored events, and adds a `period_settings_log` row with the actor; after an entry, a lot movement, a run or a lock → 409 `PERIOD_SETTINGS_FIXED`; a timezone change that moves an event before the first month → 409 and no row changed; a first month in the future, `2026-13`, `Mars/Base`, start month 0, 13 or `"4"` → 400.
  - C7: per report, for a random ledger over six months (fixed seed), each quarter's opening is its first month's, its closing its last month's, its activity the sum of the three. `from` before the first month counts from the first month; `from` after `to` → 400.
  - A range across a change of accounting standard: the roll-forward answers `notApplicable` with the reason and no totals.
  - Lots as of May are unchanged by June's sales.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** §6 and §7.
- [ ] **Step 4: Run** `test/period`, `test/reports*`, `test/tenancy*`, `test/lots*`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): list periods, change their settings, and report over a range of months`

### Task 7: Switch months on screen

**Files:**
- Create: `web/src/data/usePeriods.ts`, `web/src/components/chrome/PeriodSwitcher.tsx`
- Modify: `web/src/app/EntityContext.tsx`, `web/src/App.tsx`, `web/src/components/chrome/TopBar.tsx`, `web/src/api/{types,endpoints,hooks}.ts`, `web/src/steps/*.tsx`, `web/src/workspaces/{close,recon,export,policy}/**`, the Exceptions and Audit workspaces, `web/src/workspaces/close/PriceEntryForm.tsx` (bounds from the period row)
- Delete: `web/src/components/chrome/PeriodPill.tsx`
- Test: `web/src/components/chrome/PeriodSwitcher.test.tsx`, `web/src/test/periodSwitch.test.tsx`, plus tests that name a quarter

**Interfaces (produced):** `useEntityCtx()` keeps `periodId: string` and adds `period: PeriodDTO`, `periods: PeriodDTO[]`, `setPeriodId(id)`, `refetchPeriods()`. The workspaces mount only once a period is known, keyed by company and month.

- [ ] **Step 1: Draft the layout first** (user's `frontend-design-rule`): switcher and read-only notices at 375, 768 and 1280, reviewed by a separate agent before any component is written. Save it to the plan workspace as `ui-design.md`.
- [ ] **Step 2: Write the failing tests:**
  - The active month is chosen on first load; the choice survives a reload per company in `sessionStorage`; a stored month the company does not have falls back to the active one.
  - With two months answering differently, every workspace shows the chosen month's data after a switch; an answer for the previous month that arrives late is never shown; a half-filled price form is empty after the switch.
  - The list fails to load → an error and `Try again`, no workspace, no request carrying a period.
  - Locking a month refreshes the list, keeps the month on screen and offers `Go to 2026-07`.
  - In a locked month and in a future month, no posting, revaluation, lock or price control can be used, and the reason is shown (`Close 2026-06 first`; `2026-05 is locked`). Decisions in a locked month that is not anchored stay available.
  - The switcher works by keyboard and its name says the month and the status.
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement** §9. No component derives dates or order from a period id.
- [ ] **Step 5: Turn on** the web half of the scan test from Task 2.
- [ ] **Step 6: Run** the new tests, the related web tests, typecheck and `npm run build`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(web): choose the accounting month; every screen follows it`

### Task 8: Quarter and year reports, company settings

**Files:**
- Create: `web/src/workspaces/reports/RangePicker.tsx`, `web/src/workspaces/settings/PeriodSettingsPanel.tsx`
- Modify: `web/src/workspaces/reports/*`, `web/src/app/CreateCompany.tsx`, the Settings workspace, `web/src/api/{types,endpoints,hooks}.ts`
- Test: one test file beside each new component, `web/src/app/CreateCompany.test.tsx`

- [ ] **Step 1: Write the failing tests:** `Month | Quarter | Year` ask for the server's `from`/`to` and use its labels; a range with open months says `Includes months that are not locked`; the mixed-standard answer shows its reason and no totals; the create form sends timezone and first month and shows a server refusal beside the field; settings show the values, save, and are read-only with the reason once `editable` is false.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, following the design file from Task 7.
- [ ] **Step 4: Run** the new tests, typecheck and build. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): quarter and year reports, and a company's period settings`

### Task 9: The whole flow, the scripts and rough handling

**Files:**
- Create: `web/e2e/s10-periods.spec.ts`, `services/api/test/monkey.periods.test.ts`
- Modify: `web/e2e/{s4-cockpit,s8-signers-anchor,s9-reopen-sod,rwd}.spec.ts`, `services/api/scripts/**`, `services/api/.env.example`, `README` passages that name a quarter
- Test: the files above

- [ ] **Step 1: Write `s10-periods.spec.ts` (C9):** create a company with a timezone and first month two months back; close month one, then month two; before that, month two's lock is refused on screen; switching back shows month one's figures on Close, Journal, Reconciliation, Reports and Export; the quarter report equals the two months. Screenshots at 375, 768 and 1280 when `PERIOD_SHOTS_DIR` is set.
- [ ] **Step 2: Write `monkey.periods.test.ts`:** the five attack vectors of §10 over HTTP; 300 random steps (ingest, post, revalue, lock, reopen, change settings, move the clock) with a fixed seed, checking after each: at most one month is workable, no locked month's entries changed, no later month has postings while an earlier one is open, both reports tie out, and the active month can still be closed by some sequence of allowed steps.
- [ ] **Step 3: Update** the existing e2e files and scripts to months; run each script that ran before this branch.
- [ ] **Step 4: Run** the monkey test and `npx playwright test --config playwright.local.config.ts`. Expected: no failure beyond the four known ones (`s4-cockpit:12`, `s6-onboarding:210`, `smoke:4`, `stale-anchor:20`).
- [ ] **Step 5: Commit** `test: two months closed in order, end to end, and random period handling`

## Closing (controller)

Full api, web, rules-engine and snapshot-svc suites, typecheck and build in parallel; then the full e2e. `security-review`, then the external review from the code alone, then the project-rules round. Check C1–C11 one by one against evidence. Look at every screenshot. Merge, push and the change of `DB_PATH` in the local `.env` wait for the user.
