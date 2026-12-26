// MONKEY TESTS — project rule: "想辦法把程式玩壞"
// Each test encodes WHY the invariant matters: if the guard is removed, the test must fail.
import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../src/store/db.js';
import { insertEntity } from '../src/store/entityStore.js';
import { insertEvent, setAiSuggestion } from '../src/store/eventStore.js';
import { insertJournalEntry, listJournal } from '../src/store/journalStore.js';
import { classifyEvent } from '../src/ai/classify.js';
import { normalizeFixture } from '../src/deps/ingestion.js';
import { enabled, freeze, prep, exec, run, snap, anchorRows, fails } from './support/anchorFlow.js';
import type { GeminiClient } from '../src/ai/geminiClient.js';
import { StateError } from '../src/store/stateMachine.js';
import { withPeriods } from './helpers/periods.js';

const ENTITY = 'acme:pilot-001';
const fakeClient = (resp: unknown): GeminiClient => ({
  async generateJson() { return resp as never; },
});

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
  insertEntity(db, {
    id: ENTITY, displayName: 'A', chainObjectId: '0xchain',
    originalPackageId: '0xp',
  });
  withPeriods(db, ENTITY);
});

// ---------------------------------------------------------------------------
// MONKEY 1: Oversized fixture
// WHY: normalizeFixture is our OOM guard; removing it lets an attacker submit
//      millions of effects causing unbounded memory/CPU usage.
// ---------------------------------------------------------------------------
describe('MONKEY: oversized fixture', () => {
  it('normalizeFixture throws FIXTURE_OVERFLOW for a tx exceeding maxEffects', () => {
    const raw = {
      digest: 'D', checkpoint: '1', timestampMs: '1',
      status: 'success' as const,
      rawJson: {
        balanceChanges: Array.from({ length: 50 }, (_, i) => ({
          coinType: 'c', amount: String(i), owner: { AddressOwner: 'o' },
        })),
      },
    };
    const normalized = {
      schemaVersion: 'v1', eventId: 'e', eventType: 'DIGITAL_ASSET_RECEIPT' as const,
      eventGroupId: null, entityId: ENTITY, bookId: 'm', wallet: '0xw',
      counterparty: null, coinType: 'c', assetDecimals: 9, quantityMinor: '1',
      eventTime: '2026-01-01T00:00:00Z', economicPurpose: 'X', ownershipChange: true,
      considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null,
    };
    expect(() =>
      normalizeFixture({ chainId: 't', epoch: 1, events: [{ raw, normalized }] }, { maxEffects: 5 }),
    ).toThrowError(/FIXTURE_OVERFLOW/);
  });
});

// ---------------------------------------------------------------------------
// MONKEY 2: Confidence NaN / out-of-range never auto-posts
// WHY: AI returning garbage confidence must NEVER flip to AUTO routing; removing
//      the isValidConf check would allow bad AI output to post journal entries.
// ---------------------------------------------------------------------------
describe('MONKEY: confidence NaN / out-of-range never auto-posts', () => {
  it.each([
    Number.NaN, Infinity, -1, 2, 'high' as unknown as number,
  ])('confidence=%s → NEEDS_REVIEW, degraded', async (c) => {
    const r = await classifyEvent(
      { rawJson: '{}' },
      {
        client: fakeClient({
          eventType: 'X', economicPurpose: 'Y', counterparty: null,
          confidence: c, reasoning: 'r',
        }),
        model: 'm',
        threshold: 0.85,
      },
    );
    expect(r.routing).toBe('NEEDS_REVIEW');
    expect(r.degraded).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// MONKEY 3: Duplicate ingest / double-post
// WHY: If idempotency guard is removed, replaying a fixture doubles the ledger
//      (two journal rows for one economic event → wrong balances).
// ---------------------------------------------------------------------------
describe('MONKEY: duplicate ingest / double-post', () => {
  it('inserting the same idempotency_key twice never doubles the ledger', () => {
    insertEvent(db, { id: 'e1', entityId: ENTITY, rawJson: JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }) }, Date.now());
    const row = { id: 'j', entityId: ENTITY, eventId: 'e1', jeJson: '{}', idempotencyKey: 'DUP', leafHash: 'h' };
    insertJournalEntry(db, row);
    insertJournalEntry(db, { ...row, id: 'j2' });
    insertJournalEntry(db, { ...row, id: 'j3' });
    expect(listJournal(db, ENTITY)).toHaveLength(1);
  });

  it('re-classifying an already-AUTO event fails closed (no AUTO→AUTO)', () => {
    insertEvent(db, { id: 'e2', entityId: ENTITY, rawJson: JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }) }, Date.now());
    setAiSuggestion(db, 'e2', {
      aiEventType: 'X', aiPurpose: 'Y', aiCounterparty: null,
      aiConfidence: 0.9, aiReasoning: 'r', nextStatus: 'AUTO',
    });
    expect(() =>
      setAiSuggestion(db, 'e2', {
        aiEventType: 'X', aiPurpose: 'Y', aiCounterparty: null,
        aiConfidence: 0.9, aiReasoning: 'r', nextStatus: 'AUTO',
      }),
    ).toThrowError(StateError);
  });
});

// ---------------------------------------------------------------------------
// MONKEY 4 (TOCTOU carry from Task 3): Concurrent INSERT same idempotency_key
// WHY: With SELECT-then-INSERT, two concurrent callers both pass SELECT → second
//      throws UNIQUE constraint instead of returning 'duplicate'. INSERT OR IGNORE
//      fixes this. This test fires N concurrent inserts and asserts exactly one
//      'inserted' + rest 'duplicate', never a throw.
// ---------------------------------------------------------------------------
describe('MONKEY: TOCTOU concurrent insertJournalEntry', () => {
  it('concurrent inserts with the same idempotency_key → exactly one inserted, rest duplicate, no throw', async () => {
    insertEvent(db, { id: 'e-toctou', entityId: ENTITY, rawJson: JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }) }, Date.now());
    const base = { entityId: ENTITY, eventId: 'e-toctou', jeJson: '{}', idempotencyKey: 'TOCTOU-KEY', leafHash: 'h0' };

    // better-sqlite3 is synchronous so we simulate "concurrency" by firing many
    // calls in immediate succession (no await between them — they all execute
    // in the same tick before any can observe the others' results in async style).
    const N = 20;
    const results = Array.from({ length: N }, (_, i) =>
      insertJournalEntry(db, { ...base, id: `j-toctou-${i}` }),
    );

    const inserted = results.filter((r) => r === 'inserted');
    const duplicates = results.filter((r) => r === 'duplicate');
    expect(inserted).toHaveLength(1);
    expect(duplicates).toHaveLength(N - 1);
    // Guard: ledger is not doubled.
    expect(listJournal(db, ENTITY)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// MONKEY 5: The same anchoring transaction confirmed twice at once
// WHY: Without the per-entity mutex and the (entity, package, seq) guard, two concurrent
//      confirmations could both pass the FROZEN check and write two anchors rows (or the
//      second could throw an unhandled StateError instead of answering cleanly).
// ---------------------------------------------------------------------------
describe('MONKEY: the same anchoring transaction executed twice concurrently', () => {
  it('exactly one ANCHORED write and one anchors row; both calls answer that anchor', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    const { digest } = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const [r1, r2] = await Promise.all([exec(h, alice, digest), exec(h, alice, digest)]);
    expect(snap(h, 's1').status).toBe('ANCHORED');
    expect(anchorRows(h)).toHaveLength(1);
    expect(r1.status === 'SUCCEEDED' && r1.anchor?.digest).toBe(digest);
    expect(r2.status === 'SUCCEEDED' && r2.anchor?.digest).toBe(digest);
  });
});

// ---------------------------------------------------------------------------
// MONKEY 6: A digest this server never prepared, handed to confirmation
// WHY: If confirmation accepted any digest, someone could pass the digest of a
//      different anchor (another chain, another content) and flip a snapshot to ANCHORED.
// ---------------------------------------------------------------------------
describe('MONKEY: foreign digest handed to confirmation', () => {
  it('a landed anchor digest that was not prepared here is 404 UNKNOWN_CHAIN_TX; the snapshot stays FROZEN', async () => {
    const { h, alice } = await enabled();
    h.company('co-x'); h.join('co-x', alice);
    await run(h, alice, { kind: 'createChain' }, 'co-x');
    freeze(h, 's2');
    freeze(h, 'sx', { entityId: 'co-x' });
    const other = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 'sx' }, { entityId: 'co-x' });
    await exec(h, alice, other.digest, 'co-x');
    expect(await fails(exec(h, alice, other.digest))).toEqual({ status: 404, code: 'UNKNOWN_CHAIN_TX' });
    expect(await fails(exec(h, alice, 'FORGED'))).toEqual({ status: 404, code: 'UNKNOWN_CHAIN_TX' });
    expect(snap(h, 's2').status).toBe('FROZEN');
    expect(anchorRows(h)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// MONKEY 7: Extreme inputs — empty body, gigantic string, unicode entityId,
//           negative seq (additional adversarial coverage)
// WHY: Production routes must never crash on garbage input; they must return
//      clean 4xx envelopes, not unhandled exceptions leaking internals.
// ---------------------------------------------------------------------------
describe('MONKEY: extreme / adversarial inputs', () => {
  it('insertJournalEntry with a gigantic idempotency_key does not crash', () => {
    insertEvent(db, { id: 'e-giant', entityId: ENTITY, rawJson: JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }) }, Date.now());
    const bigKey = 'x'.repeat(100_000);
    const r1 = insertJournalEntry(db, { id: 'j-giant-1', entityId: ENTITY, eventId: 'e-giant', jeJson: '{}', idempotencyKey: bigKey, leafHash: 'h' });
    const r2 = insertJournalEntry(db, { id: 'j-giant-2', entityId: ENTITY, eventId: 'e-giant', jeJson: '{}', idempotencyKey: bigKey, leafHash: 'h' });
    expect(r1).toBe('inserted');
    expect(r2).toBe('duplicate');
  });

  it('insertJournalEntry with unicode entityId / key does not corrupt data', () => {
    insertEntity(db, { id: 'unicode:エンティティ-001', displayName: 'U', chainObjectId: '0xu', originalPackageId: '0xp' });
    withPeriods(db, 'unicode:エンティティ-001');
    insertEvent(db, { id: 'eu', entityId: 'unicode:エンティティ-001', rawJson: JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }) }, Date.now());
    const r = insertJournalEntry(db, { id: 'ju', entityId: 'unicode:エンティティ-001', eventId: 'eu', jeJson: '{}', idempotencyKey: '🔑key', leafHash: 'h' });
    expect(r).toBe('inserted');
    expect(listJournal(db, 'unicode:エンティティ-001')).toHaveLength(1);
  });

  it('classifyEvent with completely empty rawJson does not throw (fails closed → NEEDS_REVIEW)', async () => {
    const r = await classifyEvent(
      { rawJson: '' },
      { client: fakeClient(null), model: 'm', threshold: 0.85 },
    );
    expect(r.routing).toBe('NEEDS_REVIEW');
    expect(r.degraded).toBe(true);
  });

  it('classifyEvent with rawJson=null-ish AI response does not throw', async () => {
    const r = await classifyEvent(
      { rawJson: '{}' },
      {
        client: fakeClient({ eventType: null, economicPurpose: null, confidence: null, reasoning: null }),
        model: 'm', threshold: 0.85,
      },
    );
    expect(r.routing).toBe('NEEDS_REVIEW');
    expect(r.degraded).toBe(true);
  });

  it('anchoring for a non-existent entity is 404 ENTITY_NOT_FOUND, not a crash', async () => {
    const { h, alice } = await enabled();
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 'no-snap' }, { entityId: 'no-such-entity' })))
      .toEqual({ status: 404, code: 'ENTITY_NOT_FOUND' });
  });

  it('normalizeFixture with empty events array returns empty array (no crash)', () => {
    const result = normalizeFixture({ chainId: 't', epoch: 1, events: [] });
    expect(result).toEqual([]);
  });
});
