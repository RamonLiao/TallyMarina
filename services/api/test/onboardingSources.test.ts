import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../src/store/db.js';
import { insertEntity } from '../src/store/entityStore.js';
import { insertEvent } from '../src/store/eventStore.js';
import { bindAddress } from '../src/store/addressStore.js';
import { deriveSources } from '../src/onboarding/sources.js';
import { DEMO_OWNED_WALLET } from '../src/onboarding/constants.js';
import { withPeriods } from './helpers/periods.js';

let db: Db;
const E = 'acme:pilot-001';
beforeEach(() => {
  db = openDb(':memory:');
  insertEntity(db, { id: E, displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' });
  withPeriods(db, E);
});

function bind(address: string) {
  bindAddress(db, E, address.toLowerCase(), null, 'test', 0);
}
function addEvent(id: string, wallet: string) {
  insertEvent(db, { id, entityId: E, rawJson: JSON.stringify({ wallet, eventTime: '2026-06-01T00:00:00Z' }) }, Date.now());
}

describe('deriveSources', () => {
  it('returns the bound addresses with their event counts (unbound event wallets are not listed)', () => {
    const treasury = '0x' + 'a1'.repeat(32);
    const customer = '0x' + 'c2'.repeat(32);
    bind(treasury); bind(customer); bind(DEMO_OWNED_WALLET);
    addEvent('e1', treasury);
    addEvent('e2', treasury);
    addEvent('e3', customer);
    addEvent('e4', '0x' + 'd3'.repeat(32));
    const s = deriveSources(db, E);
    expect(s.find((x) => x.wallet === treasury)?.eventCount).toBe(2);
    expect(s.some((x) => x.wallet === customer)).toBe(true);
    expect(s).toHaveLength(3);
    const demo = s.find((x) => x.wallet === DEMO_OWNED_WALLET);
    expect(demo?.isDemoOwned).toBe(true);
    expect(demo?.eventCount).toBe(0);
  });

  it('returns sorted by wallet', () => {
    bind('0x' + 'f'.repeat(64)); bind('0x' + 'a'.repeat(64));
    const s = deriveSources(db, E);
    const wallets = s.map((x) => x.wallet);
    expect(wallets).toEqual([...wallets].sort());
  });

  it('an event without a wallet does not break the list and counts for no address', () => {
    bind('0x' + 'a'.repeat(64));
    insertEvent(db, { id: 'bad', entityId: E, rawJson: JSON.stringify({ other: 'field', eventTime: '2026-06-01T00:00:00Z' }) }, Date.now());
    expect(deriveSources(db, E)).toEqual([{ wallet: '0x' + 'a'.repeat(64), eventCount: 0, isDemoOwned: false }]);
  });
});
