/**
 * Reopen requests over HTTP: separation of duties when a locked period is reopened.
 * WHY: the old one-call route let one person ask for and approve their own reopen, and the record then showed two
 * names as if someone had reviewed it. Design: docs/superpowers/specs/2026-12-24-reopen-sod-design.md (A1-A6, §8).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { lockPeriod, getPeriodLock } from '../src/periodLock/store.js';
import { getSnapshot } from '../src/store/snapshotStore.js';
import { upsertReconDisposition } from '../src/store/reconBreakStore.js';
import { addTestMember, buildTestApp, TEST_ACCOUNT_EMAIL, TEST_ENTITY_ID as E, type TestApp } from './helpers/app.js';
import { loginAs, makeTestSigner } from './helpers/auth.js';
import { registerAcmeFixtureAssets } from './helpers/registerTestAsset.js';
import { makeRevaluationGreen } from './helpers/revaluation.js';
import { reopenPeriodViaRequest } from './helpers/reopen.js';
import { withPeriods } from './helpers/periods.js';

const P = '2026-06';
const P2 = '2026-07';

interface Who { cookie: string; accountId: string; email: string; signer: ReturnType<typeof makeTestSigner> }

let app: TestApp;
let a: Who; // the default account, a member of E
beforeEach(async () => { app = await buildTestApp(); a = app.session; });
afterEach(async () => { await app.close(); });

async function join_(email: string, entityId = E): Promise<Who> {
  const s = await loginAs(app, { email });
  addTestMember(app._db, entityId, s.accountId);
  return { ...s, email };
}
const lock = (periodId = P, entityId = E) =>
  lockPeriod(app._db, { entityId, periodId, lightsSnapshot: '[]', lockedBy: a.email, now: app._auth.now() });

const base = (entityId = E) => `/entities/${entityId}/period/reopen-requests`;
const BODY = { periodId: P, restatementReason: 'misposted lot', reasonCode: 'ERROR_CORRECTION', affectedAmountEstimate: '150000' };
const requestReq = (payload: unknown = BODY, entityId = E): InjectOptions =>
  ({ method: 'POST', url: base(entityId), payload: payload as object });
const decideReq = (id: string, verb: 'approve' | 'close', entityId = E, payload?: object): InjectOptions =>
  ({ method: 'POST', url: `${base(entityId)}/${id}/${verb}`, ...(payload === undefined ? {} : { payload }) });

const send = (who: Who, o: InjectOptions, headers: Record<string, string> = {}) =>
  app.rawInject({ ...o, headers: { ...(o.headers ?? {}), ...headers, cookie: who.cookie } });

async function prepare(who: Who, o: InjectOptions) {
  const r = await send(who, o, { 'x-action-prepare': '1' });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { nonce: string; statement: string };
}
const submit = async (who: Who, o: InjectOptions, p: { nonce: string; statement: string }) => send(who, o, {
  'x-action-nonce': p.nonce, 'x-action-signature': await who.signer.sign(p.statement), 'x-action-address': who.signer.address,
});
/** prepare -> sign -> submit; a refusal at prepare is returned as it is. */
async function signed(who: Who, o: InjectOptions): Promise<LightMyRequestResponse> {
  const prep = await send(who, o, { 'x-action-prepare': '1' });
  if (prep.statusCode !== 200) return prep;
  return submit(who, o, prep.json() as { nonce: string; statement: string });
}

interface Dto { id: string; status: string; requestedBy: string; decidedBy: string | null; separation: string | null; membersRemovedSinceLock: string[] | null; membersJoinedSinceLock: string[] | null }
const code = (r: LightMyRequestResponse) => (r.json() as { error?: { code?: string } }).error?.code;
const errMessage = (r: LightMyRequestResponse) => (r.json() as { error: { message: string } }).error.message;
async function file(who: Who = a, payload: unknown = BODY, entityId = E): Promise<Dto> {
  const r = await signed(who, requestReq(payload, entityId));
  expect(r.statusCode, r.body).toBe(201);
  expect(r.body).not.toContain('acc_');
  return (r.json() as { request: Dto }).request;
}
interface View { requests: Dto[]; viewer: { isRequester: boolean; approvalWouldBe: string | null; joinedSinceLock: string[] } }
async function view(who: Who, periodId = P): Promise<View> {
  const r = await send(who, { method: 'GET', url: `${base()}?periodId=${periodId}` });
  expect(r.statusCode, r.body).toBe(200);
  expect(r.body).not.toContain('acc_');
  return r.json() as View;
}
const count = (sql: string, ...args: unknown[]) => (app._db.prepare(sql).get(...args) as { n: number }).n;
const sigs = (action: string) => app._db.prepare('SELECT account_id FROM action_signature WHERE action = ?').all(action) as { account_id: string }[];
const consumedAt = (nonce: string) => (app._db.prepare('SELECT consumed_at AS c FROM auth_challenge WHERE nonce = ?').get(nonce) as { c: number | null }).c;
const period = (periodId = P) => getPeriodLock(app._db, E, periodId);
const statusOf = (id: string) => (app._db.prepare('SELECT status FROM reopen_request WHERE id = ?').get(id) as { status: string }).status;

describe('separation of duties over HTTP', () => {
  it('A1: with two members the requester is refused, leaving no evidence; the other member approves as SEPARATED', async () => {
    const b = await join_('b@x.test');
    lock();
    const r = await file();

    const own = decideReq(r.id, 'approve');
    const p = await prepare(a, own);
    const refused = await submit(a, own, p);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(code(refused)).toBe('REOPEN_NEEDS_OTHER_MEMBER');
    expect(period()).toMatchObject({ status: 'LOCKED', reopenCount: 0 });
    expect(sigs('period.reopen.approve')).toEqual([]);
    expect(consumedAt(p.nonce)).toBeNull();

    const ok = await signed(b, own);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.body).not.toContain('acc_');
    const body = ok.json() as { request: Dto; lock: { status: string; reopenSeparation: string } };
    expect(body.request).toMatchObject({ status: 'APPROVED', requestedBy: a.email, decidedBy: 'b@x.test', separation: 'SEPARATED' });
    expect(body.lock).toMatchObject({ status: 'OPEN', reopenSeparation: 'SEPARATED' });
    expect(period().status).toBe('OPEN');
    expect(sigs('period.reopen.request')).toEqual([{ account_id: a.accountId }]);
    expect(sigs('period.reopen.approve')).toEqual([{ account_id: b.accountId }]);
  });

  it('A2: a one-member company approves its own request, recorded as SINGLE_MEMBER', async () => {
    lock();
    const r = await file();
    const ok = await signed(a, decideReq(r.id, 'approve'));
    expect(ok.statusCode, ok.body).toBe(200);
    expect((ok.json() as { request: Dto }).request).toMatchObject({ status: 'APPROVED', decidedBy: a.email, separation: 'SINGLE_MEMBER' });
    expect(period()).toMatchObject({ status: 'OPEN', reopenSeparation: 'SINGLE_MEMBER' });
  });

  it('A3: a second member who joins after the request takes away self-approval', async () => {
    lock();
    const r = await file();
    await join_('b@x.test');
    const refused = await signed(a, decideReq(r.id, 'approve'));
    expect(refused.statusCode, refused.body).toBe(409);
    expect(code(refused)).toBe('REOPEN_NEEDS_OTHER_MEMBER');
    expect(period().status).toBe('LOCKED');
  });

  it('A4: removing the colleague after the lock and self-approving names the colleague on the record', async () => {
    const b = await join_('b@x.test');
    lock();
    const r = await file();
    const removed = await send(a, { method: 'DELETE', url: `/entities/${E}/members/${b.accountId}` });
    expect(removed.statusCode, removed.body).toBe(204);
    const ok = await signed(a, decideReq(r.id, 'approve'));
    expect(ok.statusCode, ok.body).toBe(200);
    expect((ok.json() as { request: Dto }).request).toMatchObject({ separation: 'SINGLE_MEMBER', membersRemovedSinceLock: ['b@x.test'] });
    expect((await view(a)).requests[0]!.membersRemovedSinceLock).toEqual(['b@x.test']);
  });

  it.each([[{}], [{ 'x-action-prepare': '1' }]] as Array<[Record<string, string>]>)(
    'A5: the one-call route is gone (404 for a member, headers %j)', async (headers) => {
      lock();
      const r = await send(a, { method: 'POST', url: `/entities/${E}/period/reopen`, payload: BODY }, headers);
      expect(r.statusCode, r.body).toBe(404);
      expect(period().status).toBe('LOCKED');
    });
});

describe('request validation: every other field is valid', () => {
  const without = (k: keyof typeof BODY) => Object.fromEntries(Object.entries(BODY).filter(([key]) => key !== k));
  it.each<[string, unknown, string, string?]>([
    ['missing periodId', without('periodId'), 'periodId', 'PERIOD_ID_REQUIRED'],
    ['empty periodId', { ...BODY, periodId: '' }, 'periodId', 'PERIOD_ID_REQUIRED'],
    ['non-string periodId', { ...BODY, periodId: 5 }, 'periodId'],
    ['empty reason', { ...BODY, restatementReason: '   ' }, 'restatementReason'],
    ['513-character reason', { ...BODY, restatementReason: 'x'.repeat(513) }, 'restatementReason'],
    ['unknown reasonCode', { ...BODY, reasonCode: 'TOTALLY_UNKNOWN' }, 'reasonCode'],
    ['non-string affectedAmountEstimate', { ...BODY, affectedAmountEstimate: 5 }, 'affectedAmountEstimate'],
    ['65-character affectedAmountEstimate', { ...BODY, affectedAmountEstimate: '9'.repeat(65) }, 'affectedAmountEstimate'],
  ])('%s: 400 naming the field, nothing stored', async (_name, payload, field, expected = 'VALIDATION') => {
    lock();
    const r = await signed(a, requestReq(payload));
    expect(r.statusCode, r.body).toBe(400);
    expect(code(r)).toBe(expected);
    expect(errMessage(r)).toContain(field);
    expect(count('SELECT COUNT(*) AS n FROM reopen_request')).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM action_signature')).toBe(0);
  });

  it('the limits themselves are accepted: 512-character reason, 64-character estimate, no estimate', async () => {
    lock();
    await file(a, { ...BODY, restatementReason: 'x'.repeat(512), affectedAmountEstimate: '9'.repeat(64) });
    lock(P2);
    await file(a, { periodId: P2, restatementReason: 'fix', reasonCode: 'OTHER' });
  });

  // WHY: a statement must never be issued for a period the caller did not name.
  it.each<[string, unknown, string]>([
    ['missing', { ...BODY, periodId: undefined }, 'PERIOD_ID_REQUIRED'], ['non-string', { ...BODY, periodId: ['2026-06'] }, 'VALIDATION'],
  ])(
    'a prepare with a %s periodId writes no challenge', async (_name, payload, expected) => {
      lock();
      const before = count('SELECT COUNT(*) AS n FROM auth_challenge');
      const r = await send(a, requestReq(payload), { 'x-action-prepare': '1' });
      expect(r.statusCode, r.body).toBe(400);
      expect(code(r)).toBe(expected);
      expect(count('SELECT COUNT(*) AS n FROM auth_challenge')).toBe(before);
    });

  it.each([['', 'PERIOD_ID_REQUIRED'], ['?periodId=', 'PERIOD_ID_REQUIRED'], ['?periodId=a&periodId=b', 'VALIDATION']])(
    'GET with query "%s": 400 %s', async (query, expected) => {
      const r = await send(a, { method: 'GET', url: `${base()}${query}` });
      expect(r.statusCode, r.body).toBe(400);
      expect(code(r)).toBe(expected);
    });
});

describe('what a client cannot forge or redirect', () => {
  it('actor and separation fields in the approve body change nothing that is stored', async () => {
    lock();
    const r = await file(a, { ...BODY, requestedBy: 'mallory', separation: 'SEPARATED' });
    const forged = { requestedBy: 'mallory@x.test', approvedBy: 'mallory@x.test', separation: 'SEPARATED' };
    const ok = await signed(a, decideReq(r.id, 'approve', E, forged));
    expect(ok.statusCode, ok.body).toBe(200);
    expect(period()).toMatchObject({ requestedBy: TEST_ACCOUNT_EMAIL, approvedBy: TEST_ACCOUNT_EMAIL, reopenSeparation: 'SINGLE_MEMBER' });
    expect(JSON.stringify(app._db.prepare('SELECT * FROM reopen_request').all())).not.toContain('mallory');
  });

  it('a signature prepared to request cannot approve', async () => {
    lock();
    const r = await file();
    lock(P2);
    const body = { ...BODY, periodId: P2 };
    const p = await prepare(a, requestReq(body));
    const out = await submit(a, decideReq(r.id, 'approve', E, body), p);
    expect(out.statusCode, out.body).toBe(400);
    expect(code(out)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(period().status).toBe('LOCKED');
  });

  it('a signature prepared to approve request 1 cannot approve request 2', async () => {
    lock();
    const first = await file();
    lock(P2);
    const second = await file(a, { ...BODY, periodId: P2 });
    const p = await prepare(a, decideReq(first.id, 'approve'));
    const out = await submit(a, decideReq(second.id, 'approve'), p);
    expect(out.statusCode, out.body).toBe(400);
    expect(code(out)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect([statusOf(first.id), statusOf(second.id)]).toEqual(['OPEN', 'OPEN']);
    expect([period().status, period(P2).status]).toEqual(['LOCKED', 'LOCKED']);
  });

  it('after withdraw and re-send, approving the old id is refused and the new request stays OPEN', async () => {
    lock();
    const old = await file();
    const closed = await signed(a, decideReq(old.id, 'close'));
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.body).not.toContain('acc_');
    expect((closed.json() as { request: Dto }).request).toMatchObject({ status: 'WITHDRAWN', separation: null, membersRemovedSinceLock: null });
    const next = await file();
    const out = await signed(a, decideReq(old.id, 'approve'));
    expect(out.statusCode, out.body).toBe(409);
    expect(code(out)).toBe('REOPEN_REQUEST_CLOSED');
    expect(statusOf(next.id)).toBe('OPEN');
    expect(period().status).toBe('LOCKED');
  });

  it.each(['approve', 'close'] as const)('two members decide at once (B approves, C %ss): one wins, the other gets REOPEN_REQUEST_CLOSED', async (cVerb) => {
    const b = await join_('b@x.test');
    const c = await join_('c@x.test');
    lock();
    const r = await file();
    const bReq = decideReq(r.id, 'approve');
    const cReq = decideReq(r.id, cVerb);
    // both pass the signature step before either writes
    const [pb, pc] = [await prepare(b, bReq), await prepare(c, cReq)];
    const out = await Promise.all([submit(b, bReq, pb), submit(c, cReq, pc)]);
    expect(out.map((x) => x.statusCode).sort()).toEqual([200, 409]);
    expect(code(out.find((x) => x.statusCode === 409)!)).toBe('REOPEN_REQUEST_CLOSED');
    expect(period().reopenCount).toBe(statusOf(r.id) === 'APPROVED' ? 1 : 0);
    expect(sigs('period.reopen.approve').length + sigs('period.reopen.close').length).toBe(1);
  });
});

describe('tenancy', () => {
  it("another company's request id and an unknown id answer the same", async () => {
    const created = await send(a, { method: 'POST', url: '/entities', payload: { displayName: 'Second' } });
    const e2 = (created.json() as { entity: { id: string } }).entity.id;
    withPeriods(app._db, e2);
    lock(P, e2);
    lock();
    const foreign = await file(a, BODY, e2);
    for (const verb of ['approve', 'close'] as const) {
      const real = await signed(a, decideReq(foreign.id, verb));
      const ghost = await signed(a, decideReq('ror_0000000000000000', verb));
      expect([real.statusCode, code(real)]).toEqual([404, 'REOPEN_REQUEST_NOT_FOUND']);
      expect([ghost.statusCode, code(ghost)]).toEqual([404, 'REOPEN_REQUEST_NOT_FOUND']);
    }
    expect(statusOf(foreign.id)).toBe('OPEN');
    expect(getPeriodLock(app._db, e2, P).status).toBe('LOCKED');
  });

  it('a non-member gets 404 on all four routes and leaves no challenge', async () => {
    lock();
    const r = await file();
    const outsider = { ...(await loginAs(app, { email: 'outsider@x.test' })), email: 'outsider@x.test' };
    const before = count('SELECT COUNT(*) AS n FROM auth_challenge');
    const routes: InjectOptions[] = [
      { method: 'GET', url: `${base()}?periodId=${P}` }, requestReq(), decideReq(r.id, 'approve'), decideReq(r.id, 'close'),
    ];
    for (const o of routes) {
      for (const headers of [{}, { 'x-action-prepare': '1' }] as Array<Record<string, string>>) {
        const out = await send(outsider, o, headers);
        expect([out.statusCode, code(out)], `${String(o.method)} ${String(o.url)}`).toEqual([404, 'ENTITY_NOT_FOUND']);
      }
    }
    expect(count('SELECT COUNT(*) AS n FROM auth_challenge')).toBe(before);
    expect(statusOf(r.id)).toBe('OPEN');
  });
});

describe('GET viewer: the server says what this account may do', () => {
  const none = { isRequester: false, approvalWouldBe: null, joinedSinceLock: [] };

  it('requester and other member of a two-member company; nothing open', async () => {
    const b = await join_('b@x.test');
    lock();
    expect(await view(a)).toEqual({ requests: [], viewer: none });
    const r = await file();
    expect((await view(a)).viewer).toEqual({ isRequester: true, approvalWouldBe: null, joinedSinceLock: [] });
    expect((await view(b)).viewer).toEqual({ isRequester: false, approvalWouldBe: 'SEPARATED', joinedSinceLock: [] });
    await signed(b, decideReq(r.id, 'approve'));
    const after = await view(a);
    expect(after.viewer).toEqual(none);
    expect(after.requests.map((x) => x.status)).toEqual(['APPROVED']);
    expect(Object.keys(after.requests[0]!)).not.toContain('entityId');
  });

  it('the only member is told the approval will be SINGLE_MEMBER', async () => {
    lock();
    await file();
    expect((await view(a)).viewer).toEqual({ isRequester: true, approvalWouldBe: 'SINGLE_MEMBER', joinedSinceLock: [] });
  });

  // WHY: a single-member warning here would be wrong — the request came from someone else.
  it('a sole remaining member after the requester left is SEPARATED, not SINGLE_MEMBER', async () => {
    const b = await join_('b@x.test');
    lock();
    await file(b);
    expect((await send(a, { method: 'DELETE', url: `/entities/${E}/members/${b.accountId}` })).statusCode).toBe(204);
    expect((await view(a)).viewer).toEqual({ isRequester: false, approvalWouldBe: 'SEPARATED', joinedSinceLock: [] });
  });
});

describe('who joined after the lock', () => {
  /** A real invitation and first login: join_ writes no log entry, so it would prove nothing here. */
  async function invited(email: string): Promise<Who> {
    const r = await app.inject({ method: 'POST', url: `/entities/${E}/invitations`, payload: { email } });
    expect(r.statusCode, r.body).toBeLessThan(300);
    return { ...(await loginAs(app, { email })), email };
  }

  it('the approver is warned before approving, and the record names them afterwards', async () => {
    lock();
    const r = await file();
    const b = await invited('b@x.test');
    expect((await view(b)).viewer).toEqual({ isRequester: false, approvalWouldBe: 'SEPARATED', joinedSinceLock: [b.email] });
    const ok = await signed(b, decideReq(r.id, 'approve'));
    expect(ok.statusCode, ok.body).toBe(200);
    expect((ok.json() as { request: Dto }).request.membersJoinedSinceLock).toEqual([b.email]);
    expect((await view(a)).requests[0]!.membersJoinedSinceLock).toEqual([b.email]);
  });

  // WHY: the list is what accuses; the browser must not be able to empty it.
  it('a list sent in the approve body changes nothing', async () => {
    lock();
    const r = await file();
    const b = await invited('b@x.test');
    const ok = await signed(b, decideReq(r.id, 'approve', E, { membersJoinedSinceLock: [] }));
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await view(a)).requests[0]!.membersJoinedSinceLock).toEqual([b.email]);
  });
});

describe('A6: the restated snapshot carries the approval of the reopen that caused it', () => {
  const BREAKS = [
    '0xacmeTreasury|0x2::sui::SUI', '0xacmeTreasury|0xbeef::usdc::USDC',
    '0xacmeTreasury|0xcafe::weth::WETH', '0xacmeTreasury|0xdead::usdt::USDT',
  ];
  const ok = async (o: InjectOptions) => {
    const r = await app.inject(o);
    expect(r.statusCode, r.body).toBeLessThan(300);
    return r;
  };
  const dismiss = () => {
    for (const key of BREAKS) {
      const [wallet, coinType] = key.split('|') as [string, string];
      upsertReconDisposition(app._db, { entityId: E, periodId: P, wallet, coinType, state: 'dismissed', reasonCode: 'unidentified', reasonNote: null, decidedBy: 'test', decidedAt: Date.now() });
    }
  };
  const lockAndFreeze = async () => {
    dismiss();
    await ok({ method: 'POST', url: `/entities/${E}/period/lock`, payload: { periodId: P } });
    await ok({ method: 'POST', url: `/entities/${E}/snapshot`, payload: { periodId: P } });
  };
  /** Both sides of one JE move together, so the books stay balanced and the merkle root changes. */
  const editBooks = () => {
    const row = app._db.prepare('SELECT id, je_json FROM journal_entries WHERE entity_id = ? AND period_id = ? LIMIT 1').get(E, P) as { id: string; je_json: string };
    const je = JSON.parse(row.je_json) as { lines: Array<{ side: 'DEBIT' | 'CREDIT'; amountMinor: string }> };
    for (const side of ['DEBIT', 'CREDIT'] as const) {
      const l = je.lines.find((x) => x.side === side)!;
      l.amountMinor = String(BigInt(l.amountMinor) + 1n);
    }
    app._db.prepare('UPDATE journal_entries SET je_json = ? WHERE id = ?').run(JSON.stringify(je), row.id);
  };

  it('two reopens: both requests stay readable, snapshot 2 and 3 each name their own', async () => {
    await ok({ method: 'POST', url: `/entities/${E}/ingest`, payload: {} });
    await ok({ method: 'POST', url: `/entities/${E}/run-rules`, payload: { periodId: P } });
    registerAcmeFixtureAssets(app._db, E);
    await makeRevaluationGreen(app, E, P);
    await lockAndFreeze();

    const first = await reopenPeriodViaRequest(app, E, BODY);
    expect(first.statusCode, first.body).toBe(200);
    const firstId = (first.json() as { request: Dto }).request.id;
    editBooks();
    await lockAndFreeze();
    const snap = (seq: number) => getSnapshot(app._db, `snap-${E}-${P}-${seq}`)!;
    expect(snap(2)).toMatchObject({ restatementSeparation: 'SINGLE_MEMBER', restatementRequestId: firstId });

    const b = await join_('b@x.test');
    const second = await file();
    expect((await signed(b, decideReq(second.id, 'approve'))).statusCode).toBe(200);
    editBooks();
    await lockAndFreeze();
    expect(snap(3)).toMatchObject({ restatementSeparation: 'SEPARATED', restatementRequestId: second.id });
    expect(snap(2)).toMatchObject({ restatementSeparation: 'SINGLE_MEMBER', restatementRequestId: firstId });

    expect((await view(a)).requests.map((r) => [r.id, r.status, r.separation])).toEqual([
      [second.id, 'APPROVED', 'SEPARATED'], [firstId, 'APPROVED', 'SINGLE_MEMBER'],
    ]);
  });
});

describe('structural guard: a period is reopened only through an approved request', () => {
  const SRC = join(__dirname, '..', 'src');
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(ts|mts|cts|tsx)$/.test(p) ? [p] : [];
  });
  const hits = (re: RegExp) => walk(SRC).filter((f) => re.test(readFileSync(f, 'utf8')))
    .map((f) => relative(SRC, f).split('\\').join('/')).sort();

  // WHY: any other caller, or raw SQL on period_lock, is a reopen with no request and no second person.
  it('reopenPeriod and the period_lock writes have no unknown callers', () => {
    expect(hits(/\breopenPeriod\(/)).toEqual(['periodLock/reopenRequests.ts', 'periodLock/store.ts']);
    expect(hits(/UPDATE\s+period_lock\b/i)).toEqual(['periodLock/store.ts']);
    expect(hits(/INTO\s+period_lock\b/i)).toEqual(['periodLock/store.ts']);
  });
});
