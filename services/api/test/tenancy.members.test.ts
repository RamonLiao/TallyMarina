import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildTestApp, TEST_ACCOUNT_ID, TEST_ACCOUNT_EMAIL } from './helpers/app.js';
import { loginAs } from './helpers/auth.js';
import { acceptInvitationsForEmail, seedDemoMembers } from '../src/store/invitationStore.js';

type App = Awaited<ReturnType<typeof buildTestApp>>;
let app: App;
let eid: string;       // company A, created by the default test account
beforeEach(async () => {
  app = await buildTestApp(false);
  eid = await createCompany(app.session.cookie, 'Company A');
});
afterEach(async () => { await app.close(); });

const now = () => app._auth.now();
const call = (cookie: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
  app.rawInject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
const code = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;
async function createCompany(cookie: string, displayName: string): Promise<string> {
  const res = await app.rawInject({ method: 'POST', url: '/entities', headers: { cookie }, payload: { displayName } });
  expect(res.statusCode).toBe(201);
  return (res.json() as { entity: { id: string } }).entity.id;
}
const invite = (cookie: string, entityId: string, email: unknown) => call(cookie, 'POST', `/entities/${entityId}/invitations`, { email: email as string });
const logRows = (entityId: string) => app._db.prepare('SELECT action, actor, subject_email AS subject FROM membership_log WHERE entity_id = ? ORDER BY id').all(entityId);
const memberCount = (entityId: string) => (app._db.prepare('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ?').get(entityId) as { n: number }).n;
const listEntities = (cookie: string) => call(cookie, 'GET', '/entities');
const canRead = async (cookie: string, entityId: string) => (await call(cookie, 'GET', `/entities/${entityId}/journal`)).statusCode;

describe('invitations', () => {
  it('an invited email becomes a member on first login, matched case- and whitespace-insensitively', async () => {
    const res = await invite(app.session.cookie, eid, ' Alice@Corp.com ');
    expect([res.statusCode, res.json()]).toEqual([201, { status: 'invited' }]);
    expect((app._db.prepare('SELECT email FROM invitation WHERE entity_id = ?').get(eid) as { email: string }).email).toBe('alice@corp.com');
    const alice = await loginAs(app, { email: 'alice@corp.com' });
    expect(await canRead(alice.cookie, eid)).toBe(200);
    expect(logRows(eid)).toEqual([
      { action: 'create', actor: TEST_ACCOUNT_EMAIL, subject: TEST_ACCOUNT_EMAIL },
      { action: 'invite', actor: TEST_ACCOUNT_EMAIL, subject: 'alice@corp.com' },
      { action: 'accept', actor: 'alice@corp.com', subject: 'alice@corp.com' },
    ]);
    expect((app._db.prepare('SELECT accepted_at AS a FROM invitation WHERE entity_id = ?').get(eid) as { a: string | null }).a).not.toBeNull();
  });

  it('a second login accepts nothing new and does not fail on the existing membership', async () => {
    await invite(app.session.cookie, eid, 'alice@corp.com');
    const alice = await loginAs(app, { email: 'alice@corp.com' });
    await loginAs(app, { email: 'alice@corp.com' });
    expect(memberCount(eid)).toBe(2);
    expect(logRows(eid).filter((r) => (r as { action: string }).action === 'accept')).toHaveLength(1);
    expect(acceptInvitationsForEmail(app._db, alice.accountId, 'alice@corp.com', now())).toBe(0);
  });

  it('inviting never adds a member directly: an email with an account and one without get byte-identical 201 { status: invited } and an open invitation only', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    const withAccount = await invite(app.session.cookie, eid, 'BOB@corp.com');
    const without = await invite(app.session.cookie, eid, 'nobody@corp.com');
    expect([withAccount.statusCode, without.statusCode]).toEqual([201, 201]);
    expect(withAccount.json()).toEqual({ status: 'invited' });
    expect(withAccount.body).toBe(without.body);
    for (const email of ['bob@corp.com', 'nobody@corp.com']) {
      const row = app._db.prepare('SELECT accepted_at AS a, revoked_at AS r FROM invitation WHERE entity_id = ? AND email = ?').get(eid, email);
      expect(row).toEqual({ a: null, r: null });
    }
    expect(memberCount(eid)).toBe(1);
    expect(await canRead(bob.cookie, eid)).toBe(404);
    expect(logRows(eid).filter((r) => (r as { action: string }).action === 'invite')).toHaveLength(2);
    expect(logRows(eid).filter((r) => (r as { action: string }).action === 'accept')).toHaveLength(0);
  });

  it('an account with a pending invitation joins at its next GET /entities with its existing session, once', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    await invite(app.session.cookie, eid, 'bob@corp.com');
    const first = (await listEntities(bob.cookie)).json() as { entities: { id: string }[] };
    expect(first.entities.map((e) => e.id)).toContain(eid);
    expect(memberCount(eid)).toBe(2);
    expect((app._db.prepare('SELECT accepted_at AS a FROM invitation WHERE entity_id = ?').get(eid) as { a: string | null }).a).not.toBeNull();
    const accepts = () => logRows(eid).filter((r) => (r as { action: string }).action === 'accept');
    expect(accepts()).toEqual([{ action: 'accept', actor: 'bob@corp.com', subject: 'bob@corp.com' }]);
    const logsBefore = logRows(eid).length;
    await listEntities(bob.cookie);
    expect(accepts()).toHaveLength(1);
    expect(logRows(eid)).toHaveLength(logsBefore);
    expect(await canRead(bob.cookie, eid)).toBe(200);
  });

  it('a revoked invitation is not accepted by GET /entities', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    await invite(app.session.cookie, eid, 'bob@corp.com');
    const inv = (app._db.prepare('SELECT id FROM invitation WHERE entity_id = ?').get(eid) as { id: string }).id;
    await call(app.session.cookie, 'DELETE', `/entities/${eid}/invitations/${inv}`);
    const list = (await listEntities(bob.cookie)).json() as { entities: { id: string }[] };
    expect(list.entities.map((e) => e.id)).not.toContain(eid);
    expect(memberCount(eid)).toBe(1);
  });

  it('GET /entities by an account with no pending invitations writes nothing', async () => {
    const counts = () => ['invitation', 'membership', 'membership_log'].map((t) => (app._db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    const before = counts();
    await listEntities(app.session.cookie);
    await listEntities(app.session.cookie);
    expect(counts()).toEqual(before);
  });

  it('409 ALREADY_INVITED for a member, for oneself, or for an open invitation (any casing)', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    await invite(app.session.cookie, eid, 'bob@corp.com');
    expect(bob.accountId).toBeTruthy();
    await invite(app.session.cookie, eid, 'carol@corp.com');
    for (const email of ['bob@corp.com', ' BOB@Corp.com', TEST_ACCOUNT_EMAIL, TEST_ACCOUNT_EMAIL.toUpperCase(), 'carol@corp.com', 'CAROL@corp.com ']) {
      const res = await invite(app.session.cookie, eid, email);
      expect([email, res.statusCode, code(res)]).toEqual([email, 409, 'ALREADY_INVITED']);
    }
    expect((app._db.prepare('SELECT COUNT(*) AS n FROM invitation WHERE entity_id = ?').get(eid) as { n: number }).n).toBe(2);
  });

  it.each([[''], ['   '], ['no-at'], ['a@b@c.com'], ['@corp.com'], ['a@'], ['a@nodot'], ['a b@corp.com'], ['a@cor p.com'], ['a\u0000@corp.com'], [`${'x'.repeat(250)}@a.co`], [42], [null], [undefined]])('400 VALIDATION for email %j', async (email) => {
    const res = await invite(app.session.cookie, eid, email);
    expect([res.statusCode, code(res)]).toEqual([400, 'VALIDATION']);
    expect((app._db.prepare('SELECT COUNT(*) AS n FROM invitation').get() as { n: number }).n).toBe(0);
  });

  it('a revoked invitation does not grant membership on login', async () => {
    await invite(app.session.cookie, eid, 'dave@corp.com');
    const inv = (app._db.prepare('SELECT id FROM invitation WHERE entity_id = ?').get(eid) as { id: string }).id;
    expect((await call(app.session.cookie, 'DELETE', `/entities/${eid}/invitations/${inv}`)).statusCode).toBe(204);
    const dave = await loginAs(app, { email: 'dave@corp.com' });
    expect(await canRead(dave.cookie, eid)).toBe(404);
    expect(memberCount(eid)).toBe(1);
    expect(logRows(eid).map((r) => (r as { action: string }).action)).toEqual(['create', 'invite', 'revoke_invite']);
    // and the email can be invited afresh
    expect((await invite(app.session.cookie, eid, 'dave@corp.com')).statusCode).toBe(201);
  });
});

describe('members', () => {
  it('GET members lists members and open invitations', async () => {
    await invite(app.session.cookie, eid, 'erin@corp.com');
    const res = await call(app.session.cookie, 'GET', `/entities/${eid}/members`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { members: { accountId: string; email: string; joinedAt: string }[]; invitations: { id: string; email: string; invitedBy: string; createdAt: string }[] };
    expect(body.members).toEqual([{ accountId: TEST_ACCOUNT_ID, email: TEST_ACCOUNT_EMAIL, joinedAt: expect.any(String) }]);
    expect(body.invitations).toEqual([{ id: expect.stringMatching(/^inv_/), email: 'erin@corp.com', invitedBy: TEST_ACCOUNT_EMAIL, createdAt: expect.any(String) }]);
  });

  it('any member can remove another; the removed member gets 404 on the next request', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    await invite(app.session.cookie, eid, 'bob@corp.com');
    await listEntities(bob.cookie);
    expect(await canRead(bob.cookie, eid)).toBe(200);
    // bob removes the creator
    expect((await call(bob.cookie, 'DELETE', `/entities/${eid}/members/${TEST_ACCOUNT_ID}`)).statusCode).toBe(204);
    const after = await app.inject({ method: 'GET', url: `/entities/${eid}/journal` });
    const random = await app.inject({ method: 'GET', url: '/entities/ent_ffffffffffffffff/journal' });
    expect([after.statusCode, code(after)]).toEqual([404, 'ENTITY_NOT_FOUND']);
    expect([random.statusCode, code(random)]).toEqual([404, 'ENTITY_NOT_FOUND']);
    expect(logRows(eid).at(-1)).toEqual({ action: 'remove', actor: 'bob@corp.com', subject: TEST_ACCOUNT_EMAIL });
  });

  it('a member may leave (logged as leave) unless they are the last one', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    await invite(app.session.cookie, eid, 'bob@corp.com');
    await listEntities(bob.cookie);
    expect((await call(bob.cookie, 'DELETE', `/entities/${eid}/members/${bob.accountId}`)).statusCode).toBe(204);
    expect(logRows(eid).at(-1)).toEqual({ action: 'leave', actor: 'bob@corp.com', subject: 'bob@corp.com' });
    expect(await canRead(bob.cookie, eid)).toBe(404);
  });

  it('409 LAST_MEMBER when the only member leaves', async () => {
    const res = await call(app.session.cookie, 'DELETE', `/entities/${eid}/members/${TEST_ACCOUNT_ID}`);
    expect([res.statusCode, code(res)]).toEqual([409, 'LAST_MEMBER']);
    expect(memberCount(eid)).toBe(1);
    expect(logRows(eid)).toHaveLength(1); // only 'create'
  });

  it('removing both of two members in sequence: the second is refused and one member remains', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    await invite(app.session.cookie, eid, 'bob@corp.com');
    await listEntities(bob.cookie);
    expect((await call(app.session.cookie, 'DELETE', `/entities/${eid}/members/${bob.accountId}`)).statusCode).toBe(204);
    const second = await call(app.session.cookie, 'DELETE', `/entities/${eid}/members/${TEST_ACCOUNT_ID}`);
    expect([second.statusCode, code(second)]).toEqual([409, 'LAST_MEMBER']);
    expect(memberCount(eid)).toBe(1);
  });

  it('404 MEMBER_NOT_FOUND / INVITATION_NOT_FOUND for random ids, and an accepted invitation cannot be revoked', async () => {
    const m = await call(app.session.cookie, 'DELETE', `/entities/${eid}/members/acc_nope`);
    const i = await call(app.session.cookie, 'DELETE', `/entities/${eid}/invitations/inv_nope`);
    expect([m.statusCode, code(m)]).toEqual([404, 'MEMBER_NOT_FOUND']);
    expect([i.statusCode, code(i)]).toEqual([404, 'INVITATION_NOT_FOUND']);
    await invite(app.session.cookie, eid, 'alice@corp.com');
    await loginAs(app, { email: 'alice@corp.com' });
    const invId = (app._db.prepare('SELECT id FROM invitation WHERE entity_id = ?').get(eid) as { id: string }).id;
    const done = await call(app.session.cookie, 'DELETE', `/entities/${eid}/invitations/${invId}`);
    expect([done.statusCode, code(done)]).toEqual([404, 'INVITATION_NOT_FOUND']);
  });

  it('non-members get the same 404 as for a random company on every members route', async () => {
    const outsider = await loginAs(app, { email: 'out@x.test' });
    const mk = async (u: (id: string) => [ 'GET' | 'POST' | 'DELETE', string, object? ]) => {
      const real = u(eid); const fake = u('ent_ffffffffffffffff');
      const a = await call(outsider.cookie, real[0], real[1], real[2]); const b = await call(outsider.cookie, fake[0], fake[1], fake[2]);
      expect([a.statusCode, code(a)]).toEqual([404, 'ENTITY_NOT_FOUND']);
      expect([b.statusCode, code(b)]).toEqual([404, 'ENTITY_NOT_FOUND']);
    };
    await mk((id) => ['GET', `/entities/${id}/members`]);
    await mk((id) => ['POST', `/entities/${id}/invitations`, { email: 'z@z.test' }]);
    await mk((id) => ['DELETE', `/entities/${id}/invitations/inv_x`]);
    await mk((id) => ['DELETE', `/entities/${id}/members/${TEST_ACCOUNT_ID}`]);
    expect(memberCount(eid)).toBe(1);
  });
});

describe('own path, foreign object id', () => {
  let eb: string;      // company B, owned by another account
  let other: Awaited<ReturnType<typeof loginAs>>;
  let invB: string;
  beforeEach(async () => {
    other = await loginAs(app, { email: 'owner-b@x.test' });
    eb = await createCompany(other.cookie, 'Company B');
    await invite(other.cookie, eb, 'pending-b@x.test');
    invB = (app._db.prepare('SELECT id FROM invitation WHERE entity_id = ?').get(eb) as { id: string }).id;
  });
  const snapshotB = () => JSON.stringify([
    app._db.prepare('SELECT * FROM invitation WHERE entity_id = ? ORDER BY id').all(eb),
    app._db.prepare('SELECT * FROM membership WHERE entity_id = ? ORDER BY account_id').all(eb),
    app._db.prepare('SELECT * FROM membership_log WHERE entity_id = ? ORDER BY id').all(eb),
  ]);

  it("revoking company B's invitation through company A's path answers exactly like a random invitation id and leaves B untouched", async () => {
    const before = snapshotB();
    const foreign = await call(app.session.cookie, 'DELETE', `/entities/${eid}/invitations/${invB}`);
    const random = await call(app.session.cookie, 'DELETE', `/entities/${eid}/invitations/inv_0000000000000000`);
    expect([foreign.statusCode, code(foreign)]).toEqual([404, 'INVITATION_NOT_FOUND']);
    expect(foreign.json()).toEqual({ error: { code: 'INVITATION_NOT_FOUND', message: (foreign.json() as { error: { message: string } }).error.message } });
    expect(foreign.statusCode).toBe(random.statusCode);
    expect(snapshotB()).toBe(before);
  });

  it("removing an account that is a member only of company B through company A's path answers like a random account id and leaves B untouched", async () => {
    const before = snapshotB();
    const foreign = await call(app.session.cookie, 'DELETE', `/entities/${eid}/members/${other.accountId}`);
    const random = await call(app.session.cookie, 'DELETE', `/entities/${eid}/members/acc_0000000000000000`);
    expect([foreign.statusCode, code(foreign)]).toEqual([404, 'MEMBER_NOT_FOUND']);
    expect([random.statusCode, code(random)]).toEqual([404, 'MEMBER_NOT_FOUND']);
    expect(snapshotB()).toBe(before);
    expect(memberCount(eb)).toBe(1);
  });
});

describe('membership_log', () => {
  it('every invite, accept, revoke, remove and leave writes exactly one row with the acting email', async () => {
    await invite(app.session.cookie, eid, 'a@corp.com');           // invite
    await invite(app.session.cookie, eid, 'b@corp.com');           // invite
    const a = await loginAs(app, { email: 'a@corp.com' });         // accept (actor a)
    const inv = (app._db.prepare("SELECT id FROM invitation WHERE email = 'b@corp.com'").get() as { id: string }).id;
    await call(app.session.cookie, 'DELETE', `/entities/${eid}/invitations/${inv}`); // revoke_invite
    await call(app.session.cookie, 'DELETE', `/entities/${eid}/members/${a.accountId}`); // remove
    const c = await loginAs(app, { email: 'c@corp.com' });
    await invite(app.session.cookie, eid, 'c@corp.com');           // invite
    await listEntities(c.cookie);                                  // accept (actor c, at the next listing)
    await call(c.cookie, 'DELETE', `/entities/${eid}/members/${c.accountId}`);           // leave
    expect(logRows(eid)).toEqual([
      { action: 'create', actor: TEST_ACCOUNT_EMAIL, subject: TEST_ACCOUNT_EMAIL },
      { action: 'invite', actor: TEST_ACCOUNT_EMAIL, subject: 'a@corp.com' },
      { action: 'invite', actor: TEST_ACCOUNT_EMAIL, subject: 'b@corp.com' },
      { action: 'accept', actor: 'a@corp.com', subject: 'a@corp.com' },
      { action: 'revoke_invite', actor: TEST_ACCOUNT_EMAIL, subject: 'b@corp.com' },
      { action: 'remove', actor: TEST_ACCOUNT_EMAIL, subject: 'a@corp.com' },
      { action: 'invite', actor: TEST_ACCOUNT_EMAIL, subject: 'c@corp.com' },
      { action: 'accept', actor: 'c@corp.com', subject: 'c@corp.com' },
      { action: 'leave', actor: 'c@corp.com', subject: 'c@corp.com' },
    ]);
  });
});

describe('seedDemoMembers', () => {
  it('creates open invitations once, skips members and open invitations, and is idempotent', async () => {
    await invite(app.session.cookie, eid, 'open@corp.com');
    seedDemoMembers(app._db, eid, [TEST_ACCOUNT_EMAIL, ' Open@Corp.com', 'Demo1@Corp.com', 'demo2@corp.com', 'demo1@corp.com'], now());
    seedDemoMembers(app._db, eid, ['demo1@corp.com', 'demo2@corp.com'], now());
    const rows = app._db.prepare('SELECT email, invited_by AS by FROM invitation WHERE entity_id = ? AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY email').all(eid);
    expect(rows).toEqual([
      { email: 'demo1@corp.com', by: 'seed' }, { email: 'demo2@corp.com', by: 'seed' },
      { email: 'open@corp.com', by: TEST_ACCOUNT_EMAIL },
    ]);
    const demo = await loginAs(app, { email: 'DEMO1@corp.com' });
    expect(await canRead(demo.cookie, eid)).toBe(200);
  });

  it('logs one invite row with actor seed per seeded invitation, and a second seed adds none', () => {
    const seedLogs = () => app._db.prepare("SELECT action, actor, subject_email AS subject FROM membership_log WHERE entity_id = ? AND actor = 'seed' ORDER BY id").all(eid);
    seedDemoMembers(app._db, eid, ['d1@corp.com', 'd2@corp.com'], now());
    expect(seedLogs()).toEqual([
      { action: 'invite', actor: 'seed', subject: 'd1@corp.com' }, { action: 'invite', actor: 'seed', subject: 'd2@corp.com' },
    ]);
    seedDemoMembers(app._db, eid, ['d1@corp.com', 'd2@corp.com'], now());
    expect(seedLogs()).toHaveLength(2);
  });

  const invCount = () => (app._db.prepare("SELECT COUNT(*) AS n FROM invitation WHERE email = 'bob@corp.com'").get() as { n: number }).n;

  it('does not re-invite a demo member who was later removed: the removal survives a restart', async () => {
    seedDemoMembers(app._db, eid, ['bob@corp.com'], now());
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    expect(await canRead(bob.cookie, eid)).toBe(200);
    expect((await call(app.session.cookie, 'DELETE', `/entities/${eid}/members/${bob.accountId}`)).statusCode).toBe(204);
    seedDemoMembers(app._db, eid, ['bob@corp.com'], now());
    await loginAs(app, { email: 'bob@corp.com' });
    expect(await canRead(bob.cookie, eid)).toBe(404);
    expect(invCount()).toBe(1);
  });

  it('does not re-invite a demo member whose seed invitation was revoked', async () => {
    seedDemoMembers(app._db, eid, ['bob@corp.com'], now());
    const inv = (app._db.prepare("SELECT id FROM invitation WHERE email = 'bob@corp.com'").get() as { id: string }).id;
    await call(app.session.cookie, 'DELETE', `/entities/${eid}/invitations/${inv}`);
    seedDemoMembers(app._db, eid, ['bob@corp.com'], now());
    expect(invCount()).toBe(1);
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    expect(await canRead(bob.cookie, eid)).toBe(404);
  });
});
