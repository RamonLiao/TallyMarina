/**
 * Manual testnet e2e for anchor-svc (sub-project 1b).
 *
 *   E2E_KEYS_FILE=/path/to/keys.json ANCHOR_PACKAGE_ID=0x... npx tsx scripts/e2e.ts
 *
 * keys.json = { "a": "<suiprivkey...>", "b": "<suiprivkey...>" } (throwaway testnet keys;
 * the file is read, its contents are never printed). Both keys pay their own gas.
 *
 * Flow: create chain (a) -> a proposes adding b (a is the only member: executes at once)
 *   -> a proposes an anchor -> getChainState shows the open proposal -> b approves
 *   -> getChainState shows seq 1 + lastAnchor. Then one deliberate abort (b approves a
 *   proposal id that does not exist) and one read of a digest that does not exist.
 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import { Transaction } from '@mysten/sui/transactions';
import { toBase58 } from '@mysten/sui/utils';
import {
  SuiGrpcChainAdapter, buildChainTx, deriveEntityRef, normalizeAddress,
  type ChainIntent, type ChainState, type TxOutcome,
} from '../src/index.js';

const keysFile = process.env.E2E_KEYS_FILE;
const pkgEnv = process.env.ANCHOR_PACKAGE_ID;
if (!keysFile) throw new Error('E2E_KEYS_FILE is required (path to { "a": suiprivkey..., "b": suiprivkey... })');
if (!pkgEnv) throw new Error('ANCHOR_PACKAGE_ID is required (0x... of the published audit_anchor package)');
const PACKAGE_ID = normalizeAddress(pkgEnv); // CURRENT package: call targets
// ORIGINAL (type-defining) package: event type tags. Same as PACKAGE_ID until the package is upgraded.
const ORIGINAL_PACKAGE_ID = normalizeAddress(process.env.ANCHOR_ORIGINAL_PACKAGE_ID ?? pkgEnv);

const keys = JSON.parse(readFileSync(keysFile, 'utf8')) as { a?: string; b?: string };
if (!keys.a || !keys.b) throw new Error('E2E_KEYS_FILE must contain both "a" and "b"');
const kp = (sk: string) => Ed25519Keypair.fromSecretKey(decodeSuiPrivateKey(sk).secretKey);
const A = kp(keys.a);
const B = kp(keys.b);
const addrA = normalizeAddress(A.toSuiAddress());
const addrB = normalizeAddress(B.toSuiAddress());

const client = new SuiGrpcClient({ network: 'testnet', baseUrl: 'https://fullnode.testnet.sui.io:443' });
const adapter = new SuiGrpcChainAdapter(client);

const BUDGET = { create: 50_000_000n, call: 30_000_000n }; // MIST; hard cap per tx is 50M
const spent = { a: 0n, b: 0n };

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? '0x' + hex(x) : x), 2);

async function run(label: string, who: 'a' | 'b', intent: ChainIntent, isv: bigint | undefined, budget: bigint, forceOnChain = false): Promise<{ digest: string; outcome: TxOutcome }> {
  const signer = who === 'a' ? A : B;
  const { txKind, moveCallTarget } = await buildChainTx(PACKAGE_ID, intent, isv === undefined ? {} : { chainInitialSharedVersion: isv });
  const tx = Transaction.fromKind(txKind);
  tx.setSender(signer.toSuiAddress());
  tx.setGasBudget(budget);
  let res;
  if (forceOnChain) {
    // signAndExecuteTransaction simulates first and refuses a transaction that would abort.
    // To see a REAL on-chain abort, pin gas payment + price so nothing needs resolving, and execute.
    const { objects } = await client.core.listCoins({ owner: signer.toSuiAddress() });
    const coin = objects.sort((x, y) => (BigInt(y.balance) > BigInt(x.balance) ? 1 : -1))[0];
    if (!coin) throw new Error('no gas coin');
    tx.setGasPayment([{ objectId: coin.objectId, version: coin.version, digest: coin.digest }]);
    tx.setGasPrice((await client.core.getReferenceGasPrice()).referenceGasPrice);
    const bytes = await tx.build({ client });
    const { signature } = await signer.signTransaction(bytes);
    res = await client.core.executeTransaction({ transaction: bytes, signatures: [signature], include: { effects: true } });
  } else {
    res = await client.core.signAndExecuteTransaction({ transaction: tx, signer, include: { effects: true } });
  }
  const t = res.$kind === 'Transaction' ? res.Transaction : res.FailedTransaction;
  const g = t.effects?.gasUsed;
  const cost = g ? BigInt(g.computationCost) + BigInt(g.storageCost) - BigInt(g.storageRebate) : 0n;
  spent[who] += cost;
  console.log(`\n== ${label} (${who}) -> ${moveCallTarget.split('::').slice(1).join('::')}`);
  console.log('digest', t.digest, ' gas(MIST, net)', cost.toString());
  const outcome = await adapter.getTxOutcome(t.digest, ORIGINAL_PACKAGE_ID);
  console.log('outcome', json(outcome));
  return { digest: t.digest, outcome };
}

function expectSuccess(o: TxOutcome, what: string) {
  if (o.status !== 'success') throw new Error(`${what}: expected success, got ${json(o)}`);
  return o;
}

const entityRef = deriveEntityRef('e2e:' + Date.now());
console.log('package', PACKAGE_ID, '\na', addrA, '\nb', addrB);

// 1. create chain
const created = await run('create chain', 'a', { kind: 'createChain', entityRef, memberRef: new TextEncoder().encode('member-a') }, undefined, BUDGET.create);
const chainEv = expectSuccess(created.outcome, 'create').events.find((e) => e.type === 'ChainCreated');
if (!chainEv || chainEv.type !== 'ChainCreated') throw new Error('no ChainCreated event');
const chainId = chainEv.chainId;
console.log('chain object', chainId);
const isv = await adapter.getChainInitialSharedVersion(chainId);
console.log('initialSharedVersion', isv.toString());

// 2. a adds b (a is the only member -> executes immediately)
await run('propose add signer b', 'a', { kind: 'proposeAddSigner', chainObjectId: chainId, address: addrB, memberRef: new TextEncoder().encode('member-b') }, isv, BUDGET.call);
let st: ChainState = await adapter.getChainState(chainId);
if (st.signers.length !== 2) throw new Error(`expected 2 signers after add, got ${st.signers.length}`);

// 3. a proposes an anchor
const manifestHash = randomBytes(32);
const merkleRoot = randomBytes(32);
const proposed = await run('propose anchor', 'a', {
  kind: 'proposeAnchor', chainObjectId: chainId, baseSeq: st.seq,
  args: { manifestHash, merkleRoot, periodId: new TextEncoder().encode('2026-Q4'), supersedesSeq: 0n },
}, isv, BUDGET.call);
const created2 = expectSuccess(proposed.outcome, 'propose anchor').events.find((e) => e.type === 'ProposalCreated');
if (!created2 || created2.type !== 'ProposalCreated') throw new Error('no ProposalCreated event');
const proposalId = created2.proposalId;

st = await adapter.getChainState(chainId);
console.log('\nstate after proposing (open proposal expected):\n' + json(st));
if (st.proposals.length !== 1 || st.proposals[0]!.id !== proposalId) throw new Error('open proposal not visible in getChainState');

// 4. b approves -> executes
const approved = await run('approve (b)', 'b', { kind: 'approve', chainObjectId: chainId, proposalId }, isv, BUDGET.call);
expectSuccess(approved.outcome, 'approve');
st = await adapter.getChainState(chainId);
console.log('\nFINAL ChainState:\n' + json(st));
if (st.seq !== 1n || !st.lastAnchor) throw new Error('expected seq 1 and lastAnchor after approval');
if (st.lastAnchor.digest !== approved.digest) throw new Error(`lastAnchor.digest ${st.lastAnchor.digest} != anchoring tx digest ${approved.digest}`);
console.log('lastAnchor.digest equals the approving transaction digest: OK');

// 5. deliberate abort: approve a proposal id that does not exist
const bad = await run('DELIBERATE ABORT: approve nonexistent proposal', 'b', { kind: 'approve', chainObjectId: chainId, proposalId: 999_999n }, isv, BUDGET.call, true);
if (bad.outcome.status !== 'aborted') throw new Error('expected aborted outcome');

// 6. a digest that does not exist -> waits (short bound here) then notFound
const t0 = Date.now();
const missing = await adapter.getTxOutcome(toBase58(randomBytes(32)), ORIGINAL_PACKAGE_ID, { timeoutMs: 2_000, pollMs: 500 });
console.log('\nnonexistent digest ->', json(missing), `after ${Date.now() - t0} ms`);
if (missing.status !== 'notFound') throw new Error('expected notFound');

console.log('\ngas spent (MIST, net of rebate): a =', spent.a.toString(), ' b =', spent.b.toString());
console.log('E2E OK');
