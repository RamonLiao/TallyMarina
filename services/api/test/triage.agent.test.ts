import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../src/store/db.js';
import { seedEntity, seedSnapshot } from './helpers.js';
import { cfg } from './helpers/app.js';
import type { GeminiClient } from '../src/ai/geminiClient.js';
import type { Exception } from '../src/exceptions/types.js';
import { applyDisposition } from '../src/exceptions/disposition.js';
import { lockPeriod } from '../src/periodLock/store.js';
import { insertProposal, decideProposal, listProposals } from '../src/store/proposalStore.js';
import { validateProposal, runTriageOnce } from '../src/triage/agent.js';
import { OffMemory } from '../src/triage/memory/offMemory.js';
import { markLocked } from './helpers/periods.js';

const E = 'acme:pilot-001';
const P = '2026-06';

// NEEDS_REVIEW event → CLASSIFY_REVIEW exception in collectExceptions.
function seedReviewEvent(db: Db, id: string, amount = '100') {
  db.prepare(
    "INSERT INTO events (id, entity_id, raw_json, ai_event_type, ai_confidence, ai_reasoning, status, period_id) VALUES (?, ?, ?, 'DIGITAL_ASSET_RECEIPT', 0.4, 'unsure', 'NEEDS_REVIEW', ?)",
  ).run(id, E, JSON.stringify({ eventType: 'DIGITAL_ASSET_RECEIPT', amount, entityId: E }), P);
}

const ex = (over: Partial<Exception> = {}): Exception => ({
  exceptionId: 'CLASSIFY_REVIEW:ev-1', category: 'CLASSIFY_REVIEW', eventId: 'ev-1',
  severity: 2, reason: 'r', amount: '100', ai: null, ...over,
});

const good = { action: 'deferred', reasonCode: 'PENDING_DOC', reasonNote: null, rationale: 'why', confidence: 0.8 };

// HONEST mock: echoes the real exceptionId from the prompt; throws if the prompt shape changed.
function proposingClient(payload: Record<string, unknown> = good): GeminiClient {
  return {
    async generateJson(_m: string, prompt: string) {
      if (!/exceptionId/.test(prompt)) throw new Error('triage stub: prompt no longer carries exceptionId');
      return payload as never;
    },
  };
}

describe('validateProposal (deterministic fail-closed)', () => {
  const T = 1000;
  it('accepts a well-formed proposal', () => {
    expect(validateProposal(ex(), good, T)).toEqual({ ok: true, value: good });
  });
  it.each([
    ['bad action', { ...good, action: 'nuked' }],
    ['bad reasonCode', { ...good, reasonCode: 'YOLO' }],
    ['OTHER without note', { ...good, reasonCode: 'OTHER', reasonNote: null }],
    ['rationale too long', { ...good, rationale: 'x'.repeat(2001) }],
    ['note too long', { ...good, reasonCode: 'OTHER', reasonNote: 'x'.repeat(501) }],
    ['confidence out of range', { ...good, confidence: 1.5 }],
    ['confidence non-number', { ...good, confidence: 'high' }],
    ['missing rationale', { ...good, rationale: '' }],
  ])('rejects %s', (_label, raw) => {
    expect(validateProposal(ex(), raw, T).ok).toBe(false);
  });
  it('forbids dismissed on RULES_FAILED (CPA F6)', () => {
    const r = validateProposal(ex({ category: 'RULES_FAILED', exceptionId: 'RULES_FAILED:ev-1' }), { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, T);
    expect(r.ok).toBe(false);
  });
  it.each([
    ['dismissed above threshold', { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, '5000'],
    ['IMMATERIAL_WAIVED above threshold', { ...good, reasonCode: 'IMMATERIAL_WAIVED' }, '5000'],
    ['dismissed with unknown amount (fail-closed)', { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, null],
    ['dismissed with non-numeric amount (fail-closed)', { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, 'lots'],
    // sign-blind bypass (security): negative material amount must not slip through abs-less compare.
    ['dismissed with negative material amount (sign bypass)', { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, '-50000'],
    // Number('') === 0 bypass (security): empty/whitespace string must not fail-open to 0.
    ['dismissed with empty-string amount (fail-open bypass)', { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, ''],
    ['dismissed with whitespace-only amount (fail-open bypass)', { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, '   '],
    // exotic Number() coercions must not pass via loose parsing.
    ['dismissed with hex-string amount', { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, '0x10'],
    ['dismissed with exponential-overflow amount', { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, '1e999'],
  ])('materiality gate (CPA F5): rejects %s', (_l, raw, amount) => {
    expect(validateProposal(ex({ amount }), raw, T).ok).toBe(false);
  });
  it('materiality gate allows small dismissed', () => {
    expect(validateProposal(ex({ amount: '5' }), { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, T).ok).toBe(true);
  });
  it('materiality gate allows small negative dismissed (abs within threshold)', () => {
    expect(validateProposal(ex({ amount: '-5' }), { ...good, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }, T).ok).toBe(true);
  });
  // The accept route refuses it (STILL_IN_REVIEW): nobody classified the event, so there is nothing to call resolved.
  it('forbids resolved on an event in review, and only there', () => {
    const resolved = { ...good, action: 'resolved', reasonCode: 'RECLASSIFIED' };
    expect(validateProposal(ex(), resolved, T)).toEqual({ ok: false, reason: 'BAD_ACTION' });
    expect(validateProposal(ex({ category: 'RULES_FAILED' }), resolved, T).ok).toBe(true);
    expect(validateProposal(ex({ category: 'LOW_CONFIDENCE_AUTO' }), resolved, T).ok).toBe(true);
  });
  it('rejects whitespace-only rationale (trimmed required)', () => {
    expect(validateProposal(ex(), { ...good, rationale: ' ' }, T).ok).toBe(false);
  });
  it('rejects OTHER with whitespace-only reasonNote (trimmed required)', () => {
    expect(validateProposal(ex(), { ...good, reasonCode: 'OTHER', reasonNote: ' ' }, T).ok).toBe(false);
  });
});

describe('runTriageOnce', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
    seedEntity(db, E);
    seedReviewEvent(db, 'ev-1');
  });

  it('proposes for an open exception and is idempotent while proposal is open', async () => {
    const s1 = await runTriageOnce({ db, cfg, client: proposingClient(), memory: new OffMemory() }, E, P);
    expect(s1.proposed).toBe(1);
    expect(listProposals(db, E, 'proposed').length).toBe(1);
    const s2 = await runTriageOnce({ db, cfg, client: proposingClient(), memory: new OffMemory() }, E, P);
    expect(s2.proposed).toBe(0);
    expect(s2.skipped).toBeGreaterThan(0);
  });

  it('skips non-open exceptions (dispositioned) — I1', async () => {
    applyDisposition(db, { entityId: E, category: 'CLASSIFY_REVIEW', eventId: 'ev-1', to: 'resolved', reasonCode: 'RECLASSIFIED', decidedBy: 'demo-controller', now: 1 });
    const s = await runTriageOnce({ db, cfg, client: proposingClient(), memory: new OffMemory() }, E, P);
    expect(s.proposed).toBe(0);
  });

  it('cooldown: skips exceptions with a rejected proposal (CPA F9)', async () => {
    const p = insertProposal(db, { exceptionId: 'CLASSIFY_REVIEW:ev-1', eventId: 'ev-1', entityId: E, periodId: P, action: 'deferred', reasonCode: 'PENDING_DOC', reasonNote: null, rationale: 'r', confidence: 0.5, model: 'm', createdAt: 1 });
    decideProposal(db, p.id, 'rejected', 'demo-controller', null, 2);
    const s = await runTriageOnce({ db, cfg, client: proposingClient(), memory: new OffMemory() }, E, P);
    expect(s.proposed).toBe(0);
  });

  it('whole round skips when period locked (CPA F8c)', async () => {
    // A NEEDS_REVIEW event blocks lock via cockpit lights, so lock the period directly at the store level.
    lockPeriod(db, { entityId: E, periodId: P, lightsSnapshot: '[]', lockedBy: 'demo-controller', now: Date.UTC(2026, 7, 1) });
    const s = await runTriageOnce({ db, cfg, client: proposingClient(), memory: new OffMemory() }, E, P);
    expect(s.roundSkipped).toBe('PERIOD_LOCKED');
    expect(s.scanned).toBe(0);
  });

  it('whole round skips when the month is locked and anchored (I2)', async () => {
    markLocked(db, E, P);
    seedSnapshot(db, { id: 's1', entityId: E, periodId: P, status: 'ANCHORED' });
    const s = await runTriageOnce({ db, cfg, client: proposingClient(), memory: new OffMemory() }, E, P);
    expect(s.roundSkipped).toBe('ANCHORED');
  });

  it('does not offer the model resolved for an event in review', async () => {
    const asked: { prompt: string; actions: unknown }[] = [];
    const client: GeminiClient = {
      async generateJson(_m: string, prompt: string, schema: unknown) {
        asked.push({ prompt, actions: (schema as { properties: { action: { enum: string[] } } }).properties.action.enum });
        return good as never;
      },
    };
    await runTriageOnce({ db, cfg, client, memory: new OffMemory() }, E, P);
    expect(asked.map((a) => a.actions)).toEqual([['deferred', 'dismissed']]);
    expect(asked[0]!.prompt).toContain('Actions: deferred (needs follow-up next period), dismissed (not an issue).');
  });

  it('invalid LLM output is discarded (failed++), never stored', async () => {
    const s = await runTriageOnce({ db, cfg, client: proposingClient({ action: 'nuked', reasonCode: 'YOLO', rationale: 'x', confidence: 99 }), memory: new OffMemory() }, E, P);
    expect(s.failed).toBe(1);
    expect(listProposals(db, E).length).toBe(0);
  });

  it('mid-round lock (TOCTOU): a lock landing during the LLM call must not let the insert dodge the sweep (F1b)', async () => {
    // Round-start gate passes (period is open), but the stub locks the period from *inside*
    // generateJson — simulating a lock+sweep racing in between the round-start check and the
    // per-exception insertProposal. Without the re-check immediately before insertProposal,
    // this proposal would land after the sweep and never get staled.
    const lockingClient: GeminiClient = {
      async generateJson(_m: string, prompt: string) {
        if (!/exceptionId/.test(prompt)) throw new Error('triage stub: prompt no longer carries exceptionId');
        lockPeriod(db, { entityId: E, periodId: P, lightsSnapshot: '[]', lockedBy: 'demo-controller', now: Date.UTC(2026, 7, 1) });
        return good as never;
      },
    };
    const s = await runTriageOnce({ db, cfg, client: lockingClient, memory: new OffMemory() }, E, P);
    expect(s.proposed).toBe(0);
    expect(s.skipped).toBeGreaterThan(0);
    expect(listProposals(db, E).length).toBe(0);
  });

  it('a throwing LLM call does not abort the round', async () => {
    seedReviewEvent(db, 'ev-2');
    let n = 0;
    const flaky: GeminiClient = {
      async generateJson(_m: string, _p: string) {
        n++;
        if (n === 1) throw new Error('boom');
        return good as never;
      },
    };
    const s = await runTriageOnce({ db, cfg, client: flaky, memory: new OffMemory() }, E, P);
    expect(s.failed).toBe(1);
    expect(s.proposed).toBe(1);
  });
});
