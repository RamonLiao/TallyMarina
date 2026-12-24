import { describe, it, expect } from 'vitest';
import { bcs } from '@mysten/sui/bcs';
import { fromBase64 } from '@mysten/sui/utils';
import {
  buildChainTx, allChainMoveCallTargets, normalizeAddress, AnchorError, type ChainIntent,
} from '../src/index.js';

const PKG = '0x853e1ae82ed2efc7f43a08c12a9238c440dafc9ff8a6f38458553938cb53c4ac';
const CHAIN = '0x' + 'ab'.repeat(32);
const OPTS = { chainInitialSharedVersion: 5n };
const h = (b: number) => new Uint8Array(32).fill(b);
const ADDR = '0x' + '11'.repeat(32);
const CLOCK = '0x' + '0'.repeat(63) + '6';

type Parsed = { target: string; args: Array<{ kind: 'shared'; id: string; mutable: boolean } | { kind: 'pure'; bytes: Uint8Array }>; commandCount: number };

function parse(txKind: string): Parsed {
  const k = bcs.TransactionKind.parse(fromBase64(txKind));
  if (!('ProgrammableTransaction' in k) || !k.ProgrammableTransaction) throw new Error('not a PTB');
  const { inputs, commands } = k.ProgrammableTransaction;
  const call = commands[0];
  if (!call || !('MoveCall' in call) || !call.MoveCall) throw new Error('first command is not a MoveCall');
  const mc = call.MoveCall;
  const args = mc.arguments.map((a) => {
    if (!('Input' in a) || a.Input === undefined) throw new Error('arg is not an Input');
    const inp = inputs[a.Input];
    if (!inp) throw new Error('dangling input');
    if ('Pure' in inp && inp.Pure) return { kind: 'pure' as const, bytes: fromBase64(inp.Pure.bytes) };
    if ('Object' in inp && inp.Object && 'SharedObject' in inp.Object && inp.Object.SharedObject) {
      const s = inp.Object.SharedObject;
      return { kind: 'shared' as const, id: s.objectId, mutable: s.mutable };
    }
    throw new Error('unexpected input kind ' + JSON.stringify(inp));
  });
  return { target: `${mc.package}::${mc.module}::${mc.function}`, args, commandCount: commands.length };
}

const u64 = (n: bigint) => bcs.u64().serialize(n).toBytes();
const vec = (b: Uint8Array) => bcs.vector(bcs.u8()).serialize(b).toBytes();
const addr = (a: string) => bcs.Address.serialize(a).toBytes();

type Case = { name: string; intent: ChainIntent; fn: string; chain: boolean; clock: boolean; pure: Uint8Array[] };
const cases: Case[] = [
  { name: 'createChain', intent: { kind: 'createChain', entityRef: new Uint8Array([1, 2]), memberRef: new Uint8Array([3]) }, fn: 'create_chain', chain: false, clock: false, pure: [vec(new Uint8Array([1, 2])), vec(new Uint8Array([3]))] },
  { name: 'proposeAddSigner', intent: { kind: 'proposeAddSigner', chainObjectId: CHAIN, address: ADDR, memberRef: new Uint8Array([9]) }, fn: 'propose_add_signer', chain: true, clock: true, pure: [addr(ADDR), vec(new Uint8Array([9]))] },
  { name: 'proposeRemoveSigner', intent: { kind: 'proposeRemoveSigner', chainObjectId: CHAIN, address: ADDR }, fn: 'propose_remove_signer', chain: true, clock: true, pure: [addr(ADDR)] },
  { name: 'proposeSetThresholds', intent: { kind: 'proposeSetThresholds', chainObjectId: CHAIN, admin: 3n, anchor: 2n }, fn: 'propose_set_thresholds', chain: true, clock: true, pure: [u64(3n), u64(2n)] },
  {
    name: 'proposeAnchor',
    intent: { kind: 'proposeAnchor', chainObjectId: CHAIN, baseSeq: 7n, args: { manifestHash: h(1), merkleRoot: h(2), periodId: new TextEncoder().encode('2026-Q2'), supersedesSeq: 4n } },
    fn: 'propose_anchor', chain: true, clock: true,
    pure: [vec(h(1)), vec(h(2)), vec(new TextEncoder().encode('2026-Q2')), u64(7n), u64(4n)],
  },
  ...(['approve', 'withdraw', 'veto', 'executeMatured', 'prune'] as const).map((kind) => ({
    name: kind,
    intent: { kind, chainObjectId: CHAIN, proposalId: 42n } as ChainIntent,
    fn: { approve: 'approve', withdraw: 'withdraw', veto: 'veto', executeMatured: 'execute_matured', prune: 'prune' }[kind],
    chain: true,
    // withdraw / veto take no clock in Move
    clock: kind !== 'withdraw' && kind !== 'veto',
    pure: [u64(42n)],
  })),
];

describe('buildChainTx', () => {
  for (const c of cases) {
    it(`${c.name}: one MoveCall to ${c.fn} with correct argument list`, async () => {
      const out = await buildChainTx(PKG, c.intent, OPTS);
      expect(out.moveCallTarget).toBe(`${PKG}::audit_anchor::${c.fn}`);
      const p = parse(out.txKind);
      expect(p.commandCount).toBe(1);
      expect(p.target).toBe(out.moveCallTarget);
      const shared = p.args.filter((a) => a.kind === 'shared') as Array<{ id: string; mutable: boolean }>;
      const pure = p.args.filter((a) => a.kind === 'pure') as Array<{ bytes: Uint8Array }>;
      // order: chain first (if any), pure args in order, clock last (if any)
      let i = 0;
      if (c.chain) {
        const a = p.args[i++]!;
        expect(a).toMatchObject({ kind: 'shared', id: CHAIN, mutable: true });
      }
      for (const expected of c.pure) {
        const a = p.args[i++]!;
        expect(a.kind).toBe('pure');
        expect(Array.from((a as { bytes: Uint8Array }).bytes)).toEqual(Array.from(expected));
      }
      if (c.clock) {
        expect(p.args[i++]).toMatchObject({ kind: 'shared', id: CLOCK, mutable: false });
      }
      expect(i).toBe(p.args.length); // no surplus argument
      expect(shared.length).toBe((c.chain ? 1 : 0) + (c.clock ? 1 : 0));
      expect(pure.length).toBe(c.pure.length);
    });
  }

  it('txKind carries no sender and no gas data (it is a bare TransactionKind)', async () => {
    const out = await buildChainTx(PKG, cases[1]!.intent, OPTS);
    // TransactionKind bytes parse as TransactionKind; as TransactionData they must not.
    expect(() => bcs.TransactionData.parse(fromBase64(out.txKind))).toThrow();
  });

  it('proposeAnchor rejects a 31-byte manifest hash with BAD_HASH_LEN', async () => {
    const intent: ChainIntent = { kind: 'proposeAnchor', chainObjectId: CHAIN, baseSeq: 0n, args: { manifestHash: new Uint8Array(31), merkleRoot: h(2), periodId: new Uint8Array(), supersedesSeq: 0n } };
    await expect(buildChainTx(PKG, intent, OPTS)).rejects.toMatchObject({ code: 'BAD_HASH_LEN' });
    await expect(buildChainTx(PKG, intent, OPTS)).rejects.toBeInstanceOf(AnchorError);
  });

  it('proposeAnchor rejects a 33-byte merkle root with BAD_HASH_LEN', async () => {
    const intent: ChainIntent = { kind: 'proposeAnchor', chainObjectId: CHAIN, baseSeq: 0n, args: { manifestHash: h(1), merkleRoot: new Uint8Array(33), periodId: new Uint8Array(), supersedesSeq: 0n } };
    await expect(buildChainTx(PKG, intent, OPTS)).rejects.toMatchObject({ code: 'BAD_HASH_LEN' });
  });

  it('refs over 64 bytes are rejected before reaching the chain (entityRef, memberRef, periodId)', async () => {
    const big = new Uint8Array(65);
    await expect(buildChainTx(PKG, { kind: 'createChain', entityRef: big, memberRef: new Uint8Array(1) })).rejects.toMatchObject({ code: 'REF_TOO_LONG' });
    await expect(buildChainTx(PKG, { kind: 'createChain', entityRef: new Uint8Array(1), memberRef: big })).rejects.toMatchObject({ code: 'REF_TOO_LONG' });
    await expect(buildChainTx(PKG, { kind: 'proposeAddSigner', chainObjectId: CHAIN, address: ADDR, memberRef: big }, OPTS)).rejects.toMatchObject({ code: 'REF_TOO_LONG' });
    await expect(buildChainTx(PKG, { kind: 'proposeAnchor', chainObjectId: CHAIN, baseSeq: 0n, args: { manifestHash: h(1), merkleRoot: h(2), periodId: big, supersedesSeq: 0n } }, OPTS)).rejects.toMatchObject({ code: 'REF_TOO_LONG' });
  });

  it('u64 values out of range are rejected (no silent wrap in BCS)', async () => {
    await expect(buildChainTx(PKG, { kind: 'approve', chainObjectId: CHAIN, proposalId: -1n }, OPTS)).rejects.toMatchObject({ code: 'SEQ_OUT_OF_RANGE' });
    await expect(buildChainTx(PKG, { kind: 'approve', chainObjectId: CHAIN, proposalId: 2n ** 64n }, OPTS)).rejects.toMatchObject({ code: 'SEQ_OUT_OF_RANGE' });
  });

  it('addresses are normalised and a malformed address is refused', async () => {
    const short = await buildChainTx(PKG, { kind: 'proposeRemoveSigner', chainObjectId: CHAIN, address: '0xABC' }, OPTS);
    const p = parse(short.txKind);
    expect(Array.from((p.args[1] as { bytes: Uint8Array }).bytes)).toEqual(Array.from(addr('0x' + '0'.repeat(61) + 'abc')));
    await expect(buildChainTx(PKG, { kind: 'proposeRemoveSigner', chainObjectId: CHAIN, address: 'not-an-address' }, OPTS)).rejects.toThrow(/address/i);
  });

  it('a chain intent without the chain initial shared version fails loudly', async () => {
    await expect(buildChainTx(PKG, { kind: 'approve', chainObjectId: CHAIN, proposalId: 1n })).rejects.toThrow(/chainInitialSharedVersion/);
  });

  it('a malformed package id is refused', async () => {
    await expect(buildChainTx('0xnothex', cases[0]!.intent)).rejects.toThrow(/package/i);
  });
});

describe('allChainMoveCallTargets', () => {
  it('returns exactly the ten sponsored functions, no duplicates, and not migrate', () => {
    const t = allChainMoveCallTargets(PKG);
    expect(t).toHaveLength(10);
    expect(new Set(t).size).toBe(10);
    expect(t.every((x) => x.startsWith(`${PKG}::audit_anchor::`))).toBe(true);
    expect(t.some((x) => x.endsWith('::migrate'))).toBe(false);
    expect(t.map((x) => x.split('::')[2]).sort()).toEqual(
      ['approve', 'create_chain', 'execute_matured', 'propose_add_signer', 'propose_anchor', 'propose_remove_signer', 'propose_set_thresholds', 'prune', 'veto', 'withdraw'],
    );
  });

  it('is exactly the set of targets buildChainTx can emit', async () => {
    const emitted = new Set<string>();
    for (const c of cases) emitted.add((await buildChainTx(PKG, c.intent, OPTS)).moveCallTarget);
    expect([...emitted].sort()).toEqual([...allChainMoveCallTargets(PKG)].sort());
  });
});

describe('normalizeAddress', () => {
  it('lowercases, pads to 64 hex digits and prefixes 0x', () => {
    expect(normalizeAddress('0xABC')).toBe('0x' + '0'.repeat(61) + 'abc');
    expect(normalizeAddress('ABC')).toBe('0x' + '0'.repeat(61) + 'abc');
    expect(normalizeAddress('0x6')).toBe(CLOCK);
  });
  it('rejects non-hex, empty and over-long input', () => {
    expect(() => normalizeAddress('0xzz')).toThrow();
    expect(() => normalizeAddress('')).toThrow();
    expect(() => normalizeAddress('0x')).toThrow();
    expect(() => normalizeAddress('0x' + '1'.repeat(65))).toThrow();
  });
});
