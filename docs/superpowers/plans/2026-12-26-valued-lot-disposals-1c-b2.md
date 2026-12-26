# Valued-Lot Disposals and Transfers (1c-B2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Gas fees, payments and own-wallet transfers post from a lot that carries valuation rows; a disposal leaves at carrying amount as a swap does, and a transfer takes its share of the valuation to the receiving lot with no profit or loss.

**Architecture:** The swap rule's carrying-amount and reclassification logic becomes one engine function shared by swap, payment and gas. A transfer writes the source lot's release rows as a disposal does and, for the receiving lot, `TRANSFER_IN` rows of the opposite amount; every reader of `lot_valuation` learns the new reason. The posting loop writes only what was computed from lots read inside its own transaction.

**Tech Stack:** TypeScript, Fastify, better-sqlite3, vitest. No new dependency. Move, the web app and the database schema do not change.

**Spec:** `docs/superpowers/specs/2026-12-25-valued-lot-disposals-1c-b2-design.md` (Traditional Chinese; section numbers below refer to it). Executors read the sections their task names.

## Global Constraints

- No existing leaf hash, entry key or golden changes. `services/rules-engine/test/golden/*` and every existing test of swaps and of unvalued payments, gas and transfers pass without an edit.
- Lot ids, FIFO order and the queue position of an arriving lot do not change.
- Money and quantities are BigInt. Shares are taken with `takenShare` only; no other rounding.
- A figure that cannot be computed is refused, never estimated. No 500 for a state a user can reach.
- After every step of every test scenario: Σ carrying of the lots held = the ledger's `DigitalAssets` for the coin.
- The stored COA mappings and their versions are not rewritten.
- Existing release rows (`DISPOSAL_RELEASE`) keep their layout and their read: ordered by run, the newest valuation row of a later run overwrites the base (§5.4 item 1).
- API tests run with `--pool=forks`. Implementers run affected tests only (`npx vitest related --run --pool=forks <changed src files>` in `services/api`; `npx vitest run <files>` in `services/rules-engine`), then `npm run typecheck` at the repo root. Stage files by name only. No attribution trailers.
- Every new assertion is seen red once against the broken line it guards before the task is reported done; the report names the line broken. A test whose input something else also stops does not count (design §8 item 12).

Test scale used below (the `Company` helper): one unit = 1 SUI; `opening(100, 1000)` is lot X with 100 SUI at cost 1,000; `revalue(month, 9)` prices a SUI at 9, so X is worth 900. Design figures are these × 100.

## Review Focus

- A lot written down and fully written back (live rows adding up to zero) is paid from, and moved: nothing is refused, nothing is booked twice (Tasks 1, 3).
- One payment or move spanning a valued lot and an unvalued one: each lot gives its own carrying; the receiving side gets one lot per source lot (Tasks 1, 3).
- A transfer back and forth several times (A→B→A→B), with a month end between: the sum of valuations never changes by a unit (Task 3).
- A change of accounting standard inside the month, then a move or a gas fee before the revaluation is run again: 409 `REVAL_STALE` as today, never a 500, never an amount on the old basis (Task 4).
- The same event delivered twice, or the posting transaction failing halfway: no orphan `TRANSFER_IN` row, no second row (Task 3).

## Tasks at a glance

```
1 gas, payment at carrying ─▶ 2 write-time lots ─▶ 3 transfer: write and read ─▶ 4 rerun reversal (cost) ─▶ 5 monkey, docs
```

Tasks 3 and 4 leave the branch green; between them a cost-basis rerun after a transfer under-reverses (Task 4 fixes it). Nothing merges before Task 5 and the Closing.

---

### Task 1: Gas fees and payments leave a valued lot at carrying amount

Design §3.1, §3.3(a), §5.1, §5.5.

**Files:**
- Create: `services/rules-engine/src/rules/valuedDisposal.ts`
- Modify: `services/rules-engine/src/rules/swapRules.ts`, `paymentRules.ts`, `gasRules.ts`
- Test: `services/rules-engine/test/disposal.revalued.test.ts` (rewrite the `fail-closed` describe), new `services/rules-engine/test/disposal.paymentGas.test.ts`
- Create: `services/api/test/helpers/valuationCompany.ts` (the `Company` class and the constants it needs, moved out of `test/period/valuationAcrossMonths.test.ts` unchanged; that file imports them). Add to it `gas(month, units, price)`, `queueGas`, `pay(month, units, price)`, `queuePay`, built like `buy`/`queueReceipt` (they set the SUI price of the event's day; every event of a month falls on its 10th, so one month has one price).
- Test: new `services/api/test/period/valuedLotDisposals.test.ts`

**Interfaces:**
- Produces, in `valuedDisposal.ts`:
  - `revaluedCarrying(lots: PositionLot[], consumed: ConsumedLot[]): { carryingMinor: string; reclassDeltaMinor: string }` — the function now in `swapRules.ts`, moved as is.
  - `reclassLines(coaMapping: CoaMapping, eventType: EventType, coinType: string, reclassDeltaMinor: string): JeLine[] | RuleException` — the two lines `swapRules.ts` builds today (legs `DISPOSAL_LOSS_RECLASS`/`UNREALIZED_LOSS_RECLASS`, `UNREALIZED_GAIN_RECLASS`/`DISPOSAL_GAIN_RECLASS`), `[]` for `'0'`. Realized side: the event type's own `DISPOSAL_GAIN`/`DISPOSAL_LOSS`. Unrealized side: the event type's own `UNREALIZED_*_RECLASS`, and when that resolves to null, `SPOT_TRADE_SWAP`'s. Both null → `MAPPING_MISSING`.
- `paymentStrategy.buildLotPlan` sets `ctx.carry.carryingMinor` (now the revalued carrying) and `ctx.carry.reclassDeltaMinor`. The `REVALUED_LOT_NON_SWAP_DISPOSAL` refusal in `fifoOrEx` is deleted. Movements are unchanged (negative quantity, negative raw cost).
- `paymentStrategy.buildJeLines` and the gas fee branch of `gasStrategy.buildJeLines` append `reclassLines(...)` before `balanceCheck`.

- [ ] **Step 1: Move `Company` to the helper.** `npx vitest run --pool=forks test/period/valuationAcrossMonths.test.ts` in `services/api` gives the same count as before the move.

- [ ] **Step 2: Engine tests, failing.** In `disposal.paymentGas.test.ts`, for `DIGITAL_ASSET_PAYMENT` and `GAS_FEE` each (lot: 100 units, cost 100000):

| Test | Lot fed to the engine | Event | Expected lines |
|---|---|---|---|
| cost bases | `valuationImpairMinor: '10000'` | 1 unit, FV 950 | Dr expense leg 950; Cr `DISPOSAL` 900; Cr `DISPOSAL_GAIN` 50; no reclass line; movement cost −1000 |
| fair value, P&L share | `valuationDeltaMinor: '-10000'`, `valuationPnlDeltaMinor: '-10000'` | same | the three lines, plus Dr `DISPOSAL_LOSS_RECLASS` 100 / Cr `UNREALIZED_LOSS_RECLASS` 100 |
| fair value, equity only | `valuationDeltaMinor: '-10000'`, `valuationPnlDeltaMinor: '0'` | same | the three lines only |
| fair value gain | delta and pnl `'+40000'`, 50 units, FV 75000 | | Cr `DISPOSAL` 70000; gain 5000; Dr `UNREALIZED_GAIN_RECLASS` 20000 / Cr `DISPOSAL_GAIN_RECLASS` 20000 |
| two lots | lot 1 as "cost bases" (100 units), lot 2 unvalued 50 units cost 45000 | 120 units, FV 108000 | Cr `DISPOSAL` 108000; no gain line |
| mapping fallback | mapping has the swap's two `UNREALIZED_*_RECLASS` rows and none for the event's type | fair value, P&L share | posts; the unrealized line's account is the swap row's |
| mapping missing | neither row | same | `MAPPING_MISSING`, no entry |
| unvalued lot | no valuation fields | 1 unit, FV 950 | output deep-equals what the same input gives on `8e7213c` (pin it as a literal) |

In `disposal.revalued.test.ts` the two "payment consuming … -> exception" tests become the first two rows above; the never-valued test stays as it is.

- [ ] **Step 3: Run them: red** (`REVALUED_LOT_NON_SWAP_DISPOSAL`, or raw cost 1000 in the `DISPOSAL` line).

- [ ] **Step 4: Implement** `valuedDisposal.ts`; `swapRules.ts` imports from it and keeps no copy; `paymentRules.ts` and `gasRules.ts` as in Interfaces.

- [ ] **Step 5: Engine green**, including `test/golden/*` and the swap cases of `disposal.revalued.test.ts` untouched: `npx vitest run` in `services/rules-engine`.

- [ ] **Step 6: API tests** in `valuedLotDisposals.test.ts` (no API source changes in this task; if one turns out to be needed, stop and report):

| Test | Scenario | Expected |
|---|---|---|
| ext-B B2, each of `IFRS_COST` and `GAAP_FV` | `opening(100, 1000)`; `revalue('2026-05', 9)`; lock May; `buy('2026-06', 50, 9)`; `gas('2026-06', 1, 9)` | gas `POSTED`; no exception in June; `GasFeeExpense` 9; `DigitalAssets` 1341 = Σ lots' carrying; June revalues at 9 and locks |
| gas with a gain, each basis | `opening(100, 1000)`; `revalue('2026-05', 9)`; lock May; `gas('2026-06', 1, 10)` | `GasFeeExpense` 10, `DisposalGain` credit 1, `DigitalAssets` 891 = Σ lots' carrying |
| fair value reclass, on a stored mapping that has only the swap's reclass rows (the seed) | `GAAP_FV`: May revalued at 10 and locked (adoption, no difference); June revalued at 9 and locked; `gas('2026-07', 1, 10)` | July: `UnrealizedLossCryptoPnL` credit 1, `DisposalLoss` debit 1 (reclass) and `DisposalGain` credit 1; lots' carrying = ledger |
| payment across lots, each basis | X valued at 9, May locked; June `buy(50, 9)`; `pay('2026-06', 120, 9)` | `DigitalAssets` 270; one lot left: 30 units, cost 270; no `DisposalGain`/`DisposalLoss` movement in June |
| written down and back | `IFRS_COST`: May at 8, June at 10 (both locked), `gas('2026-07', 1, 10)` | posts; `DigitalAssets` 990 = Σ lots' carrying |

- [ ] **Step 7: Mutation checks.** (a) Make `paymentRules` use `r.totalCarryingMinor` again → the cost-bases row and ext-B go red. (b) Drop the fallback to `SPOT_TRADE_SWAP` → "mapping fallback" goes red. (c) Drop `reclassLines` from gas → the fair-value reclass test goes red. Restore each.

- [ ] **Step 8: Commit** `feat(rules): gas fees and payments leave a valued lot at its carrying amount`.

---

### Task 2: What is written comes from lots read in the write

Design §5.9.

**Files:**
- Modify: `services/api/src/http/routes.ts` (the posting loop of run-rules, around the `persist` transaction)
- Test: `services/api/test/period/valuedLotDisposals.test.ts`

**Interfaces:**
- Inside the `persist` transaction, before anything is written: read `lotsForEvent(db, ev, activePolicy.doc)` again; when it differs from `preLots` (compare the serialized arrays), the event is left as `refused` leaves it — nothing written, counted as skipped, status unchanged. The next run-rules posts it from the lots as they then are. It is not an exception: `collectExceptions` evaluates on fresh lots and finds it postable.
- Applies to every event type (the read is the same for all).

- [ ] **Step 1: Failing tests**, modelled on `valuationAcrossMonths.test.ts` "the write asks again whether a lot was revalued" (`letIn` lets `executeRun` in before the nth transaction). For each basis and each of gas, payment and sale: `opening(100, 1000)`; `priceMonthEnd('2026-05', 8)`; queue the event in May; let a revaluation land before transaction n; run rules. For every n at which it lands:
  - either the event is `POSTED` and Σ lots' carrying = `DigitalAssets`,
  - or the answer is `{ posted: 0, skipped: 1 }`, the status is `AUTO`, `reasons('2026-05')` is empty, and a second run-rules posts it;
  - then `revalue('2026-05', 7)`: Σ lots' carrying = `DigitalAssets`.
  - `landings > 0`.

- [ ] **Step 2: Red** for gas, payment and sale on the bases where the landing changes the lot's valuation (the entry credits raw cost or the pre-landing carrying while the release follows the new rows).

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Green**, and the existing "the write asks again" test for moves still passes unchanged (the move is still refused until Task 3).

- [ ] **Step 5: Mutation check**: remove the comparison → Step 1 red. Restore.

- [ ] **Step 6: Commit** `fix(api): an event is written from the lots its own transaction reads`.

---

### Task 3: A transfer takes its valuation to the receiving lot

Design §3.2, §3.3(b), §5.2, §5.3, §5.4 items 1, 2, 3, 5, 6, 7, §5.6, §5.8.

**Files:**
- Modify: `services/rules-engine/src/rules/internalTransferRules.ts`, `services/rules-engine/src/domain/types.ts` (remove `REVALUED_LOT_NON_SWAP_DISPOSAL` from the code union; remove `PositionLot.valued` if nothing reads it)
- Modify: `services/api/src/store/revaluationStore.ts`, `services/api/src/http/routes.ts`, `services/api/src/http/valuedLots.ts`, `services/api/src/http/lotsForEvent.ts` (drop `valued` if removed), `services/api/src/reports/rollForward.ts`
- Test: `services/api/test/period/valuedLotTransfers.test.ts` (new); `services/api/test/period/valuationAcrossMonths.test.ts` (the describes "a revalued lot stays in its wallet…", "the write asks again…", and the move cases of "a revalued lot takes no new units": rewritten to the new behaviour; before changing one, decide whether it protects correct behaviour or encodes the old limit, and list each change with its reason in the report); `services/rules-engine/test/*` where the transfer refusal is asserted

**Interfaces** (X = source lot, Y = `${X}@${dest}`):
- `revaluationStore.ts`:
  - `VALID_REASONS` gains `'TRANSFER_IN'`.
  - Row order inside one run: `TRANSFER_IN` ranks with `DISPOSAL_RELEASE` (after the run's valuation rows); among those, by `created_at`, then `rowid`.
  - `releaseImpairment(...)` returns `{ earlierMinor: string; ownMinor: string }`: the two shares it released (`'0'` for a group it wrote nothing for). Existing callers ignore it.
  - `arriveImpairment(db, r: { entityId: string; lotId: string; fromLotId: string; periodId: string; eventId: string; qtyAfterMinor: string; earlierMinor: string; ownMinor: string; jeId: string | null; policySetVersion: string }): void` — cost bases. Writes `TRANSFER_IN` rows for `lotId` by the table in §5.3: per group, when its share is not zero or `lotId` already has live rows in that group; `delta_minor` = minus the share; `qty_minor` = `qtyAfterMinor`; the own group under the month's latest run, the earlier group under the newest earlier run among the live rows of both lots; id suffix = `eventId`.
  - `foldValuationStates`: `TRANSFER_IN` adds its delta; on the cost bases `impairment -= delta`; sets the base to its `qty_minor` (as a valuation row does). The existing release handling is not touched.
  - `pnlBuckets`: `TRANSFER_IN` counts its `pnl_delta_minor`.
  - `supersedeValuationsOfRun`: under `GAAP_FV`, `TRANSFER_IN` rows are kept, like releases.
- `routes.ts`, posting loop: a move no longer skips the release loop. For each source lot of a move: the release as for a disposal; then, cost bases → `arriveImpairment` with the shares returned and Y's units after this event's movements; `GAAP_FV` → when the release row was written, one `TRANSFER_IN` for Y with the same run, seq and basis, `delta_minor` and `pnl_delta_minor` negated, `qty_minor` = Y's units after.
- `valuedLots.ts`: the `INTERNAL_TRANSFER` refusal is deleted. `ARRIVAL_INTO_REVALUED_LOT` is not raised for the arrival of a move when every earlier arrival into that lot id was itself a move (`lot_movement.event_id` → the event's type); otherwise as today.
- `rollForward.ts`: `TRANSFER_IN` deltas of the range add to additions; they are not gains or losses (the whitelist check must accept the reason).

- [ ] **Step 1: Failing tests** in `valuedLotTransfers.test.ts`. `lots()` gives `{ units, cost, carrying, base }` per lot in FIFO order; `B` is the second wallet.

| Test | Scenario | Expected |
|---|---|---|
| each basis: the move posts and nothing reaches profit or loss | `opening(100, 1000)`; `revalue('2026-05', 9)`; lock; `move('2026-06', 30)` | lots: 70/700/630/base 70 and 30/300/270/base 30; `DigitalAssets` 900; June has no line on any P&L account; no exception |
| the loss is booked once | then `revalue('2026-06', 8)` | carrying 560 and 240; `DigitalAssets` 800; June `ImpairmentLoss` (or `UnrealizedLossCryptoPnL`) 100 |
| IFRS: the cap moves with the units | then lock June; `revalue('2026-07', 11)` | carrying 700 and 300 |
| fair value: the make-up moves with the units | `GAAP_FV`: May at 9 (adoption, −100 to retained earnings), lock; June at 8 (−100 to P&L), lock; July `move(30)`; July `sell(30, B)` | after the move `pnlBuckets`: X −70, Y −30; after the sale `UnrealizedLossCryptoPnL` balance 70; `DigitalAssets` 560 |
| rounding | `IFRS_COST`: `opening(3, 400)`; `revalue('2026-05', 100)` (worth 300, write-down 100); lock; June `move(1)`, then `move(2)` | after the first move the write-downs are 67 (X) and 33 (Y); after the second Y holds 3 units, cost 400, carrying 300; `DigitalAssets` 300 throughout |
| second arrival into a valued lot | `IFRS_COST`: May at 9, lock; June `move(30)`, `revalue(8)`, lock; July `move(20)` | lots 50/500/400/base 50 and 50/500/400/base 50; then `sell('2026-07', 40, B)`: Y is 10 units, base 10, carrying 80; `DigitalAssets` 480 |
| the receiving lot was valued by a later run than the source (earlier group) | `IFRS_COST`: May at 9, lock; June `move(30)`; `revalue('2026-06', 9)` (writes no row); by hand (`insertValuation`) give Y an `IMPAIR` row of −1, qty 30 units, under June's run; lock June; `move('2026-07', 20)`; `sell('2026-07', 40, B)` | no throw on the next read of the lots; Y is 10 units, base 10 |
| the receiving lot was valued by the month's run and the source was not (own group, zero share) | as above up to the hand-made row, then, still in June: `move('2026-06', 20)`; `sell('2026-06', 40, B)` | no throw; Y is 10 units, base 10 |
| spanning a valued and an unvalued lot | each basis: May at 9, lock; `buy('2026-06', 50, 9)`; `move('2026-06', 120)` | B holds two lots: 100/1000/900 and 20/180/180; A holds 30/270/270; `DigitalAssets` 1350 |
| written down and back, then moved | `IFRS_COST`: May at 8, June at 10 (both locked); `move('2026-07', 30)`; `revalue('2026-07', 9)` | the move posts; carrying 700 and 300, then 630 and 270 |
| the receiving lot counts as valued for a change of standard | `IFRS_COST`: May at 9, lock; `move('2026-06', 100)`; PATCH the policy to `GAAP_FV` | refused as the existing case with the units still in X is (same status and code) |
| to oneself | `counterparty` = the source wallet, twice | both post; totals unchanged |
| back and forth | A→B 30, month end at 8, B→A 30, month end at 7, A→B 30 | Σ carrying = `DigitalAssets` after each step; one P&L line per month end, none from the moves |
| an unrelated lot of the same name | opening lots with event ids `e1` (wallet A) and `e1@0xw2` (wallet B), both valued in May; move `OPEN-e1` to B in June | not posted; reason `ARRIVAL_INTO_REVALUED_LOT` |
| other arrivals still refused | the existing receipt, swap, rebate and opening cases of "a revalued lot takes no new units" | unchanged |
| delivered twice, and a failing write | the same move event ingested twice; and a posting made to throw after the valuation rows | one `TRANSFER_IN` set; after the failure no `TRANSFER_IN` row and no movement |
| roll-forward | `GAAP_FV`, a move inside June between two locked month ends | June row: additions − disposals unchanged by the move; `identityOk` |

For the rounding row choose the opening cost and price so that the write-down on 3 units is 100, and state the figures in the test.

- [ ] **Step 2: Red** (`REVALUED_LOT_NON_SWAP_DISPOSAL`).

- [ ] **Step 3: Implement** engine, store, loop, refusal, roll-forward as in Interfaces. Before it, `git grep -n lot_valuation -- 'services/*/src'`: the report lists every reader found and what was decided for it (design §5.4 items 5 and 9).

- [ ] **Step 4: Rewrite the existing tests** named under Files. The race test for moves takes the Task 2 form (posted on fresh lots, or skipped and posted by the next run).

- [ ] **Step 5: Green**: `npx vitest run` in `services/rules-engine`; in `services/api` `npx vitest related --run --pool=forks src/store/revaluationStore.ts src/http/routes.ts src/http/valuedLots.ts src/http/lotsForEvent.ts src/reports/rollForward.ts`; root `npm run typecheck`.

- [ ] **Step 6: Mutation checks.** (a) `TRANSFER_IN` adds its quantity instead of setting it → "the move posts" (base 60) red. (b) File the earlier row under X's newest run only → "valued by a later run than the source" red. (c) Skip the zero-share row when Y has live rows in the group → "valued by the month's run and the source was not" red. (d) Drop `pnl_delta_minor` from the fair-value row → "the make-up moves" red. (e) Drop the provenance check → "an unrelated lot" red. (f) Count `TRANSFER_IN` as a gain in the roll-forward → roll-forward red. Restore each.

- [ ] **Step 7: Commit** `feat: an own-wallet move takes its valuation to the receiving lot`.

---

### Task 4: Running the month again after a transfer

Design §5.4 item 4, §5.7, §7 items 2, 4, 5, 8.

**Files:**
- Modify: `services/api/src/store/revaluationStore.ts`, `services/api/src/revaluation/orchestrate.ts`
- Test: `services/api/test/period/valuedLotTransfers.test.ts`

**Interfaces:**
- `valuedLotIdsOfRun(db, entityId, runId, through: string): string[]` — also the lots holding a `TRANSFER_IN` row of the run on a cost basis with `period_id <= through`. The caller in `orchestrate.ts` passes the run's month.
- `periodValuationRowsOfRun(...)` — on the cost bases also returns, per lot, its `TRANSFER_IN` rows of the run with `period_id <= through`, as reason `IMPAIR` when the delta is negative and `REVERSE` when positive, less what that lot released of this run since. `GAAP_FV` rows are not returned (a second reversal, and `bookedNothing` would fail).

- [ ] **Step 1: Failing tests.**

| Test | Scenario | Expected |
|---|---|---|
| R1, `IFRS_COST` and `GAAP_COST` | May at 9, lock; `revalue('2026-06', 8)`; `move('2026-06', 30)`; revalue June again | `DigitalAssets` 800 = Σ carrying (560 + 240); bases 70 and 30 before and after the rerun; June net `ImpairmentLoss` 100 |
| R1 with the whole lot moved | same, `move(100)` | `DigitalAssets` 800; one lot, 100/1000/800 |
| R2, `GAAP_FV` | May at 10, lock; `revalue('2026-06', 12)`; `move(30)`; revalue June at 11 | `DigitalAssets` 1100 = 770 + 330; `UnrealizedGainCryptoPnL` net of loss = 100; roll-forward June `identityOk`, gains 130, losses 30 |
| R2 with the whole lot moved | same, `move(100)`, rerun at 11 | `DigitalAssets` 1100; no reversal entry for the run; one lot carried at 1100 |
| rerun leaves the earlier group to carry the base | `GAAP_COST`: give Y (30 units, moved in May) one live `IMPAIR` row of −1 under May's run by hand, lock; `revalue('2026-06', 9)`; `move('2026-06', 20)`; price June at 10 and revalue again; `sell('2026-06', 40, B)` | no throw; Y 10 units, base 10 |
| adoption month | `GAAP_FV`: `revalue('2026-05', 9)` (transition), `move('2026-05', 30)`, revalue May again at 9 | one transition entry in all; retained earnings −100; `pnlBuckets` 0 for both lots; a later sale of Y books no reclass line |
| change of standard, then a move | the existing "after a change within the month…" case with a move and with a gas fee | 409 `REVAL_STALE`; after the rerun both post |
| an earlier month's preview | May locked with a write-down; `GET /entities/:id/revaluation/preview?periodId=2026-05` before and after a June move | the two answers are equal |

- [ ] **Step 2: Red** (R1: the rerun reverses 70, `DigitalAssets` 770). The fair-value rows, the adoption month and the preview row may already be green: they pin what Task 3 built and what this task must not break; the preview row's red is Step 5(c).

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Green**: `npx vitest related --run --pool=forks src/store/revaluationStore.ts src/revaluation/orchestrate.ts` in `services/api`; root `npm run typecheck`.

- [ ] **Step 5: Mutation checks.** (a) Leave `TRANSFER_IN` out of `periodValuationRowsOfRun` → R1 red. (b) Leave it out of `valuedLotIdsOfRun` → "R1 with the whole lot moved" red. (c) Drop the `through` filter → "an earlier month's preview" red. (d) Return `GAAP_FV` `TRANSFER_IN` rows → R2 red. Restore each.

- [ ] **Step 6: Commit** `fix(api): a rerun reverses the share of the run a transfer moved`.

---

### Task 5: The monkey proves the three events post; documents

Design §8 items 11 and 13, §10.

**Files:**
- Modify: `services/api/test/monkey.periods.test.ts`
- Modify: `docs/superpowers/specs/2026-12-25-period-model-1c-design.md` (§14: one dated line pointing to the B2 design, superseding the two 2026-12-25 lines on refused moves for the cases B2 lifts; original text kept)
- Modify: `rules-engine-notes.md` only if it describes the refusal (grep first)

**Interfaces:**
- After each run-rules of the monkey, count the events it posted that drew on a valued lot: an event with a `lot_valuation` row whose id ends in the event's id (`DISPOSAL_RELEASE` or `TRANSFER_IN`), by kind. Counters `valued gas`, `valued payment`, `valued move`.
- At the end of the whole suite (all bases and seeds together): each of the three counters > 0. A run in which no exception ever carried the reason is not evidence; these counters are.

- [ ] **Step 1: Add the counters and the closing assertion**; run the monkey: `npx vitest run --pool=forks test/monkey.periods.test.ts` in `services/api`. Its existing per-step checks (lots = ledger, roll-forward, locks) must hold with the three events now posting; a failure here is a defect in Tasks 1–4, to be fixed there with a test of its own, not relaxed in the monkey.

- [ ] **Step 2: Mutation check**: restore the engine refusal for moves locally → `valued move` stays 0 and the assertion is red. Restore.

- [ ] **Step 3: Documents.**

- [ ] **Step 4: Commit** `test(api): the monkey posts gas, payments and moves from valued lots`.

---

## Closing

1. Full suites, in the background, numbers reported: `services/api` `npx vitest run --pool=forks`; `services/rules-engine`, `services/snapshot-svc`, `services/anchor-svc`, `web` `npx vitest run`; root `npm run typecheck`; `web` build; e2e (not more red than at `60d5595`: 35 pass, 4 known red, 1 skip).
2. `security-review` on the B2 delta.
3. External round on the B2 delta (`8e7213c..HEAD`, code only: no design, no plan, no earlier findings); project-rules round (no Move change).
4. Fixes, scoped re-review; `final/dual-review.md` of the 1c ledger updated with the B2 verdict; `tasks/observations.md` "1c Task 5（待你裁決，優先）" marked handled by B2.
5. Ask the user before merge and push.
