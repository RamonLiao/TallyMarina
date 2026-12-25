# Reopen Separation of Duties Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reopening a locked period takes a signed request and a separate signed approval; in a company with two or more members the server refuses the requester's own approval.

**Architecture:** A new `reopen_request` table holds every request. One store module applies the rule inside one synchronous SQLite transaction and is the only caller of `reopenPeriod`. A new route file exposes list, request, approve and close; the old one-call route is deleted. The web Close workspace shows what the server says the viewer may do.

**Tech Stack:** TypeScript, Fastify, better-sqlite3, vitest, React, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-24-reopen-sod-design.md`

## Global Constraints

- People are compared by `account_id`, never by email or wallet address.
- `separation` values: exactly `SEPARATED` or `SINGLE_MEMBER`; NULL on rows older than this change, never back-filled.
- Request statuses: exactly `OPEN`, `APPROVED`, `WITHDRAWN`, `DECLINED`.
- Error codes: `REOPEN_REQUEST_EXISTS`, `REOPEN_REQUEST_NOT_FOUND`, `REOPEN_REQUEST_CLOSED`, `REOPEN_NEEDS_OTHER_MEMBER`, plus existing `VALIDATION`, `PERIOD_ID_REQUIRED`, `ILLEGAL_TRANSITION`.
- `affectedAmountEstimate` is at most 64 characters; the restatement reason at most 512.
- Every signed handler calls `commitActionSignature(db, req)` inside its own write transaction.
- New code takes the time from `auth.now()`; tests that lock through the store pass `now: app._auth.now()` so lock and membership times share a clock.
- UI copy is English. Exact strings: `Reopen…`, `Request reopen`, `Approve & reopen`, `Decline`, `Withdraw request`, `Waiting for another member to approve.`, `Single member, not separated`, `Separated`, `Members removed since the lock:`.
- No new dependency. No Move change. Stage named files only; never `git add -A`. No assistant attribution in commits.
- Run api tests with `--pool=forks` (the default pool exits 139 at random). Implementers run affected tests only.

## Review Focus

1. The approver is removed from the company while their signature is being verified: refused, nothing changes. (Task 2)
2. The period is locked, reopened and locked again: the removed-members list covers only the current lock. (Task 2)
3. A stale screen approves a request that was withdrawn and re-sent with other content: 409, the new request is untouched. (Task 3)
4. The requests endpoint fails: the screen shows the error, not an offer to file a new request. (Task 4)
5. The restatement reason contains markup or a 512-character unbroken string: shown as text, no page overflow. (Task 4)

## File Structure

| File | Responsibility |
|---|---|
| `services/api/src/periodLock/separation.ts` (new) | the pure rule |
| `services/api/src/periodLock/reopenRequests.ts` (new) | request rows and their transitions |
| `services/api/src/http/reopenRoutes.ts` (new) | HTTP shape, validation, signing |
| `services/api/src/http/body.ts` (new) | `optStr`, moved from `routes.ts` so both route files use it |
| `web/src/workspaces/close/ReopenSection.tsx` (new) | picks form, open request or history |
| `web/src/workspaces/close/ReopenDialog.tsx` | request form only |
| `web/src/data/useReopenRequests.ts` (new) | reads requests for one company and period |

---

### Task 1: Schema and the rule

**Files:**
- Create: `services/api/src/periodLock/separation.ts`
- Modify: `services/api/src/store/schema.sql`, `services/api/src/store/db.ts` (`MIGRATIONS`), `services/api/src/periodLock/store.ts`, `services/api/src/store/snapshotStore.ts`, `services/api/src/store/sqliteSnapshotRepo.ts`, `services/api/src/http/routes.ts:1513-1524` (restatement provenance)
- Test: `services/api/test/periodLock/separation.test.ts` (new), `services/api/test/db.reopenRequest.test.ts` (new), `services/api/test/sqliteSnapshotRepo.test.ts`, `services/api/test/periodLock/store.test.ts`

**Interfaces:**
- Produces:
  - `tasks/spec.md` rev6, written before any code (design §10)
  - `type Separation = 'SEPARATED' | 'SINGLE_MEMBER'`
  - `judgeSeparation(a: { requesterAccountId: string; approverAccountId: string; memberCount: number }): Separation | null` (null means refuse)
  - `PeriodLockRow` gains `reopenSeparation: Separation | null; reopenRequestId: string | null`
  - `reopenPeriod(db, a)` gains required `separation: Separation; reopenRequestId: string`
  - `SnapshotRow` gains `restatementSeparation: Separation | null; restatementRequestId: string | null` (optional in `insertSnapshot`'s input)
  - `RestatementProvenance` gains optional `separation?: Separation | null; requestId?: string | null`

- [ ] **Step 0 (controller, once the user approves): write rev6 into `tasks/spec.md`** — the N2 change, new goal G18 and the revision entry, from design §10.

- [ ] **Step 1: Write the failing rule test**

```ts
it.each([
  ['a', 'b', 2, 'SEPARATED'], ['a', 'b', 1, 'SEPARATED'], // requester has left
  ['a', 'a', 1, 'SINGLE_MEMBER'], ['a', 'a', 2, null], ['a', 'a', 3, null],
  ['a', 'a', 0, null], // never happens; must not fall open
] as const)('requester %s, approver %s, %i member(s) -> %s', (r, p, n, want) => {
  expect(judgeSeparation({ requesterAccountId: r, approverAccountId: p, memberCount: n })).toBe(want);
});
```

- [ ] **Step 2: Write the failing schema tests** in `db.reopenRequest.test.ts`:
  - `two OPEN requests for one company and period are refused by the database`; the same pair with the first `DECLINED` is accepted.
  - `an existing database keeps its rows`: on a file DB, drop the four new columns with `ALTER TABLE … DROP COLUMN`, insert a `period_lock` row with `requested_by = approved_by = 'a@x.test'`, close, `openDb` again; expect that row's old columns unchanged and `reopen_separation`, `reopen_request_id` NULL. Open a third time; no throw.
  - In `sqliteSnapshotRepo.test.ts`: provenance with `separation: 'SINGLE_MEMBER', requestId: 'ror_1'` is stored on seq 2 and is NULL on seq 1.

- [ ] **Step 3: Run and see them fail**

Run: `cd services/api && npx vitest run --pool=forks test/periodLock/separation.test.ts test/db.reopenRequest.test.ts test/sqliteSnapshotRepo.test.ts`
Expected: FAIL (module and columns missing)

- [ ] **Step 4: Implement.** Schema for fresh databases:

```sql
CREATE TABLE IF NOT EXISTS reopen_request (
  id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entities(id), period_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN','APPROVED','WITHDRAWN','DECLINED')),
  reason_code TEXT NOT NULL, restatement_reason TEXT NOT NULL, affected_amount_estimate TEXT,
  requested_by_account TEXT NOT NULL REFERENCES account(id), requested_by TEXT NOT NULL, requested_at INTEGER NOT NULL,
  decided_by_account TEXT REFERENCES account(id), decided_by TEXT, decided_at INTEGER,
  separation TEXT CHECK (separation IN ('SEPARATED','SINGLE_MEMBER')), members_removed_json TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS reopen_request_open ON reopen_request(entity_id, period_id) WHERE status = 'OPEN';
```

  Add `reopen_separation TEXT, reopen_request_id TEXT` to `period_lock` and `restatement_separation TEXT, restatement_request_id TEXT` to `snapshots`, in both `schema.sql` and `MIGRATIONS`. The snapshot route passes `lock.reopenSeparation` and `lock.reopenRequestId` into the provenance. The old `/period/reopen` handler must still compile until Task 3: pass `separation: 'SINGLE_MEMBER', reopenRequestId: 'legacy-route'` there with a comment that Task 3 deletes it.

- [ ] **Step 5: Run the Step 3 command plus `test/periodLock/store.test.ts test/freeze.restate.test.ts`, then `npx tsc --noEmit`**
Expected: all pass, 0 type errors

- [ ] **Step 6: Commit** — `feat(api): reopen_request table and the separation rule`

---

### Task 2: Request store

**Files:**
- Create: `services/api/src/periodLock/reopenRequests.ts`
- Test: `services/api/test/periodLock/reopenRequests.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:

```ts
export type ReopenRequestStatus = 'OPEN' | 'APPROVED' | 'WITHDRAWN' | 'DECLINED';
export interface ReopenRequestRow {
  id: string; entityId: string; periodId: string; status: ReopenRequestStatus;
  reasonCode: ReopenReasonCode; restatementReason: string; affectedAmountEstimate: string | null;
  requestedByAccount: string; requestedBy: string; requestedAt: number;
  decidedByAccount: string | null; decidedBy: string | null; decidedAt: number | null;
  separation: Separation | null; membersRemovedSinceLock: string[] | null; // null unless APPROVED
}
export interface Actor { accountId: string; email: string }
export function createReopenRequest(db: Db, a: { entityId: string; periodId: string; reasonCode: ReopenReasonCode; restatementReason: string; affectedAmountEstimate: string | null; actor: Actor; now: number }): ReopenRequestRow;
export function approveReopenRequest(db: Db, a: { entityId: string; requestId: string; actor: Actor; now: number }): { request: ReopenRequestRow; lock: PeriodLockRow };
export function closeReopenRequest(db: Db, a: { entityId: string; requestId: string; actor: Actor; now: number }): ReopenRequestRow;
export function listReopenRequests(db: Db, entityId: string, periodId: string): ReopenRequestRow[]; // newest first
export function countMembers(db: Db, entityId: string): number;
```

  Ids are `ror_` + 16 hex characters. Each writer is one `db.transaction` and throws `ApiError` with the codes above. A non-member actor gets `entityNotFound(entityId)`.

- [ ] **Step 1: Write the failing tests** (in-memory DB, two accounts, `addMember`, `lockPeriod`), one `it` each:
  - two members, own approval → `REOPEN_NEEDS_OTHER_MEMBER`; period `LOCKED`, request `OPEN`, `reopenCount` 0
  - two members, other approves → `SEPARATED`; period `OPEN`, `reopenCount` 1, lock has requester, approver, separation and request id
  - one member, own approval → `SINGLE_MEMBER`, `membersRemovedSinceLock` `[]`
  - one member requests, a second joins → own approval refused; the second member's succeeds
  - one member with an open invitation still counts as one
  - B removed after the lock, A approves alone → `SINGLE_MEMBER`, list `['b@x.test']`
  - B removed **before** the lock → list `[]`; B removed under lock 1, period reopened and locked again → list `[]` for the second approval (Review Focus 2)
  - requester removed, other member approves → `SEPARATED`, list contains the requester
  - approver not a member when the store runs → 404, nothing changed (Review Focus 1)
  - period `OPEN` → create throws `ILLEGAL_TRANSITION`; second create while one is open → `REOPEN_REQUEST_EXISTS`
  - close by requester → `WITHDRAWN`; by another member → `DECLINED`; both have `membersRemovedSinceLock` null, leave the period `LOCKED` and allow a new request
  - approve or close on a decided request → `REOPEN_REQUEST_CLOSED`, `reopenCount` unchanged
  - another company's request id → `REOPEN_REQUEST_NOT_FOUND`, the same message shape as an unknown id
  - two full cycles → `listReopenRequests` returns both, newest first

- [ ] **Step 2: Run** `npx vitest run --pool=forks test/periodLock/reopenRequests.test.ts` — Expected: FAIL, module missing

- [ ] **Step 3: Implement.** Approval order inside the transaction: load by `id AND entity_id` → status `OPEN` → actor `isMember` → `judgeSeparation` with `countMembers` → read `locked_at` and the removed list → `UPDATE … WHERE id=? AND status='OPEN'` (must change 1 row) → `reopenPeriod`. Removed list: `membership_log` with `action IN ('remove','leave') AND at >= new Date(lockedAt).toISOString()`, ordered by `id`, de-duplicated. `reopenPeriod`'s `ILLEGAL_TRANSITION` error becomes `ApiError(409, 'ILLEGAL_TRANSITION')`.

- [ ] **Step 4: Run Step 2 again, `npx tsc --noEmit`** — Expected: pass, 0

- [ ] **Step 5: Mutation check.** Change `judgeSeparation`'s limit from 1 to 2, then drop the `isMember` check; each must turn at least one test red. Restore both. Record the red test names in the task report.

- [ ] **Step 6: Commit** — `feat(api): reopen requests, approved by another member or marked single-member`

---

### Task 3: Routes, and removal of the old one

**Files:**
- Create: `services/api/src/http/reopenRoutes.ts`, `services/api/src/http/body.ts`, `services/api/test/helpers/reopen.ts`
- Modify: `services/api/src/http/routes.ts` (move `optStr`, delete `/period/reopen` and its imports, correct the `periodTarget` comment, register the new routes beside `registerTenancyRoutes`), `services/api/scripts/scenarios/s4-cockpit.ts`
- Test: `services/api/test/reopen.routes.test.ts` (new); migrate `services/api/test/`: `actor.fromSession`, `freeze.restate`, `monkey.h2`, `monkey.tenancy`, `monkey.identity`, `monkey.signedActions`, `actionSignature`, `periodLock/routes.periodLock`, `periodLock/monkey.periodLock`

**Interfaces:**
- Consumes: Task 2.
- Produces:
  - `registerReopenRoutes(app: FastifyInstance, deps: { db: Db; auth: AuthDeps }): void`
  - Wire row `ReopenRequestDTO`: `ReopenRequestRow` without `entityId`, `requestedByAccount`, `decidedByAccount`
  - GET → `{ requests: ReopenRequestDTO[]; viewer: { isRequester: boolean; approvalWouldBe: Separation | null } }`; `false` and `null` when no request is open; `approvalWouldBe` is `judgeSeparation`'s answer for the viewer
  - request 201 → `{ request }`; approve 200 → `{ request, lock }`; close 200 → `{ request }`
  - test helper `reopenPeriodViaRequest(app, entityId, body)`: default session requests then approves; returns the first response that is not 2xx, else the approve response

- [ ] **Step 1: Write the failing route tests** with `buildTestApp`, `loginAs`, `addTestMember`, `signedInject`; lock with `lockPeriod(app._db, { …, now: app._auth.now() })`:
  - acceptance A1, A2, A3, A4 over HTTP. A1 also asserts the refused approval left no `period.reopen.approve` row in `action_signature` and its nonce unconsumed; the success leaves one request and one approve row with different `account_id`
  - A4 removes the member through `DELETE /entities/:id/members/:accountId`
  - A5: old route answers 404 for a member, with and without `x-action-prepare`
  - request validation, each 400 **and each asserting the message names the field**, with every other field valid: missing, empty and non-string `periodId`; empty reason; 513-character reason; unknown `reasonCode`; non-string and 65-character `affectedAmountEstimate`
  - a prepare with a missing or non-string `periodId` → 400 and no new `auth_challenge` row
  - GET with `periodId` absent → 400 `PERIOD_ID_REQUIRED`; repeated (`?periodId=a&periodId=b`) → 400 `VALIDATION`
  - a forged body `{ requestedBy, approvedBy, separation: 'SEPARATED' }` on approve changes nothing in what is stored
  - a request signature sent to approve, and an approval signature for request 1 sent to request 2 → 400 `ACTION_CHALLENGE_MISMATCH`
  - withdraw and re-send; approving the old id → 409 `REOPEN_REQUEST_CLOSED`, new request still `OPEN` (Review Focus 3)
  - three members, A requests: `Promise.all` of B and C approving, then of B approving while C declines. Exactly one 200; the loser is 409 `REOPEN_REQUEST_CLOSED` (not `REOPEN_NEEDS_OTHER_MEMBER`); `reopenCount` ≤ 1
  - another company's request id and an unknown id give the same status and code; a non-member gets 404 on all four routes
  - GET: `viewer` for requester, other member, single member, with no open request, and for a sole remaining member after the requester left (`SEPARATED`, not `SINGLE_MEMBER`); no response contains an `acc_` id
  - A6: `restatement_separation` and `restatement_request_id` on snapshot seq 2 equal the approved request
  - source scan (pattern of `ingest.noBypass.test.ts`): `reopenPeriod(` occurs only in `periodLock/store.ts` and `periodLock/reopenRequests.ts`; `UPDATE period_lock` and `INTO period_lock` only in `periodLock/store.ts`

- [ ] **Step 2: Run** `npx vitest run --pool=forks test/reopen.routes.test.ts` — Expected: FAIL

- [ ] **Step 3: Implement.** Handlers validate, then run the store call and `commitActionSignature` in one `db.transaction`. `reopen_request:<id>` is built from the same `requestId` param the handler uses. Write the request route's own target function here: it throws 400 `VALIDATION` for a missing, empty or non-string `periodId`. Do not reuse `periodTarget` (it falls back to `DEFAULT_PERIOD` and importing it would be circular). The 512 limit and reason-code check keep their current messages.

- [ ] **Step 4: Migrate the old tests.** Keep each test's intent; change the call, not the assertion's meaning. **Every migrated payload carries `periodId`**; without it the new route answers 400 for that alone and the old validation tests pass while testing nothing:
  - `monkey.periodLock` M1 keeps expecting 409 `ILLEGAL_TRANSITION`; M3 files the request first, then races lock against approve
  - reopen used as setup (`freeze.restate`, `monkey.h2`, `monkey.periodLock` M5) → the helper
  - `actor.fromSession:195-200` → two accounts; stored actors are the two real emails, not the forged ones
  - signed-action case tables → one entry per new action, targets `period:<P>` and `reopen_request:<id>`. For approve and close, create the request with `createReopenRequest(db, …)` as `TEST_ACCOUNT_ID`: these tests assert exactly one `action_signature` row
  - `monkey.signedActions:567-585` (hostile `periodId`) → a request does not change period status, so on success compare `reopen_request.period_id` with the signed target
  - `monkey.signedActions:610` (no `periodId` falls to the default) → now 400 with nothing changed; note the reversed behaviour in the test comment
  - route tables in `monkey.tenancy`, `monkey.identity` → the new URLs
  - `s4-cockpit.ts` → request + approve, and an assertion of the single-member mark. Its first two rejections assert 400 `VALIDATION`, not `>= 400`. Its light list is outdated (6 lights; there are 7, `revaluation` replaced `pricing`) and stops the script before it reaches the reopen; correct the list and get `npx tsx scripts/scenarios/index.ts` to run S4 to the end. If something else outdated stops it, report what and where instead of widening the change.

- [ ] **Step 5: Run the new file, all nine migrated files and `npx tsc --noEmit`**
Expected: all pass, 0. `grep -rnE "period/reopen([^-]|$)" src test scripts` lists only the A5 test.

- [ ] **Step 6: Mutation check.** Look up `requestId` without `entity_id`; remove `commitActionSignature` from approve; remove the 512 limit; remove the reason-code check. Each must turn a test red. Restore.

- [ ] **Step 7: Commit** — `feat(api)!: reopening a period takes a request and a separate approval; the one-call route is gone`

---

### Task 4: Close workspace

**Files:**
- Create: `web/src/workspaces/close/ReopenSection.tsx`, `web/src/workspaces/close/ReopenSection.test.tsx`, `web/src/data/useReopenRequests.ts`, `web/src/data/useReopenRequests.test.tsx`
- Modify: `web/src/workspaces/close/ReopenDialog.tsx`, `ReopenDialog.test.tsx`, `CloseCockpit.tsx`, `close.css`, `web/src/api/types.ts`, `web/src/api/endpoints.ts`, `web/src/api/client.ts` (`APPROVAL_MESSAGES`), `web/src/api/signedEndpoints.test.ts`

**Interfaces:**
- Consumes: Task 3's wire shapes.
- Produces:
  - `getReopenRequests(entityId, periodId): Promise<ReopenRequestsResponse>`, `requestReopen(entityId, body)`, `approveReopen(entityId, requestId)`, `closeReopen(entityId, requestId)`; `reopenPeriod` is deleted
  - `useReopenRequests(entityId: string, periodId: string): { data?: ReopenRequestsResponse; loading: boolean; error?: string; refetch: () => Promise<void> }`, with the same generation and render-time gate as `useCloseCockpit`
  - `<ReopenSection entityId periodId status reopenCount onChanged />`

- [ ] **Step 1 (controller, before dispatching this task): design gate.** Run the `frontend-design-rule` process on design §7: draft, then an independent review. Attach the final draft to the implementer's prompt. **Where that final design and this task differ, the design wins.** It adds a `SignConfirm` step to approve, decline and withdraw.

- [ ] **Step 2: Write the failing tests**
  - LOCKED, no request: `Reopen…` opens the dialog named `Reopen period`; `Request reopen` is disabled until a reason is typed; submitting posts the shown `periodId` and calls no approve endpoint
  - requester with `approvalWouldBe: null`: waiting text and `Withdraw request`; no `Approve & reopen`, no `Reopen…`
  - other member: `Approve & reopen` and `Decline`; each of approve, decline and withdraw sends nothing until `SignConfirm` is confirmed, then calls the shown request's id and `onChanged`; Cancel sends nothing
  - the shown request changes while the confirm box is open: the box closes and nothing is sent
  - a re-read fails with older data on screen: alert shown, no action buttons
  - an open request puts a `Reopen requested` button in the period ribbon
  - `approvalWouldBe: 'SINGLE_MEMBER'`: the warning with `Single member, not separated` appears **before** approving; sole remaining member who is not the requester (`'SEPARATED'`): no warning, buttons `Approve & reopen` and `Decline`
  - history: one row per decided request; `SINGLE_MEMBER` shows the mark and never `Separated`; removed emails are listed; `reopenCount` greater than the approved requests shows `Earlier reopens were recorded before approvals were tracked.`
  - read failure: `role="alert"` with the error; no `Reopen…` (Review Focus 4); while loading, no `Reopen…` either
  - reason `<img src=x onerror=alert(1)>` renders as text; no `img` element (Review Focus 5)
  - approve answering `REOPEN_NEEDS_OTHER_MEMBER` or `REOPEN_REQUEST_CLOSED`: message shown and requests re-read
  - window focus re-reads requests and the cockpit, but not while the dialog is open or a request is in flight (typed text survives)
  - hook: a late answer for the previous period is never exposed
  - keep the existing `NO_SIGNER` and cancelled-signature cases, now for both request and approve

- [ ] **Step 3: Run** `cd web && npx vitest run src/workspaces/close src/data/useReopenRequests.test.tsx src/api` — Expected: FAIL

- [ ] **Step 4: Implement.** `CloseCockpit` mounts `ReopenSection` only when `status === 'LOCKED' || reopenCount > 0`, so an untouched period makes no extra request. Remove the "Separation of duties is not enforced" ribbon. Messages: `REOPEN_NEEDS_OTHER_MEMBER` → `Another member has to approve this request.`; `REOPEN_REQUEST_CLOSED` → `This request was already decided.`; `REOPEN_REQUEST_EXISTS` → `A reopen request for this period is already open.` Reason and estimate use `overflow-wrap: anywhere`.

- [ ] **Step 5: Run Step 3 again plus `npx tsc --noEmit`** — Expected: pass, 0

- [ ] **Step 6: Commit** — `feat(web): request and approve a reopen as two people; single-member approvals are marked`

---

### Task 5: Browser walk-through, documents, final checks

**Files:**
- Create: `web/e2e/s9-reopen-sod.spec.ts`
- Modify: `web/e2e/rwd.spec.ts` (one more state), `tasks/notes.md`, `tasks/progress.md` (git-ignored: update, do not stage), `docs/superpowers/specs/2026-06-25-e2e-scenarios-design.md` (correction note at lines 37 and 43)

- [ ] **Step 1: Write `s9-reopen-sod.spec.ts`** using `fixtures/auth` and the company, invite and lock steps of `s8-signers-anchor.spec.ts`:
  - `two people`: A locks and requests; A sees the waiting text and no approve button; B signs in, sees A's reason, presses `Approve & reopen`, then `Sign and approve`; both screens show `OPEN` and `Separated`. Match with `{ exact: true }` and assert zero matches for `not separated` (the default match is a case-insensitive substring and would accept the wrong mark). A's page is re-read by dispatching `focus` on `window`
  - `one person`: request, warning visible, approve and confirm; history shows `Single member, not separated`
- [ ] **Step 2: Add the open-request state to `rwd.spec.ts`** as `close-reopen-request`, with a 512-character unbroken reason, at the widths it already checks. Withdraw afterwards so the rest of that test still finds a locked period.
- [ ] **Step 3: Run** `cd web && npx playwright test --config playwright.local.config.ts s9-reopen-sod rwd` (the local config points at the Chromium installed on this machine; it stays untracked) — Expected: all pass. Look at the screenshots at 375, 768 and 1280 before saying the screen is right.
- [ ] **Step 4: Update the documents** listed above. `tasks/notes.md` gets the decisions with their reasons.
- [ ] **Step 5: Commit** — `test(e2e): two-person and single-member reopen; docs`
- [ ] **Step 6: Final review.** Run `security-review`, then `dual-review`; Round 1 runs the full suites once in the background: `npx vitest run --pool=forks` in `services/api`; `npx vitest run` in `web` and in the rules-engine package; root `npm run typecheck`; `web` build; full Playwright. Expected: no new failure against the merge baseline (api 1879, web 1204, e2e 29 passed / 4 known failures).
- [ ] **Step 7: Give the user** the status table, the screenshots, and the choice to merge. Do not merge or push without their word.
