/**
 * Design 1c-B2 §3.1: a gas fee or a payment takes units out of a valued lot at carrying amount, on the same rule as a swap.
 * WHY: after a month end almost every lot holds a valuation; refusing these two disposals stops the company's books.
 */
import { describe, it, expect } from 'vitest';
import { evaluate } from '../src/index.js';
import type { RuleInput, CoaMapping, PositionLot, EventType } from '../src/domain/types.js';

const SUI = '0x2::sui::SUI';
const TYPES = ['DIGITAL_ASSET_PAYMENT', 'GAS_FEE'] as const;
type Disposal = typeof TYPES[number];
const EXPENSE_LEG: Record<Disposal, string> = { DIGITAL_ASSET_PAYMENT: 'EXPENSE', GAS_FEE: 'NETWORK_FEE' };

/** What a company has stored: each type's own disposal rows, and the reclassification rows under the swap only. */
function rows(type: Disposal): Record<string, string> {
  return {
    [`${type}:${EXPENSE_LEG[type]}`]: 'Expense',
    [`${type}:DISPOSAL`]: 'ASSET-SUI',
    [`${type}:DISPOSAL_GAIN`]: 'OwnGain',
    [`${type}:DISPOSAL_LOSS`]: 'OwnLoss',
    'SPOT_TRADE_SWAP:DISPOSAL_GAIN': 'SwapGain',
    'SPOT_TRADE_SWAP:DISPOSAL_LOSS': 'SwapLoss',
    'SPOT_TRADE_SWAP:UNREALIZED_GAIN_RECLASS': 'SwapUnrealizedGain',
    'SPOT_TRADE_SWAP:UNREALIZED_LOSS_RECLASS': 'SwapUnrealizedLoss',
  };
}
const mapping = (r: Record<string, string>): CoaMapping => ({
  resolve: ({ eventType, leg }: { eventType: EventType; leg: string }) => r[`${eventType}:${leg}`] ?? null,
});

function input(type: Disposal, lots: PositionLot[], quantityMinor: string, unitPriceMinor: string, coa = rows(type)): RuleInput {
  return {
    runContext: { runId: 'run1', entityId: 'ent', bookId: 'bk', periodId: '2026-06', mode: 'PREVIEW', asOf: '2026-06-30T00:00:00Z', eventDate: '2026-06-30' },
    event: {
      schemaVersion: '1', eventId: 'out1', eventType: type, eventGroupId: null,
      entityId: 'ent', bookId: 'bk', wallet: '0xA', counterparty: null,
      coinType: SUI, assetDecimals: 0, quantityMinor,
      eventTime: '2026-06-30T00:00:00Z', economicPurpose: type === 'GAS_FEE' ? 'NETWORK_FEE' : 'VENDOR_PAYMENT',
      ownershipChange: type !== 'GAS_FEE', considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null,
      rawPayloadHash: 'raw', txDigest: 'dig', eventIndex: 0,
    },
    policySet: {
      policySetVersion: 'ps1', assetPolicyVersion: 'ap1', eventPolicyVersion: 'ep1', ruleVersion: 'rv1',
      parserVersion: 'parse1', normalizationVersion: 'norm1', costBasisMethod: 'FIFO',
      functionalCurrency: 'USD', roundingThresholdMinor: '0', periodOpen: true,
    },
    assetAssessment: { coinType: SUI, status: 'APPROVED', accountingClass: 'INTANGIBLE_IAS38_COST', measurementModel: 'IAS38_COST' },
    lots,
    prices: [{ id: 'PX-SUI', coinType: SUI, priceCurrency: 'USD', asOfDate: '2026-06-30', unitPriceMinor }],
    fxRates: [],
    coaMapping: mapping(coa),
  };
}

const lot = (over: Partial<PositionLot> = {}): PositionLot =>
  ({ lotId: 'LOT1', seq: 1, coinType: SUI, wallet: '0xA', remainingQtyMinor: '100', costMinor: '100000', ...over });
const lines = (out: ReturnType<typeof evaluate>) => out.journalEntries[0]!.lines.map((l) => [l.leg, l.account, l.side, l.amountMinor]);
const moved = (out: ReturnType<typeof evaluate>) => out.lotMovements.map((m) => [m.lotId, m.deltaQtyMinor, m.deltaCostMinor]);

const IMPAIRED = { valuationImpairMinor: '10000' };
const WRITTEN_DOWN = { valuationDeltaMinor: '-10000', valuationPnlDeltaMinor: '-10000' };

/** Captured from the engine at 8e7213c. The two types differ only in the expense leg, the fact and the rule ids: the keys are equal because the fixtures share their event id and digest. */
const unvalued = (leg: string, disclosureFact: object, ruleIds: string[]) => ({
  decision: 'POSTABLE',
  assessment: { accountingClass: 'INTANGIBLE_IAS38_COST', measurementModel: 'IAS38_COST' },
  measurements: [
    { name: 'consideration_fv', amountMinor: '950', currency: 'USD', track: 'FV' },
    { name: 'disposal_carrying', amountMinor: '1000', currency: 'USD', track: 'CARRYING' },
    { name: 'realized_gain', amountMinor: '-50', currency: 'USD', track: 'GAIN' },
  ],
  lotMovements: [{ lotId: 'LOT1', coinType: SUI, wallet: '0xA', deltaQtyMinor: '-1', deltaCostMinor: '-1000' }],
  journalEntries: [{
    idempotencyKey: 'e0cb39b21bc7d261a4988cdc1e0349aa5d39348d906d5b93d89abe0d76738dc8',
    lineageHash: '42f63a6fe76270b5669705eb7a7073a38a7894133efd3fc634604292a99dedb4',
    lines: [
      { account: 'Expense', side: 'DEBIT', amountMinor: '950', origCoinType: null, origQtyMinor: null, priceRef: 'PX-SUI', fxRef: 'identity:USD', leg },
      { account: 'ASSET-SUI', side: 'CREDIT', amountMinor: '1000', origCoinType: SUI, origQtyMinor: '1', priceRef: null, fxRef: null, leg: 'DISPOSAL' },
      { account: 'OwnLoss', side: 'DEBIT', amountMinor: '50', origCoinType: null, origQtyMinor: null, priceRef: null, fxRef: null, leg: 'DISPOSAL_LOSS' },
    ],
    reversalOf: null,
  }],
  disclosureFacts: [disclosureFact],
  exceptions: [],
  explanation: { ruleIds, policyVersions: ['ps1', 'rv1'], priceRefs: ['PX-SUI'], fxRefs: ['identity:USD'] },
});
const UNVALUED: Record<Disposal, ReturnType<typeof unvalued>> = {
  DIGITAL_ASSET_PAYMENT: unvalued('EXPENSE', { kind: 'disposal', detail: { proceeds: '950', cost: '1000', gain: '-50' } },
    ['payment-derecognition-v1', 'payment-je-disposal-v1']),
  GAS_FEE: unvalued('NETWORK_FEE', { kind: 'gas_fee', detail: { feeExpense: '950', disposalGain: '-50' } },
    ['gas-fee-expense-v1', 'gas-derecognition-v1', 'gas-negative-net-v1']),
};

describe.each(TYPES)('%s out of a valued lot', (type) => {
  const EXP = EXPENSE_LEG[type];
  /** 1 unit at 950, carried at 900. */
  const THREE = [[EXP, 'Expense', 'DEBIT', '950'], ['DISPOSAL', 'ASSET-SUI', 'CREDIT', '900'], ['DISPOSAL_GAIN', 'OwnGain', 'CREDIT', '50']];
  const LOSS_RECLASS = [['DISPOSAL_LOSS_RECLASS', 'OwnLoss', 'DEBIT', '100'], ['UNREALIZED_LOSS_RECLASS', 'SwapUnrealizedLoss', 'CREDIT', '100']];

  it('cost bases: leaves at cost less impairment; the movement stays at cost', () => {
    const out = evaluate(input(type, [lot(IMPAIRED)], '1', '950'));
    expect(out.decision).toBe('POSTABLE');
    expect(lines(out)).toEqual(THREE);
    expect(moved(out)).toEqual([['LOT1', '-1', '-1000']]);
  });

  it('fair value: the share of the write-down that went through P&L becomes realized', () => {
    const out = evaluate(input(type, [lot(WRITTEN_DOWN)], '1', '950'));
    expect(out.decision).toBe('POSTABLE');
    expect(lines(out)).toEqual([...THREE, ...LOSS_RECLASS]);
    expect(moved(out)).toEqual([['LOT1', '-1', '-1000']]);
  });

  it('fair value: an adjustment booked to equity is carried but never reclassified', () => {
    const out = evaluate(input(type, [lot({ valuationDeltaMinor: '-10000', valuationPnlDeltaMinor: '0' })], '1', '950'));
    expect(lines(out)).toEqual(THREE);
  });

  it('fair value gain: reclassified to the disposal gain', () => {
    const out = evaluate(input(type, [lot({ valuationDeltaMinor: '40000', valuationPnlDeltaMinor: '40000' })], '50', '1500'));
    expect(lines(out)).toEqual([
      [EXP, 'Expense', 'DEBIT', '75000'], ['DISPOSAL', 'ASSET-SUI', 'CREDIT', '70000'], ['DISPOSAL_GAIN', 'OwnGain', 'CREDIT', '5000'],
      ['UNREALIZED_GAIN_RECLASS', 'SwapUnrealizedGain', 'DEBIT', '20000'], ['DISPOSAL_GAIN_RECLASS', 'OwnGain', 'CREDIT', '20000'],
    ]);
  });

  it('two lots, the older one valued: each leaves at its own carrying amount, oldest first', () => {
    const second = lot({ lotId: 'LOT2', seq: 2, remainingQtyMinor: '50', costMinor: '45000' });
    const out = evaluate(input(type, [lot(IMPAIRED), second], '120', '900'));
    expect(lines(out)).toEqual([[EXP, 'Expense', 'DEBIT', '108000'], ['DISPOSAL', 'ASSET-SUI', 'CREDIT', '108000']]);
    expect(moved(out)).toEqual([['LOT1', '-100', '-100000'], ['LOT2', '-20', '-18000']]);
  });

  // A company's stored mapping has the reclassification rows for the swap only, and no screen adds rows.
  it('mapping fallback: without its own unrealized rows it posts on the swap’s', () => {
    for (const [delta, account] of [['-10000', 'SwapUnrealizedLoss'], ['10000', 'SwapUnrealizedGain']] as const) {
      const out = evaluate(input(type, [lot({ valuationDeltaMinor: delta, valuationPnlDeltaMinor: delta })], '1', '950'));
      expect(out.decision).toBe('POSTABLE');
      expect(out.journalEntries[0]!.lines.find((l) => l.leg?.startsWith('UNREALIZED_'))!.account).toBe(account);
    }
  });

  it('its own unrealized row comes before the swap’s', () => {
    const coa = { ...rows(type), [`${type}:UNREALIZED_LOSS_RECLASS`]: 'OwnUnrealizedLoss' };
    const out = evaluate(input(type, [lot(WRITTEN_DOWN)], '1', '950', coa));
    expect(out.journalEntries[0]!.lines.find((l) => l.leg === 'UNREALIZED_LOSS_RECLASS')!.account).toBe('OwnUnrealizedLoss');
  });

  it('mapping missing: neither row, so nothing is posted', () => {
    const coa = rows(type);
    delete coa['SPOT_TRADE_SWAP:UNREALIZED_LOSS_RECLASS'];
    const out = evaluate(input(type, [lot(WRITTEN_DOWN)], '1', '950', coa));
    expect(out.exceptions.map((e) => e.code)).toEqual(['MAPPING_MISSING']);
    expect(out.journalEntries).toHaveLength(0);
  });

  it('unvalued lot: the whole output is what it was before this rule (8e7213c)', () => {
    const out = evaluate(input(type, [lot()], '1', '950'));
    expect(out.assessment.eventType).toBe(type);
    expect(out).toStrictEqual({ ...UNVALUED[type], assessment: { ...UNVALUED[type].assessment, eventType: type } });
  });
});
