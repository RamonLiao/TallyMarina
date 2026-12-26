/**
 * Monkey tests: companies, members, invitations, bookkeeping addresses, ids of other companies.
 * WHY: tenancy is what keeps one customer's books away from another's. Hostile names, emails, labels, ids, orderings and races
 * must never produce a 5xx, a change after a refusal, an empty company, or any effect on a company the session does not belong to.
 * Invariants asserted per case: (1) never 5xx; (2) a refusal changes no row; (3) nothing crosses companies or accounts;
 * (4) a company always keeps at least one member, and an invitation ends in exactly one terminal state.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildTestApp } from './helpers/app.js';
import { loginAs } from './helpers/auth.js';
import type { Db } from '../src/store/db.js';
import { insertProposal } from '../src/store/proposalStore.js';

type App = Awaited<ReturnType<typeof buildTestApp>>;
let app: App;
beforeEach(async () => { app = await buildTestApp(false); });
afterEach(async () => { await app.close(); });

const TABLES = ['account', 'login_identity', 'credential', 'membership', 'invitation', 'membership_log', 'entities', 'action_signature', 'entity_address'];
function dump(db: Db): string {
  return JSON.stringify(TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
}
const n = (sql: string, ...a: unknown[]): number => (app._db.prepare(sql).get(...a) as { n: number }).n;
/** UTF-8 round trip: a lone surrogate (which cannot be stored or sent as UTF-8) becomes U+FFFD. */
const wellFormed = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');
const code = (r: { json(): unknown }) => (r.json() as { error?: { code?: string } }).error?.code;
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.rawInject({ method, url, headers: { cookie, ...headers }, ...(payload === undefined ? {} : { payload: payload as never }) });
const mine = () => app.session.cookie;
async function createCompany(cookie: string, displayName: string): Promise<string> {
  const r = await call(cookie, 'POST', '/entities', { displayName });
  expect(r.statusCode, r.body).toBe(201);
  return (r.json() as { entity: { id: string } }).entity.id;
}
const members = (eid: string) => n('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ?', eid);
const openInvites = (eid: string) => n('SELECT COUNT(*) AS n FROM invitation WHERE entity_id = ? AND accepted_at IS NULL AND revoked_at IS NULL', eid);
const logCount = (eid: string, action: string) => n('SELECT COUNT(*) AS n FROM membership_log WHERE entity_id = ? AND action = ?', eid, action);
/** Adds a real account (through the real login) as a member of `eid` by invitation. */
async function joinAs(eid: string, email: string) {
  expect((await call(mine(), 'POST', `/entities/${eid}/invitations`, { email })).statusCode).toBe(201);
  const acc = await loginAs(app, { email });
  expect((await call(acc.cookie, 'GET', '/entities')).statusCode).toBe(200);
  return acc;
}

describe('monkey: company names', () => {
  const ok = (s: string) => wellFormed(s.trim());   // a lone surrogate cannot travel in UTF-8 JSON
  it.each([
    ['empty', ''], ['spaces only', '   '], ['tabs and newlines only', '\t\n \r'], ['10 000 characters', 'x'.repeat(10_000)], ['81 characters', 'x'.repeat(81)],
    ['81 emoji (81 code points)', '🙂'.repeat(81)], ['NUL inside', 'a\u0000b'], ['newline inside', 'a\nb'], ['ESC inside', 'a\u001bb'], ['DEL inside', 'a\u007fb'],
  ])('%s: 400 VALIDATION, nothing created', async (_n, name) => {
    const before = dump(app._db);
    const r = await call(mine(), 'POST', '/entities', { displayName: name });
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('VALIDATION');
    expect(dump(app._db)).toBe(before);
  });

  it.each([
    ['emoji', '🙂 Acme 🇹🇼'], ['80 emoji (80 code points)', '🙂'.repeat(80)], ['80 ASCII', 'x'.repeat(80)], ['zero-width space', 'Ac\u200bme'], ['zero-width joiner', 'Ac\u200dme'],
    ['right-to-left override', '\u202eemcA'], ['BOM', '\ufeffAcme'], ['combining marks', 'Á́́́'], ['HTML', '<script>alert(1)</script>'], ['HTML entity', '&lt;b&gt;'],
    ['SQL', "Robert'); DROP TABLE entities;--"], ['SQL quote', "' OR '1'='1"], ['path-like', '../../etc/passwd'], ['percent', '%00%2e%2e'], ['JSON-looking', '{"a":1}'], ['CJK', '會計事務所'],
    ['surrounding spaces', '  Acme  '], ['lone surrogate', 'ab\ud800cd'],
  ])('%s: 201 and stored exactly as trimmed, or 400 and nothing changed; never 5xx; the table survives', async (_n, name) => {
    const before = dump(app._db); const entities = n('SELECT COUNT(*) AS n FROM entities'); const mem = n('SELECT COUNT(*) AS n FROM membership');
    const r = await call(mine(), 'POST', '/entities', { displayName: name });
    expect(r.statusCode, r.body).toBeLessThan(500);
    if (r.statusCode === 201) {
      const dto = (r.json() as { entity: { id: string; displayName: string } }).entity;
      const stored = (app._db.prepare('SELECT display_name AS d FROM entities WHERE id = ?').get(dto.id) as { d: string }).d;
      expect(stored).toBe(wellFormed(dto.displayName));
      expect(wellFormed(dto.displayName)).toBe(ok(name));
      expect(n('SELECT COUNT(*) AS n FROM entities')).toBe(entities + 1);
      expect(n('SELECT COUNT(*) AS n FROM membership')).toBe(mem + 1);
      expect(members(dto.id)).toBe(1);
      expect(logCount(dto.id, 'create')).toBe(1);
    } else {
      expect(r.statusCode).toBe(400);
      expect(dump(app._db)).toBe(before);
    }
  });

  it.each([
    ['missing body', undefined], ['null', null], ['array', []], ['string', 'Acme'], ['number', 5], ['object', {}], ['displayName number', { displayName: 5 }],
    ['displayName null', { displayName: null }], ['displayName array', { displayName: ['a'] }], ['displayName object', { displayName: { a: 1 } }], ['displayName boolean', { displayName: true }],
  ])('body %s: 400, nothing created', async (_n, payload) => {
    const before = dump(app._db);
    const r = await app.rawInject({ method: 'POST', url: '/entities', headers: { cookie: mine(), 'content-type': 'application/json' }, payload: payload === undefined ? undefined : JSON.stringify(payload) });
    expect(r.statusCode).toBe(400);
    expect(dump(app._db)).toBe(before);
  });

  it('extra fields cannot set the id, the chain objects or the creator: the company gets a server-made id, no chain, and only the caller as member', async () => {
    const r = await call(mine(), 'POST', '/entities', { displayName: 'Mine', id: 'acme:pilot-001', chainObjectId: '0xdead', capObjectId: '0xbeef', accountId: 'someone-else', members: ['x'] });
    expect(r.statusCode).toBe(201);
    const e = (r.json() as { entity: { id: string } }).entity;
    expect(e.id).toMatch(/^ent_[0-9a-f]{16}$/);
    const row = app._db.prepare('SELECT chain_object_id AS c, cap_object_id AS p FROM entities WHERE id = ?').get(e.id);
    expect(row).toEqual({ c: null, p: null });
    expect(app._db.prepare('SELECT account_id AS a FROM membership WHERE entity_id = ?').all(e.id)).toEqual([{ a: app.session.accountId }]);
  });

  it('100 companies by one account, 25 at once: every one has exactly one member (the creator) and one create log row; no 5xx', async () => {
    const rs = await Promise.all(Array.from({ length: 25 }, (_v, i) => call(mine(), 'POST', '/entities', { displayName: `Bulk ${i}` })));
    for (let i = 0; i < 75; i++) rs.push(await call(mine(), 'POST', '/entities', { displayName: `Seq ${i}` }));
    expect(rs.every((r) => r.statusCode === 201)).toBe(true);
    const ids = rs.map((r) => (r.json() as { entity: { id: string } }).entity.id);
    expect(new Set(ids).size).toBe(100);
    for (const id of ids) { expect(members(id)).toBe(1); expect(logCount(id, 'create')).toBe(1); }
    const list = (await call(mine(), 'GET', '/entities')).json() as { entities: unknown[] };
    expect(list.entities).toHaveLength(100);
  });
});

describe('monkey: invitation emails', () => {
  let eid: string;
  beforeEach(async () => { eid = await createCompany(mine(), 'Inviter'); });
  const invite = (email: unknown) => call(mine(), 'POST', `/entities/${eid}/invitations`, { email });

  it.each([
    ['empty', ''], ['spaces only', '   '], ['no at sign', 'plain'], ['two at signs', 'a@@b.com'], ['at sign only', '@'], ['no local part', '@b.com'],
    ['no dot in domain', 'a@b'], ['space inside', 'a b@c.com'], ['NUL', 'a\u0000@b.com'], ['newline inside', 'a\n@b.com'], ['tab inside', 'a\t@b.com'],
    ['255 characters', `${'a'.repeat(250)}@b.com`], ['10 000 characters', `${'a'.repeat(10_000)}@b.com`], ['1 MB', `${'a'.repeat(1_000_000)}@b.com`],
    ['number', 5], ['null', null], ['array', ['a@b.com']], ['object', { a: 1 }], ['boolean', true], ['missing', undefined],
  ])('%s: 400 VALIDATION, no invitation and no log row', async (_n, email) => {
    const before = dump(app._db);
    const r = await invite(email);
    expect(r.statusCode, r.body).toBe(400);
    expect(code(r)).toBe('VALIDATION');
    expect(dump(app._db)).toBe(before);
  });

  it.each([
    ['emoji', '🙂@b.com'], ['zero-width space', 'a\u200b@b.com'], ['right-to-left override', '\u202ea@b.com'], ['HTML', '<script>alert(1)</script>@b.com'],
    ['SQL', "x'; DROP TABLE invitation;--@b.com"], ['plus tag', 'a+tag@b.com'], ['punycode', 'a@xn--bcher-kva.example'], ['unicode domain', 'a@bücher.example'],
    ['upper case', 'MiXeD@B.COM'], ['padded', '  pad@b.com  '], ['trailing newline (trimmed)', 'nl@b.com\n'], ['dotted', 'a.b.c@d.e.f'],
  ])('%s: 201 with the email stored lower-cased and trimmed, or 400 with nothing changed; never 5xx; the table survives', async (_n, email) => {
    const before = dump(app._db); const inv = n('SELECT COUNT(*) AS n FROM invitation');
    const r = await invite(email);
    expect(r.statusCode, r.body).toBeLessThan(500);
    if (r.statusCode === 201) {
      const rows = app._db.prepare('SELECT email FROM invitation WHERE entity_id = ?').all(eid) as { email: string }[];
      expect(rows).toEqual([{ email: email.trim().toLowerCase() }]);
      expect(n('SELECT COUNT(*) AS n FROM invitation')).toBe(inv + 1);
      expect(logCount(eid, 'invite')).toBe(1);
    } else {
      expect(r.statusCode).toBe(400);
      expect(dump(app._db)).toBe(before);
    }
  });

  it('inviting yourself, however spelled, is 409 and changes nothing', async () => {
    const before = dump(app._db);
    for (const e of ['test@example.com', ' TEST@Example.COM ', 'Test@example.com\n']) {
      const r = await invite(e);
      expect(r.statusCode, e).toBe(409);
      expect(code(r)).toBe('ALREADY_INVITED');
    }
    expect(dump(app._db)).toBe(before);
  });

  it('inviting an existing member (any spelling of their email) is 409 and changes nothing', async () => {
    await joinAs(eid, 'member@x.test');
    const before = dump(app._db);
    for (const e of ['member@x.test', 'MEMBER@X.TEST', '  Member@x.test  ']) expect((await invite(e)).statusCode, e).toBe(409);
    expect(dump(app._db)).toBe(before);
  });

  it('the same email 100 times in a row and in different spellings: exactly one open invitation and one invite log row', async () => {
    const spellings = ['b@x.test', ' b@x.test', 'B@X.TEST', 'b@x.test ', '\tb@X.test\n'];
    const rs = [];
    for (let i = 0; i < 100; i++) rs.push(await invite(spellings[i % spellings.length]));
    expect(rs.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode === 409)).toHaveLength(99);
    expect(openInvites(eid)).toBe(1);
    expect(logCount(eid, 'invite')).toBe(1);
  });

  it('the same email 50 times at once: exactly one 201, the rest 409, one open invitation, no 5xx', async () => {
    const rs = await Promise.all(Array.from({ length: 50 }, (_v, i) => invite(i % 2 ? 'RACE@x.test' : ' race@x.test')));
    expect(rs.filter((r) => r.statusCode >= 500)).toEqual([]);
    expect(rs.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(openInvites(eid)).toBe(1);
    expect(logCount(eid, 'invite')).toBe(1);
  });

  it('the same email invited to two companies is two independent invitations; accepting one does not touch the other company', async () => {
    const other = await createCompany(mine(), 'Second');
    expect((await invite('twice@x.test')).statusCode).toBe(201);
    expect((await call(mine(), 'POST', `/entities/${other}/invitations`, { email: 'twice@x.test' })).statusCode).toBe(201);
    const b = await loginAs(app, { email: 'twice@x.test' });
    expect(((await call(b.cookie, 'GET', '/entities')).json() as { entities: unknown[] }).entities).toHaveLength(2);
    expect(openInvites(eid) + openInvites(other)).toBe(0);
  });

  it('the invitation list of a company never shows another company\'s invitations', async () => {
    const other = await createCompany(mine(), 'Second');
    await call(mine(), 'POST', `/entities/${other}/invitations`, { email: 'secret@x.test' });
    await invite('visible@x.test');
    const r = (await call(mine(), 'GET', `/entities/${eid}/members`)).json() as { invitations: { email: string }[] };
    expect(r.invitations.map((i) => i.email)).toEqual(['visible@x.test']);
  });
});

describe('monkey: revoking invitations', () => {
  let eid: string;
  beforeEach(async () => { eid = await createCompany(mine(), 'Revoker'); });
  const invId = (email: string) => (app._db.prepare('SELECT id FROM invitation WHERE entity_id = ? AND email = ?').get(eid, email) as { id: string }).id;

  it('revoke twice: 204 then 404; revoke an accepted invitation: 404 and the member stays', async () => {
    await call(mine(), 'POST', `/entities/${eid}/invitations`, { email: 'r1@x.test' });
    const id = invId('r1@x.test');
    expect((await call(mine(), 'DELETE', `/entities/${eid}/invitations/${id}`)).statusCode).toBe(204);
    const before = dump(app._db);
    const again = await call(mine(), 'DELETE', `/entities/${eid}/invitations/${id}`);
    expect(again.statusCode).toBe(404);
    expect(dump(app._db)).toBe(before);
    expect(logCount(eid, 'revoke_invite')).toBe(1);

    const acc = await joinAs(eid, 'r2@x.test');
    const accepted = invId('r2@x.test');
    const snap = dump(app._db);
    const r = await call(mine(), 'DELETE', `/entities/${eid}/invitations/${accepted}`);
    expect(r.statusCode).toBe(404);
    expect(dump(app._db)).toBe(snap);
    expect(n('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ? AND account_id = ?', eid, acc.accountId)).toBe(1);
  });

  it('25 concurrent revokes of one invitation: exactly one 204, one revoke log row', async () => {
    await call(mine(), 'POST', `/entities/${eid}/invitations`, { email: 'r3@x.test' });
    const id = invId('r3@x.test');
    const rs = await Promise.all(Array.from({ length: 25 }, () => call(mine(), 'DELETE', `/entities/${eid}/invitations/${id}`)));
    expect(rs.filter((r) => r.statusCode === 204)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode !== 204 && r.statusCode !== 404)).toEqual([]);
    expect(logCount(eid, 'revoke_invite')).toBe(1);
  });

  it("another company's invitation id used under my company path is 404 and leaves that invitation open", async () => {
    const other = await loginAs(app, { email: 'owner2@x.test' });
    const e2 = await createCompany(other.cookie, 'Theirs');
    await call(other.cookie, 'POST', `/entities/${e2}/invitations`, { email: 'target@x.test' });
    const theirs = (app._db.prepare('SELECT id FROM invitation WHERE entity_id = ?').get(e2) as { id: string }).id;
    const before = dump(app._db);
    const r = await call(mine(), 'DELETE', `/entities/${eid}/invitations/${theirs}`);
    expect(r.statusCode).toBe(404);
    expect(dump(app._db)).toBe(before);
    expect(openInvites(e2)).toBe(1);
    // and my account has no way at all to touch it through their path
    expect((await call(mine(), 'DELETE', `/entities/${e2}/invitations/${theirs}`)).statusCode).toBe(404);
    expect(openInvites(e2)).toBe(1);
  });

  it('concurrent revoke and login of the invited email, 20 rounds: the invitation ends in exactly one terminal state, and membership agrees with it', async () => {
    for (let i = 0; i < 20; i++) {
      const email = `round${i}@x.test`;
      await call(mine(), 'POST', `/entities/${eid}/invitations`, { email });
      const id = invId(email);
      const [revoked, acc] = await Promise.all([call(mine(), 'DELETE', `/entities/${eid}/invitations/${id}`), loginAs(app, { email })]);
      expect(revoked.statusCode).toBeLessThan(500);
      const row = app._db.prepare('SELECT accepted_at AS a, revoked_at AS r FROM invitation WHERE id = ?').get(id) as { a: string | null; r: string | null };
      expect(row.a !== null && row.r !== null, `round ${i}: accepted and revoked`).toBe(false);
      expect(row.a !== null || row.r !== null, `round ${i}: still open`).toBe(true);
      const isMember = n('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ? AND account_id = ?', eid, acc.accountId) === 1;
      if (row.r !== null) {
        // revoke won: the login that came after it must not have joined; the invitation is revoked
        expect(revoked.statusCode).toBe(204);
        expect(isMember).toBe(false);
      } else {
        expect(isMember).toBe(true);
        expect(revoked.statusCode).toBe(404);
      }
    }
  });
});

describe('monkey: invitation, login and removal interleavings for one email', () => {
  let eid: string;
  beforeEach(async () => { eid = await createCompany(mine(), 'Interleave'); });
  const isMember = (accountId: string) => n('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ? AND account_id = ?', eid, accountId) === 1;
  const log = () => (app._db.prepare('SELECT action FROM membership_log WHERE entity_id = ? ORDER BY id').all(eid) as { action: string }[]).map((r) => r.action);

  it('invite -> revoke -> login: the login does not join the company', async () => {
    await call(mine(), 'POST', `/entities/${eid}/invitations`, { email: 'x@x.test' });
    const id = (app._db.prepare('SELECT id FROM invitation WHERE email = ?').get('x@x.test') as { id: string }).id;
    await call(mine(), 'DELETE', `/entities/${eid}/invitations/${id}`);
    const x = await loginAs(app, { email: 'x@x.test' });
    expect(((await call(x.cookie, 'GET', '/entities')).json() as { entities: unknown[] }).entities).toEqual([]);
    expect(isMember(x.accountId)).toBe(false);
    expect((await call(x.cookie, 'GET', `/entities/${eid}/members`)).statusCode).toBe(404);
    expect(log()).toEqual(['create', 'invite', 'revoke_invite']);
  });

  it('invite -> login -> remove -> invite again -> login: member, removed, then member again; the removal is not undone by a later login without an invitation', async () => {
    const x = await joinAs(eid, 'x@x.test');
    expect(isMember(x.accountId)).toBe(true);
    expect((await call(mine(), 'DELETE', `/entities/${eid}/members/${x.accountId}`)).statusCode).toBe(204);
    expect(isMember(x.accountId)).toBe(false);
    // logging in again (and listing) many times must not bring the removed member back
    for (let i = 0; i < 3; i++) {
      await loginAs(app, { email: 'x@x.test', sub: `sub-x@x.test` }).catch(() => undefined);
      await call(x.cookie, 'GET', '/entities');
    }
    expect(isMember(x.accountId)).toBe(false);
    expect((await call(x.cookie, 'GET', `/entities/${eid}/journal`)).statusCode).toBe(404);
    expect((await call(mine(), 'POST', `/entities/${eid}/invitations`, { email: 'x@x.test' })).statusCode).toBe(201);
    const again = await loginAs(app, { email: 'x@x.test', sub: 'sub-x@x.test' });
    expect(again.accountId).toBe(x.accountId);
    expect(isMember(x.accountId)).toBe(true);
    expect(log()).toEqual(['create', 'invite', 'accept', 'remove', 'invite', 'accept']);
    expect(members(eid)).toBe(2);
  });

  it('a removed member\'s old session is locked out of the company at once, even though the session itself is still valid', async () => {
    const x = await joinAs(eid, 'x@x.test');
    expect((await call(x.cookie, 'GET', `/entities/${eid}/members`)).statusCode).toBe(200);
    expect((await call(mine(), 'DELETE', `/entities/${eid}/members/${x.accountId}`)).statusCode).toBe(204);
    const before = dump(app._db);
    for (const [m, u, p] of [['GET', `/entities/${eid}/members`], ['POST', `/entities/${eid}/invitations`, { email: 'y@x.test' }], ['GET', `/entities/${eid}/addresses`],
      ['POST', `/entities/${eid}/addresses`, { address: '0x1' }], ['DELETE', `/entities/${eid}/members/${app.session.accountId}`]] as const) {
      const r = await call(x.cookie, m, u, p);
      expect(r.statusCode, `${m} ${u}`).toBe(404);
    }
    expect(dump(app._db)).toBe(before);
    expect((await call(x.cookie, 'GET', '/auth/me')).statusCode).toBe(200);
  });

  it('remove and accept at the same time: B joins, C is removed, nobody is left in a half state, at least one member remains', async () => {
    const c = await joinAs(eid, 'c@x.test');
    await call(mine(), 'POST', `/entities/${eid}/invitations`, { email: 'b@x.test' });
    const [removed, b] = await Promise.all([call(mine(), 'DELETE', `/entities/${eid}/members/${c.accountId}`), loginAs(app, { email: 'b@x.test' })]);
    expect(removed.statusCode).toBe(204);
    const listed = await call(b.cookie, 'GET', '/entities');
    expect(listed.statusCode).toBe(200);
    expect(isMember(b.accountId)).toBe(true);
    expect(isMember(c.accountId)).toBe(false);
    expect(members(eid)).toBe(2);
    expect(openInvites(eid)).toBe(0);
  });

  it('remove X while X logs in and lists companies 10 times at once: X ends up removed and stays removed', async () => {
    const x = await joinAs(eid, 'x@x.test');
    const ops = [
      call(mine(), 'DELETE', `/entities/${eid}/members/${x.accountId}`),
      ...Array.from({ length: 10 }, () => call(x.cookie, 'GET', '/entities')),
      ...Array.from({ length: 5 }, () => loginAs(app, { email: 'x@x.test', sub: 'sub-x@x.test' })),
    ];
    const rs = await Promise.all(ops);
    expect(rs.filter((r) => 'statusCode' in r && (r as { statusCode: number }).statusCode >= 500)).toEqual([]);
    expect(isMember(x.accountId)).toBe(false);
    expect(members(eid)).toBe(1);
  });
});

describe('monkey: members removing each other', () => {
  let eid: string;
  beforeEach(async () => { eid = await createCompany(mine(), 'Crowd'); });

  async function crowd(size: number) {
    const accs = [{ cookie: mine(), accountId: app.session.accountId }];
    for (let i = 1; i < size; i++) accs.push(await joinAs(eid, `m${i}@x.test`));
    expect(members(eid)).toBe(size);
    return accs;
  }

  it('6 members each removing the next one at once: the company never empties, every 204 is one fewer member and one log row, the rest are 404 (already gone) or 409 (last member)', async () => {
    const accs = await crowd(6);
    const rs = await Promise.all(accs.map((a, i) => call(a.cookie, 'DELETE', `/entities/${eid}/members/${accs[(i + 1) % 6]!.accountId}`)));
    expect(rs.filter((r) => r.statusCode >= 500)).toEqual([]);
    expect(rs.every((r) => [204, 404, 409].includes(r.statusCode))).toBe(true);
    const done = rs.filter((r) => r.statusCode === 204).length;
    expect(members(eid)).toBe(6 - done);
    expect(members(eid)).toBeGreaterThanOrEqual(1);
    expect(logCount(eid, 'remove') + logCount(eid, 'leave')).toBe(done);
  });

  it('6 members all leaving at once: exactly 5 get 204, the last one is refused 409 LAST_MEMBER and stays', async () => {
    const accs = await crowd(6);
    const rs = await Promise.all(accs.map((a) => call(a.cookie, 'DELETE', `/entities/${eid}/members/${a.accountId}`)));
    expect(rs.filter((r) => r.statusCode >= 500)).toEqual([]);
    expect(rs.filter((r) => r.statusCode === 204)).toHaveLength(5);
    expect(rs.filter((r) => r.statusCode === 409).map(code)).toEqual(['LAST_MEMBER']);
    expect(members(eid)).toBe(1);
    expect(logCount(eid, 'leave')).toBe(5);
  });

  it('all 6 remove the same victim at once: one 204, the other five 404 (or 404 because they were removed first), the victim is gone, the rest stay', async () => {
    const accs = await crowd(6);
    const victim = accs[5]!;
    const rs = await Promise.all(accs.slice(0, 5).map((a) => call(a.cookie, 'DELETE', `/entities/${eid}/members/${victim.accountId}`)));
    expect(rs.filter((r) => r.statusCode === 204)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode !== 204).every((r) => r.statusCode === 404)).toBe(true);
    expect(members(eid)).toBe(5);
    expect(logCount(eid, 'remove')).toBe(1);
  });

  it('remove yourself twice: the second is refused (you are no longer a member of this company), and the company keeps its other members', async () => {
    const accs = await crowd(3);
    const me = accs[1]!;
    const first = await call(me.cookie, 'DELETE', `/entities/${eid}/members/${me.accountId}`);
    expect(first.statusCode).toBe(204);
    const before = dump(app._db);
    const second = await call(me.cookie, 'DELETE', `/entities/${eid}/members/${me.accountId}`);
    expect(second.statusCode).toBe(404);
    expect(dump(app._db)).toBe(before);
    expect(members(eid)).toBe(2);
  });

  it('the only member removing themselves is 409 LAST_MEMBER, twice, and nothing changes', async () => {
    const before = dump(app._db);
    for (let i = 0; i < 2; i++) {
      const r = await call(mine(), 'DELETE', `/entities/${eid}/members/${app.session.accountId}`);
      expect(r.statusCode).toBe(409);
      expect(code(r)).toBe('LAST_MEMBER');
    }
    expect(dump(app._db)).toBe(before);
  });

  it("removing a member of ANOTHER company through my company's path is 404 and leaves them there", async () => {
    const other = await loginAs(app, { email: 'owner2@x.test' });
    const e2 = await createCompany(other.cookie, 'Theirs');
    const before = dump(app._db);
    const r = await call(mine(), 'DELETE', `/entities/${eid}/members/${other.accountId}`);
    expect(r.statusCode).toBe(404);
    expect(code(r)).toBe('MEMBER_NOT_FOUND');
    expect(dump(app._db)).toBe(before);
    expect(members(e2)).toBe(1);
  });

  it('a member of two companies removed from one is still a member of the other', async () => {
    const x = await joinAs(eid, 'x@x.test');
    const e2 = await createCompany(mine(), 'Second');
    await joinAs(e2, 'x@x.test');
    expect((await call(mine(), 'DELETE', `/entities/${eid}/members/${x.accountId}`)).statusCode).toBe(204);
    expect(n('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ? AND account_id = ?', e2, x.accountId)).toBe(1);
    expect((await call(x.cookie, 'GET', `/entities/${e2}/members`)).statusCode).toBe(200);
    expect((await call(x.cookie, 'GET', `/entities/${eid}/members`)).statusCode).toBe(404);
  });
});

describe('monkey: bookkeeping addresses', () => {
  let eid: string;
  beforeEach(async () => { eid = await createCompany(mine(), 'Addresses'); });
  const bind = (address: unknown, label?: unknown) => call(mine(), 'POST', `/entities/${eid}/addresses`, { address, ...(label === undefined ? {} : { label }) });
  const active = (id = eid) => n('SELECT COUNT(*) AS n FROM entity_address WHERE entity_id = ? AND removed_at IS NULL', id);
  const A = `0x${'ab'.repeat(32)}`;

  it.each([
    ['10 000 characters', 'x'.repeat(10_000)], ['61 characters', 'x'.repeat(61)], ['61 emoji', '🙂'.repeat(61)], ['NUL', 'a\u0000b'], ['newline', 'a\nb'],
    ['zero-width space', 'a\u200bb'], ['right-to-left override', '\u202eabc'], ['number', 5], ['array', ['a']], ['object', { a: 1 }], ['boolean', true],
  ])('label %s: 400, no address bound', async (_n, label) => {
    const before = dump(app._db);
    const r = await bind(A, label);
    expect(r.statusCode, r.body).toBe(400);
    expect(dump(app._db)).toBe(before);
  });

  it.each([
    ['60 emoji', '🙂'.repeat(60)], ['BOM (trimmed away by trim())', '\uFEFFabc'], ['emoji', '🏦 Treasury'], ['CJK', '金庫'], ['HTML', '<b onclick=alert(1)>x</b>'], ['SQL', "'; DROP TABLE entity_address;--"], ['empty -> no label', ''], ['spaces -> no label', '   '],
  ])('label %s: 201 and it round-trips exactly (trimmed; empty means none), or 400 with nothing changed', async (_n, label) => {
    const before = dump(app._db);
    const r = await bind(A, label);
    expect(r.statusCode, r.body).toBeLessThan(500);
    if (r.statusCode === 201) {
      const got = (r.json() as { address: { label: string | null } }).address.label;
      expect(got).toBe(label.trim() === '' ? null : label.trim());
      expect(active()).toBe(1);
    } else {
      expect(dump(app._db)).toBe(before);
    }
  });

  it.each([
    ['empty', ''], ['spaces', '  '], ['0x only', '0x'], ['non-hex', '0xzz'], ['65 hex digits', `0x${'a'.repeat(65)}`], ['10 000 digits', `0x${'a'.repeat(10_000)}`],
    ['1 MB', `0x${'a'.repeat(1_000_000)}`], ['NUL', '0x\u0000'], ['path-like', '0x1/../2'], ['unicode digits', '0x１２'], ['inner space', '0x1 2'], ['number', 5], ['null', null], ['array', ['0x1']], ['object', { a: 1 }],
  ])('address %s: 400 INVALID_ADDRESS, nothing bound', async (_n, address) => {
    const before = dump(app._db);
    const r = await bind(address);
    expect(r.statusCode, r.body).toBe(400);
    expect(code(r)).toBe('INVALID_ADDRESS');
    expect(dump(app._db)).toBe(before);
  });

  it('missing body or non-object body: 400, nothing bound', async () => {
    const before = dump(app._db);
    for (const payload of [undefined, 'null', '[]', '"0x1"', '5']) {
      const r = await app.rawInject({ method: 'POST', url: `/entities/${eid}/addresses`, headers: { cookie: mine(), 'content-type': 'application/json' }, payload });
      expect(r.statusCode, String(payload)).toBe(400);
    }
    expect(dump(app._db)).toBe(before);
  });

  it('one address in upper case, lower case, padded with spaces and padded with zeros: the first binds, every other spelling is 409 ADDRESS_ALREADY_BOUND; one active row, stored lower-case canonical', async () => {
    const hex = 'ABCDEF0123456789';
    const spellings = [`0x${hex}`, `0x${hex.toLowerCase()}`, `  0x${hex}  `, `0x${'0'.repeat(64 - hex.length)}${hex}`, `0x${'0'.repeat(64 - hex.length)}${hex.toLowerCase()}`];
    const rs = [];
    for (const s of spellings) rs.push(await bind(s));
    expect(rs.map((r) => r.statusCode)).toEqual([201, 409, 409, 409, 409]);
    expect(active()).toBe(1);
    const row = app._db.prepare('SELECT address FROM entity_address WHERE entity_id = ?').get(eid) as { address: string };
    expect(row.address).toBe(`0x${'0'.repeat(48)}${hex.toLowerCase()}`);
  });

  it('25 binds of one address at once (mixed spellings): exactly one 201, one active row', async () => {
    const rs = await Promise.all(Array.from({ length: 25 }, (_v, i) => bind(i % 2 ? '0xABC' : '0xabc')));
    expect(rs.filter((r) => r.statusCode >= 500)).toEqual([]);
    expect(rs.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(active()).toBe(1);
  });

  it('bind -> unbind -> bind, 50 rounds: each round binds (201) and unbinds (204), never two active rows, a second unbind is 404; 50 history rows', async () => {
    for (let i = 0; i < 50; i++) {
      const b = await bind('0xabc', `round ${i}`);
      expect(b.statusCode, `bind ${i}`).toBe(201);
      expect(active()).toBe(1);
      const id = (b.json() as { address: { id: string } }).address.id;
      expect((await call(mine(), 'DELETE', `/entities/${eid}/addresses/${id}`)).statusCode).toBe(204);
      expect(active()).toBe(0);
      expect((await call(mine(), 'DELETE', `/entities/${eid}/addresses/${id}`)).statusCode).toBe(404);
    }
    expect(n('SELECT COUNT(*) AS n FROM entity_address WHERE entity_id = ?', eid)).toBe(50);
    expect(((await call(mine(), 'GET', `/entities/${eid}/addresses`)).json() as { addresses: unknown[] }).addresses).toEqual([]);
  });

  it('500 addresses in one company: all bind, the list returns all 500, and another company\'s list is untouched', async () => {
    const e2 = await createCompany(mine(), 'Other');
    for (let i = 0; i < 500; i++) {
      const r = await bind(`0x${(i + 1).toString(16)}`);
      if (r.statusCode !== 201) throw new Error(`address ${i}: ${r.statusCode} ${r.body}`);
    }
    expect(active()).toBe(500);
    const list = (await call(mine(), 'GET', `/entities/${eid}/addresses`)).json() as { addresses: { address: string }[] };
    expect(list.addresses).toHaveLength(500);
    expect(new Set(list.addresses.map((a) => a.address)).size).toBe(500);
    expect(active(e2)).toBe(0);
  });

  it('the same address in two companies is two independent bindings; unbinding one leaves the other', async () => {
    const e2 = await createCompany(mine(), 'Other');
    const a = await bind('0xabc');
    const b = await call(mine(), 'POST', `/entities/${e2}/addresses`, { address: '0xabc' });
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    const id = (a.json() as { address: { id: string } }).address.id;
    expect((await call(mine(), 'DELETE', `/entities/${eid}/addresses/${id}`)).statusCode).toBe(204);
    expect(active(e2)).toBe(1);
  });

  it("another company's address id under my company's path is 404 and leaves that address bound", async () => {
    const other = await loginAs(app, { email: 'owner2@x.test' });
    const e2 = await createCompany(other.cookie, 'Theirs');
    const theirs = (await call(other.cookie, 'POST', `/entities/${e2}/addresses`, { address: '0xabc' })).json() as { address: { id: string } };
    const before = dump(app._db);
    expect((await call(mine(), 'DELETE', `/entities/${eid}/addresses/${theirs.address.id}`)).statusCode).toBe(404);
    expect((await call(mine(), 'DELETE', `/entities/${e2}/addresses/${theirs.address.id}`)).statusCode).toBe(404);
    expect(dump(app._db)).toBe(before);
    expect(active(e2)).toBe(1);
  });
});

describe('monkey: hostile ids in entity-scoped paths', () => {
  const HOSTILE: Array<[string, string]> = [
    ['dot dot', '..'], ['encoded dot dot', '%2e%2e'], ['encoded slash', '%2F'], ['dot dot slash', '..%2f..%2fetc'], ['encoded NUL', '%00'], ['5000 characters', 'a'.repeat(5000)],
    ['emoji', '%F0%9F%99%82'], ['accented', '%C3%A9'], ['space', '%20'], ['newline', 'x%0Ay'], ['SQL', "%27%20OR%201%3D1%20--"], ['percent', '%25'], ['plus', '+'], ['star', '*'], ['colon', 'a:b'],
    ['broken escape', '%E0%A4%A'], ['semicolon', 'a;b'], ['question mark (encoded)', '%3F'], ['hash (encoded)', '%23'], ['backslash', '%5C'],
  ];
  let eid: string; let theirs: { id: string; invitation: string; address: string; accountId: string; cookie: string };
  beforeEach(async () => {
    eid = await createCompany(mine(), 'Mine');
    const other = await loginAs(app, { email: 'owner2@x.test' });
    const e2 = await createCompany(other.cookie, 'Theirs');
    await call(other.cookie, 'POST', `/entities/${e2}/invitations`, { email: 'target@x.test' });
    const addr = (await call(other.cookie, 'POST', `/entities/${e2}/addresses`, { address: '0xabc' })).json() as { address: { id: string } };
    theirs = {
      id: e2, cookie: other.cookie, accountId: other.accountId, address: addr.address.id,
      invitation: (app._db.prepare('SELECT id FROM invitation WHERE entity_id = ?').get(e2) as { id: string }).id,
    };
  });

  const templates = (id: string): Array<[string, string, unknown?]> => [
    ['GET', `/entities/${id}/members`], ['POST', `/entities/${id}/invitations`, { email: 'z@x.test' }], ['DELETE', `/entities/${id}/invitations/x`],
    ['DELETE', `/entities/${id}/members/x`], ['GET', `/entities/${id}/addresses`], ['POST', `/entities/${id}/addresses`, { address: '0x1' }],
    ['DELETE', `/entities/${id}/addresses/x`], ['GET', `/entities/${id}/journal`], ['GET', `/onboarding/${id}`], ['POST', `/entities/${id}/ingest`, {}],
    ['POST', `/entities/${id}/period/lock`, { periodId: '2026-06' }], ['GET', `/entities/${id}/period/reopen-requests?periodId=2026-06`],
    ['POST', `/entities/${id}/period/reopen-requests`, { periodId: '2026-06', restatementReason: 'x', reasonCode: 'ERROR_CORRECTION' }],
    ['POST', `/entities/${id}/period/reopen-requests/${id}/approve`], ['POST', `/entities/${id}/period/reopen-requests/${id}/close`],
    ['POST', `/events/${id}/classify`, {}], ['POST', `/reviews/${id}/decide`, { finalEventType: 'X', finalPurpose: 'Y' }], ['POST', `/triage/proposals/${id}/accept`, {}],
    ['POST', `/triage/proposals/${id}/reject`, {}], ['POST', `/exceptions/${id}/disposition`, { state: 'resolved', reasonCode: 'RECLASSIFIED' }],
    ['POST', `/entities/${id}/recon-breaks/${id}/disposition`, { state: 'resolved', reasonCode: 'error' }], ['GET', `/entities/${id}/trial-balance?from=2026-06&to=2026-06`],
    ['GET', `/entities/${id}/periods`], ['PATCH', `/entities/${id}/period-settings`, { timezone: 'UTC' }],
  ];

  it.each(HOSTILE)('%s as the company id: every entity-scoped route (also as a signed prepare) answers 400 or 404, never 5xx, and changes nothing', async (_n, id) => {
    const before = dump(app._db); const ch = n('SELECT COUNT(*) AS n FROM auth_challenge');
    for (const [method, url, payload] of templates(id)) {
      for (const headers of [{}, { 'x-action-prepare': '1' }]) {
        const r = await app.rawInject({ method: method as never, url, headers: { cookie: mine(), ...headers, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) }, ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }) });
        expect([400, 404], `${method} ${url.slice(0, 80)} -> ${r.statusCode} ${r.body.slice(0, 120)}`).toContain(r.statusCode);
      }
    }
    expect(dump(app._db)).toBe(before);
    expect(n('SELECT COUNT(*) AS n FROM auth_challenge')).toBe(ch);
  });

  it("another company's real id is answered exactly like an id that does not exist (same status and code), for every entity-scoped route, and nothing of theirs changes", async () => {
    const before = dump(app._db); const ch = n('SELECT COUNT(*) AS n FROM auth_challenge');
    const mk = (id: string) => templates(id);
    const real = mk(theirs.id); const ghost = mk('ent_0000000000000000');
    for (let i = 0; i < real.length; i++) {
      const [method, url, payload] = real[i]!; const [, gurl] = ghost[i]!;
      const send = (u: string) => app.rawInject({ method: method as never, url: u, headers: { cookie: mine(), 'x-action-prepare': '1', ...(payload === undefined ? {} : { 'content-type': 'application/json' }) }, ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }) });
      const a = await send(url); const b = await send(gurl);
      expect([400, 404], `${method} ${url}`).toContain(a.statusCode);
      expect([a.statusCode, code(a)], `${method} ${url}`).toEqual([b.statusCode, code(b)]);
    }
    expect(dump(app._db)).toBe(before);
    expect(n('SELECT COUNT(*) AS n FROM auth_challenge')).toBe(ch);
  });

  it("another company's real event and proposal ids are answered exactly like ids that do not exist; nothing of theirs changes", async () => {
    app._db.prepare(
      "INSERT INTO events (id, entity_id, raw_json, ai_event_type, ai_confidence, ai_reasoning, status, period_id) VALUES ('ev-theirs', ?, ?, 'DIGITAL_ASSET_RECEIPT', 0.4, 'unsure', 'NEEDS_REVIEW', '2026-06')",
    ).run(theirs.id, JSON.stringify({ eventType: 'DIGITAL_ASSET_RECEIPT', amount: '100', entityId: theirs.id }));
    const prop = insertProposal(app._db, {
      exceptionId: 'CLASSIFY_REVIEW:ev-theirs', eventId: 'ev-theirs', entityId: theirs.id, periodId: '2026-06', action: 'deferred', reasonCode: 'PENDING_DOC',
      reasonNote: null, rationale: 'r', confidence: 0.8, model: 'm', createdAt: 1,
    }).id;
    const before = dump(app._db); const ch = n('SELECT COUNT(*) AS n FROM auth_challenge');
    const pairs: Array<[string, string, string, unknown?]> = [
      ['POST', `/reviews/ev-theirs/decide`, `/reviews/ev-nope/decide`, { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'X' }],
      ['POST', `/events/ev-theirs/classify`, `/events/ev-nope/classify`, {}],
      ['POST', `/reviews/ev-theirs/copilot`, `/reviews/ev-nope/copilot`, {}],
      ['POST', `/exceptions/${encodeURIComponent('CLASSIFY_REVIEW:ev-theirs')}/disposition`, `/exceptions/${encodeURIComponent('CLASSIFY_REVIEW:ev-nope')}/disposition`, { state: 'resolved', reasonCode: 'RECLASSIFIED' }],
      ['POST', `/triage/proposals/${prop}/accept`, `/triage/proposals/${prop + 999}/accept`, {}],
      ['POST', `/triage/proposals/${prop}/reject`, `/triage/proposals/${prop + 999}/reject`, {}],
    ];
    for (const [method, real, ghost, payload] of pairs) {
      for (const headers of [{}, { 'x-action-prepare': '1' }]) {
        const send = (u: string) => app.rawInject({ method: method as never, url: u, headers: { cookie: mine(), 'content-type': 'application/json', ...headers }, payload: JSON.stringify(payload) });
        const a = await send(real); const b = await send(ghost);
        expect(a.statusCode, real).toBe(404);
        expect([a.statusCode, code(a)], real).toEqual([b.statusCode, code(b)]);
      }
    }
    expect(dump(app._db)).toBe(before);
    expect(n('SELECT COUNT(*) AS n FROM auth_challenge')).toBe(ch);
    expect(n("SELECT COUNT(*) AS n FROM events WHERE id = 'ev-theirs' AND status = 'NEEDS_REVIEW'")).toBe(1);
  });

  it.each(HOSTILE)('%s as a secondary id (invitation, member, address) under my own company: 400 or 404, never 5xx, nothing changed', async (_n, id) => {
    const before = dump(app._db);
    for (const url of [`/entities/${eid}/invitations/${id}`, `/entities/${eid}/members/${id}`, `/entities/${eid}/addresses/${id}`]) {
      const r = await call(mine(), 'DELETE', url);
      expect([400, 404], `${url.slice(0, 80)} -> ${r.statusCode}`).toContain(r.statusCode);
    }
    expect(dump(app._db)).toBe(before);
  });

  it("another company's real invitation, address and account ids used under MY company's path: 404, and their rows are untouched", async () => {
    const before = dump(app._db);
    for (const url of [`/entities/${eid}/invitations/${theirs.invitation}`, `/entities/${eid}/members/${theirs.accountId}`, `/entities/${eid}/addresses/${theirs.address}`]) {
      const r = await call(mine(), 'DELETE', url);
      expect(r.statusCode, url).toBe(404);
    }
    expect(dump(app._db)).toBe(before);
    expect(openInvites(theirs.id)).toBe(1);
    expect(members(theirs.id)).toBe(1);
    expect(n('SELECT COUNT(*) AS n FROM entity_address WHERE entity_id = ? AND removed_at IS NULL', theirs.id)).toBe(1);
  });

  it("the same real ids under THEIR path, as a non-member: 404, and still nothing changes", async () => {
    const before = dump(app._db);
    for (const url of [`/entities/${theirs.id}/invitations/${theirs.invitation}`, `/entities/${theirs.id}/members/${theirs.accountId}`, `/entities/${theirs.id}/addresses/${theirs.address}`]) {
      expect((await call(mine(), 'DELETE', url)).statusCode, url).toBe(404);
    }
    expect(dump(app._db)).toBe(before);
  });

  it('a company id in the body or query that is not a string (policy routes) is 400 or 404, never 5xx', async () => {
    const before = dump(app._db);
    for (const entity of [null, 5, true, [], {}, '', ' ', '../x', `${'a'.repeat(5000)}`, '\u0000', '🙂', theirs.id, ['acme:pilot-001']]) {
      const r = await app.rawInject({ method: 'PATCH', url: '/policy/policy-set', headers: { cookie: mine(), 'x-action-prepare': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ entity, reason: 'r', changes: {} }) });
      expect([400, 404], `${JSON.stringify(entity)?.slice(0, 40)} -> ${r.statusCode}`).toContain(r.statusCode);
    }
    for (const q of ['', '?entity=', '?entity=..', '?entity=%00', `?entity=${'a'.repeat(5000)}`, `?entity=${theirs.id}`, '?entity=a&entity=b', '?entity[]=a']) {
      const r = await call(mine(), 'GET', `/policy/active${q}`);
      expect([400, 404], `${q.slice(0, 40)} -> ${r.statusCode}`).toContain(r.statusCode);
    }
    expect(dump(app._db)).toBe(before);
  });
});
