# Joined After the Lock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An approved reopen names its requester or approver when that person joined the company after the period was locked.

**Architecture:** The approval transaction already reads departures from `membership_log`; it reads joins the same way and stores them on the request. The list route computes the same list for the viewer, so the confirmation box can say it before signing.

**Tech Stack:** TypeScript, Fastify, better-sqlite3, vitest, React, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-24-reopen-sod-design.md` §12

## Global Constraints

- Disclosure only: `judgeSeparation` and every status code stay as they are.
- Only the request's requester and approver are ever listed.
- `null` = not recorded; `[]` = checked, nobody. Old rows are never back-filled.
- The list is computed by the server inside the approval transaction, from the current lock's `locked_at`, inclusive.
- Copy: `Joined after the lock: a@x.test, b@x.test` (history); `The record will show who joined after the lock: b@x.test.` (approve confirmation only).
- No account id reaches the browser.
- API tests run with `--pool=forks`. Stage files by name only.

## Review Focus

- The second account is the requester, not the approver: still listed (Task 1).
- The requester left before the approval: still listed (Task 1).
- A join under an earlier lock of the same period: not listed (Task 1).
- A database that already has `reopen_request` without the column: opens, rows kept (Task 1).
- An approval from before this change (`null`): the history shows no line (Task 2).

---

### Task 1: Record and return the joins

**Files:**
- Modify: `services/api/src/store/schema.sql` (`reopen_request`: `members_joined_json TEXT`)
- Modify: `services/api/src/store/db.ts` (append to `MIGRATIONS`: `ALTER TABLE reopen_request ADD COLUMN members_joined_json TEXT`)
- Modify: `services/api/src/periodLock/reopenRequests.ts`, `services/api/src/http/reopenRoutes.ts`
- Test: `services/api/test/periodLock/reopenRequests.test.ts`, `services/api/test/reopen.routes.test.ts`, `services/api/test/db.reopenRequest.test.ts`

**Interfaces:**
- Produces: `ReopenRequestRow.membersJoinedSinceLock: string[] | null` (also in the DTO).
- Produces: `joinedSinceLock(db: Db, req: ReopenRequestRow, approverEmail: string): string[]`, exported from `reopenRequests.ts`; reads the current lock itself.
- Produces: GET `viewer.joinedSinceLock: string[]`; `[]` when no request is open.

- [ ] **Step 1: Write the failing store tests.** Joins go through `createInvitation` + `acceptInvitationsForEmail`, because the bare `addMember` helper writes no log. Lock at 1000 unless stated.

| Test name | Setup | `membersJoinedSinceLock` |
|---|---|---|
| an approver who joined after the lock is named | B accepts at 1500, A asks, B approves | `['b@x.test']`, `separation: 'SEPARATED'` |
| a requester who joined after the lock is named | B accepts at 1500, B asks, A approves | `['b@x.test']` |
| a requester who joined and left before the approval is named | as above, B removed at 2500 | `['b@x.test']`; `membersRemovedSinceLock: ['b@x.test']` |
| a join in the lock's own millisecond counts | B accepts at 1000 | `['b@x.test']` |
| someone who left and came back is named once | B member before; removed 1200, accepts 1300; removed 1400, accepts 1500; approves | `['b@x.test']` |
| members from before the lock are not named | B accepts at 500, approves | `[]` |
| a newcomer who took no part is not named | C accepts at 1500; A asks, B (from before) approves | `[]` |
| a join in another company is not named | B accepts in `e2` at 1500, member of `e1` from before | `[]` |
| a join under an earlier lock is not named | B accepts 1500, reopened 3000, locked 4000, A asks, B approves 6000 | `[]` |

Also: OPEN, WITHDRAWN and DECLINED rows have `membersJoinedSinceLock: null`. Extend the existing exact-equality test (`recorded as SEPARATED`) with `membersJoinedSinceLock: []`.

- [ ] **Step 2: Write the failing database test** `a reopen_request table from before the column keeps its rows`: open a file database, seed, insert one request, `ALTER TABLE reopen_request DROP COLUMN members_joined_json`, close, reopen; the row equals the earlier one plus `members_joined_json: null`; opening once more does not throw.

- [ ] **Step 3: Write the failing route tests** (join by a real invitation, `POST /entities/:id/invitations` as A and then `loginAs`; the file's `join_` helper writes the membership row without a log entry, so it would prove nothing here):
  - B joins after the lock; `view(b).viewer` toEqual `{ isRequester: false, approvalWouldBe: 'SEPARATED', joinedSinceLock: [b.email] }`; after B approves, the response and the list both carry `membersJoinedSinceLock: [b.email]`.
  - A body of `{ membersJoinedSinceLock: [] }` on approve changes nothing in the stored list.
  - The existing exact `viewer` assertions gain `joinedSinceLock` with the value their setup implies.

- [ ] **Step 4: Run and see them fail for the stated reason.**
Run: `cd services/api && npx vitest run --pool=forks test/periodLock/reopenRequests.test.ts test/reopen.routes.test.ts test/db.reopenRequest.test.ts`
Expected: FAIL, missing `membersJoinedSinceLock` / `joinedSinceLock` / no such column.

- [ ] **Step 5: Implement.** `joinedSinceLock` follows `removedSince`: same table, same ISO comparison, `action = 'accept'`, `subject_email IN (requester, approver)`, `ORDER BY id`, de-duplicated. `decide` takes `membersJoined: string[] | null` next to `membersRemoved`; `closeReopenRequest` passes `null`.

- [ ] **Step 6: Run the same command.** Expected: PASS. Then `npm run typecheck` at the root: 0 errors.

- [ ] **Step 7: Mutation check.** One at a time, confirm a test goes red, then restore: drop the requester from the email filter; drop the `entity_id` condition; replace the lock time by `0`; read `membership` instead of the log.

- [ ] **Step 8: Commit** the seven files: `feat(api): an approved reopen names a requester or approver who joined after the lock`

### Task 2: Show it

**Files:**
- Modify: `web/src/api/types.ts`, `web/src/api/endpoints.ts` (response check near line 269), `web/src/workspaces/close/ReopenSection.tsx`
- Test: `web/src/workspaces/close/ReopenSection.test.tsx`, `web/src/data/useReopenRequests.test.tsx` (fixtures), `web/e2e/s9-reopen-sod.spec.ts`

**Interfaces:**
- Consumes: `membersJoinedSinceLock: string[] | null` on the request, `viewer.joinedSinceLock: string[]`.

- [ ] **Step 1: Write the failing component tests:**
  - `names who joined after the lock in the history`: an approved row with `['b@x.test']` contains `Joined after the lock: b@x.test`; rows with `[]` and with `null` do not contain `Joined after the lock`.
  - `says before signing that the record will name a newcomer`: viewer `joinedSinceLock: ['b@x.test']`; after `Approve & reopen` the box contains `The record will show who joined after the lock: b@x.test.`; after Cancel and `Decline` it does not.
  - `approving with nobody new says nothing about joining`: `[]`.
  - The existing `renders user text as text` test also passes the attack string through both new fields.
  - A response whose `viewer.joinedSinceLock` is missing or not an array of strings is rejected like the other malformed viewers.

- [ ] **Step 2: Run and see them fail.** Run: `cd web && npx vitest run src/workspaces/close/ReopenSection.test.tsx src/data/useReopenRequests.test.tsx`

- [ ] **Step 3: Implement.** The history line sits directly above `Members removed since the lock`, class `reopen-text`. The confirmation sentence is appended to the approve `detail` only. No new CSS.

- [ ] **Step 4: Run the same command.** Expected: PASS.

- [ ] **Step 5: Extend the e2e.** In `two people` (B joins before the lock) assert `Joined after the lock` appears nowhere for either person. Add test `someone who joins after the lock approves: the record names them`: A creates and locks, invites B, B logs in, A asks, B's confirmation box names B, B approves, the history names B. Call `shoot` for the confirmation (`joined-confirm`) and the history (`joined-history`).

- [ ] **Step 6: Run** `cd web && npx playwright test --config playwright.local.config.ts s9-reopen-sod`, once with `REOPEN_SHOTS_DIR` set. Expected: 3 passed. Then root `npm run typecheck` and `cd web && npm run build`: both clean.

- [ ] **Step 7: Commit** the six files: `feat(web): the reopen record and its confirmation name who joined after the lock`

## Closing

Full api, web and e2e once, in the background, alongside `security-review` and dual-review. Look at the 375/768/1280 screenshots. Merge and push only when the user says so.
