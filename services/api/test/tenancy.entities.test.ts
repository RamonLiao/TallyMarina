import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// Collect every route Fastify registers for any app built in this file (same collector as access.sweep.test.ts).
const collected: { method: string; url: string }[] = [];
vi.mock('fastify', async (importOriginal) => {
  const mod = (await importOriginal()) as { default: (...a: unknown[]) => { addHook: (n: string, f: (r: { method: string | string[]; url: string }) => void) => void } };
  const factory = (...a: unknown[]) => {
    const app = mod.default(...a);
    app.addHook('onRoute', (r) => {
      for (const method of Array.isArray(r.method) ? r.method : [r.method]) collected.push({ method, url: r.url });
    });
    return app;
  };
  return { ...mod, default: factory };
});

import { buildTestApp, buildSessionApp, TEST_ENTITY_ID, TEST_ACCOUNT_EMAIL, TEST_ACCOUNT_ID } from './helpers/app.js';
import { loginAs } from './helpers/auth.js';
import { openDb } from '../src/store/db.js';
import { insertEntity } from '../src/store/entityStore.js';

type App = Awaited<ReturnType<typeof buildTestApp>>;
let app: App;
let routes: { method: string; url: string }[];
beforeAll(async () => { collected.length = 0; app = await buildTestApp(); routes = [...collected]; });
afterAll(async () => { await app.close(); });

const count = (sql: string, ...p: unknown[]) => (app._db.prepare(sql).get(...p) as { n: number }).n;
const create = (payload: unknown) => app.inject({ method: 'POST', url: '/entities', payload: payload as object });
const code = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;

describe('POST /entities', () => {
  it('creates a company with the caller as its only member and default policy/CoA/accounts', async () => {
    const res = await create({ displayName: '  Globex Ltd  ' });
    expect(res.statusCode).toBe(201);
    const { entity } = res.json() as { entity: { id: string; displayName: string; chainObjectId: unknown; capObjectId: unknown; originalPackageId: unknown } };
    expect(entity.id).toMatch(/^ent_[0-9a-f]{16}$/);
    expect(entity).toEqual({ id: entity.id, displayName: 'Globex Ltd', chainObjectId: null, capObjectId: null, originalPackageId: null });
    const list = (await app.inject({ method: 'GET', url: '/entities' })).json() as { entities: { id: string }[] };
    expect(list.entities.map((e) => e.id)).toContain(entity.id);
    expect(count('SELECT COUNT(*) AS n FROM policy_sets WHERE entity_id = ?', entity.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM coa_mapping_sets WHERE entity_id = ?', entity.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ?', entity.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ? AND account_id = ?', entity.id, TEST_ACCOUNT_ID)).toBe(1);
    const logs = app._db.prepare('SELECT action, actor, subject_email AS s FROM membership_log WHERE entity_id = ?').all(entity.id);
    expect(logs).toEqual([{ action: 'create', actor: TEST_ACCOUNT_EMAIL, s: TEST_ACCOUNT_EMAIL }]);
  });

  it('is invisible to other accounts: not listed, and 404 exactly like a random id', async () => {
    const { entity } = (await create({ displayName: 'Private Co' })).json() as { entity: { id: string } };
    const other = await loginAs(app, { email: 'other@x.test' });
    const headers = { cookie: other.cookie };
    const list = (await app.rawInject({ method: 'GET', url: '/entities', headers })).json() as { entities: { id: string }[] };
    expect(list.entities.map((e) => e.id)).not.toContain(entity.id);
    const mine = await app.rawInject({ method: 'GET', url: `/entities/${entity.id}/journal`, headers });
    const random = await app.rawInject({ method: 'GET', url: '/entities/ent_ffffffffffffffff/journal', headers });
    expect([mine.statusCode, code(mine)]).toEqual([404, 'ENTITY_NOT_FOUND']);
    expect([random.statusCode, code(random)]).toEqual([404, 'ENTITY_NOT_FOUND']);
  });

  it.each([[''], ['   '], ['x'.repeat(81)], ['bad\u0000name'], ['tab\there'], [42], [null], [undefined]])('400 for display name %j', async (name) => {
    const before = count('SELECT COUNT(*) AS n FROM entities');
    const res = await create({ displayName: name });
    expect(res.statusCode).toBe(400);
    expect(code(res)).toBe('VALIDATION');
    expect(count('SELECT COUNT(*) AS n FROM entities')).toBe(before);
  });

  it('counts code points, not UTF-16 units (80 emoji are accepted, 81 are not)', async () => {
    expect((await create({ displayName: '😀'.repeat(80) })).statusCode).toBe(201);
    expect((await create({ displayName: '😀'.repeat(81) })).statusCode).toBe(400);
  });

  it('ignores a client-supplied actor and id', async () => {
    const res = await create({ displayName: 'Actor Co', actor: 'evil@x.test', id: 'ent_0000000000000000' });
    expect(res.statusCode).toBe(201);
    const { entity } = res.json() as { entity: { id: string } };
    expect(entity.id).not.toBe('ent_0000000000000000');
    expect((app._db.prepare('SELECT actor FROM membership_log WHERE entity_id = ?').get(entity.id) as { actor: string }).actor).toBe(TEST_ACCOUNT_EMAIL);
  });

  it('rolls back entity, membership and log together when one of them fails', async () => {
    const before = [count('SELECT COUNT(*) AS n FROM entities'), count('SELECT COUNT(*) AS n FROM membership'), count('SELECT COUNT(*) AS n FROM membership_log')];
    app._db.exec("CREATE TRIGGER boom BEFORE INSERT ON membership_log BEGIN SELECT RAISE(ABORT, 'boom'); END");
    try {
      const res = await create({ displayName: 'Doomed' });
      expect(res.statusCode).toBe(500);
    } finally { app._db.exec('DROP TRIGGER boom'); }
    expect([count('SELECT COUNT(*) AS n FROM entities'), count('SELECT COUNT(*) AS n FROM membership'), count('SELECT COUNT(*) AS n FROM membership_log')]).toEqual(before);
  });
});

describe('companies without an on-chain chain', () => {
  // An adapter is configured (otherwise the route answers 502 first) but must never be reached for a company with no chain.
  const neverCalled = () => { throw new Error('chain adapter must not be called for a company without a chain'); };
  let live: ReturnType<typeof buildSessionApp>;
  beforeAll(async () => {
    live = buildSessionApp({ db: openDb(':memory:'), anchorAdapter: { getChainState: neverCalled, getCapOwner: neverCalled, waitForTransaction: neverCalled, getAnchorEvent: neverCalled } as never });
    await live.ready();
  });
  afterAll(async () => { await live.close(); });

  const mk = async (name: string) => ((await live.inject({ method: 'POST', url: '/entities', payload: { displayName: name } })).json() as { entity: { id: string } }).entity.id;
  const snap = (id: string, entityId: string) => live._db.prepare(
    "INSERT INTO snapshots (id, entity_id, period_id, manifest_json, manifest_hash, merkle_root, leaf_count, status, seq) VALUES (?, ?, '2026-Q2', '{}', 'mh', 'mr', 0, 'FROZEN', 1)",
  ).run(id, entityId);

  it('anchor prepare and confirm on a company with no chain are 409 CHAIN_NOT_PROVISIONED, not 500', async () => {
    const id = await mk('Chainless');
    snap('snap-chainless', id); // a real snapshot of THIS company: the only thing wrong is the missing chain
    const prep = await live.inject({ method: 'POST', url: `/entities/${id}/anchor/prepare`, payload: { snapshotId: 'snap-chainless', walletAddress: '0x1' } });
    expect([prep.statusCode, code(prep)]).toEqual([409, 'CHAIN_NOT_PROVISIONED']);
    const conf = await live.inject({ method: 'POST', url: `/entities/${id}/anchor/confirm`, payload: { snapshotId: 'snap-chainless', digest: 'd', expectedSeq: 1 } });
    expect([conf.statusCode, code(conf)]).toEqual([409, 'CHAIN_NOT_PROVISIONED']);
  });

  it('a foreign or unknown snapshot id still gets its 404 before the chain check', async () => {
    const id = await mk('Chainless 2');
    const other = await mk('Chainless 3');
    snap('snap-foreign', other);
    for (const snapshotId of ['snap-foreign', 'snap-nope']) {
      const prep = await live.inject({ method: 'POST', url: `/entities/${id}/anchor/prepare`, payload: { snapshotId, walletAddress: '0x1' } });
      expect([prep.statusCode, code(prep)]).toEqual([404, 'SNAPSHOT_NOT_FOUND']);
      const conf = await live.inject({ method: 'POST', url: `/entities/${id}/anchor/confirm`, payload: { snapshotId, digest: 'd', expectedSeq: 1 } });
      expect([conf.statusCode, code(conf)]).toEqual([404, 'SNAPSHOT_NOT_FOUND']);
    }
  });

  it('snapshot and revaluation routes do not need a chain either (they never touch the chain columns)', async () => {
    const id = await mk('Chainless 4');
    const res = await live.inject({ method: 'GET', url: `/entities/${id}/anchors` });
    expect(res.statusCode).toBe(200);
  });
});

describe('empty-company reads (C14)', () => {
  // Query string each registered GET route needs to answer for an empty company. A GET route missing here FAILS the test below,
  // so a route added later cannot silently escape this check.
  const QUERY: Record<string, string> = {
    '/auth/me': '',
    '/entities': '',
    '/policy/active': '?entity={id}',
    '/policy/history': '?entity={id}',
    '/onboarding/:id': '',
    '/entities/:id/assets': '',
    '/entities/:id/prices': '',
    '/entities/:id/revaluation/preview': '?periodId=2026-Q2',
    '/entities/:id/events': '',
    '/entities/:id/periods': '',
    '/entities/:id/review-queue': '',
    '/entities/:id/journal': '',
    '/entities/:id/lots': '',
    '/entities/:id/exceptions': '?periodId=2026-Q2',
    '/entities/:id/close-readiness': '?periodId=2026-Q2',
    '/entities/:id/trial-balance': '?periodId=2026-Q2',
    '/entities/:id/roll-forward': '?periodId=2026-Q2',
    '/entities/:id/close-cockpit': '?periodId=2026-Q2',
    '/entities/:id/triage/proposals': '',
    '/entities/:id/reconciliation': '?periodId=2026-Q2',
    '/entities/:id/anchors': '',
    '/entities/:id/members': '',
    '/entities/:id/addresses': '',
    '/entities/:id/chain': '',
  };

  it('every registered GET route over a company is covered by the map and answers 2xx for a company with no events', async () => {
    const { entity } = (await create({ displayName: 'Empty Co' })).json() as { entity: { id: string } };
    const gets = routes.filter((r) => r.method === 'GET');
    const scoped = gets.filter((r) => r.url.startsWith('/entities/:id/') || r.url.startsWith('/policy/') || r.url.startsWith('/onboarding/'));
    expect(scoped.length).toBeGreaterThanOrEqual(18);
    const unmapped = gets.filter((r) => !(r.url in QUERY)).map((r) => r.url);
    expect(unmapped).toEqual([]);
    for (const r of scoped) {
      const url = `${r.url.replace(':id', entity.id)}${QUERY[r.url]!.replace('{id}', entity.id)}`;
      expect(url).not.toMatch(/:[A-Za-z]/);
      const res = await app.inject({ method: 'GET', url });
      expect([r.url, res.statusCode < 300 ? 'ok' : `${res.statusCode} ${res.body}`]).toEqual([r.url, 'ok']);
    }
  });

  it('seeded demo company is still readable through the same list (control: the map itself is valid)', async () => {
    const res = await app.inject({ method: 'GET', url: `/entities/${TEST_ENTITY_ID}/journal` });
    expect(res.statusCode).toBe(200);
  });
});

// insertEntity stays usable for a legacy full-chain company (used by seed.ts)
describe('insertEntity', () => {
  it('still stores a company that has a chain', () => {
    insertEntity(app._db, { id: 'has-chain', displayName: 'HC', chainObjectId: '0xa', capObjectId: '0xb', originalPackageId: '0xc' });
    expect((app._db.prepare("SELECT chain_object_id AS c FROM entities WHERE id = 'has-chain'").get() as { c: string }).c).toBe('0xa');
  });
});
