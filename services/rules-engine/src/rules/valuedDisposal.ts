import type { CoaMapping, EventType, JeLine, PositionLot, RuleException } from '../domain/types.js';
import type { ConsumedLot } from '../core/fifo.js';
import { addMinor, ltMinor, negMinor, isZeroMinor } from '../core/decimal.js';
import { takenShare } from '../revaluation/value.js';

// How units leave a valued lot, for every disposal (swap, payment, gas fee): one accounting rule, one copy.

// §4.5（CPA B1）：處分腿吃重估後 carrying = cost + 該 lot 累計 valuationDelta − valuationImpair，
// 按處分量占該 lot 剩餘量的比例攤（捨入規則見 takenShare）。
// 回傳 { carryingMinor, reclassDeltaMinor }。
//
// external review fix：reclassDeltaMinor 吃的是 valuationPnlDeltaMinor（P&L 認列的期間重估份額），
// **不是** valuationDeltaMinor（carrying 用的總 delta，含 ASU 過渡記進 RetainedEarnings 的權益分量）。
// 過渡分量從未入 P&L，若拿它去重分類進 UnrealizedGainCryptoPnL/DisposalGain，會把從未認列過的
// P&L 金額灌進這兩個帳戶，且處分若晚於重估所在期間，會在錯的當期虛增 P&L 波動。carrying 仍用
// 總 delta（正確——carrying 反映完整 FV，與哪個帳戶吸收了 delta 無關）；兩者各自按同一 take/orig
// 比例攤（同一 lot 用同一分母），無 valuation 欄的 lot 兩者皆按 0 計，行為與現狀 byte-identical（回歸鎖）。
export function revaluedCarrying(lots: PositionLot[], consumed: ConsumedLot[]): { carryingMinor: string; reclassDeltaMinor: string } {
  let carrying = '0';
  let reclassDelta = '0';
  for (const c of consumed) {
    const lot = lots.find((l) => l.lotId === c.lotId);
    const origQty = lot?.remainingQtyMinor ?? c.qtyMinor;
    const lotDelta = lot?.valuationDeltaMinor;
    const lotImpair = lot?.valuationImpairMinor;
    const lotPnlDelta = lot?.valuationPnlDeltaMinor;
    const takenDelta = lotDelta === undefined ? '0' : takenShare(lotDelta, c.qtyMinor, origQty);
    const takenImpair = lotImpair === undefined ? '0' : takenShare(lotImpair, c.qtyMinor, origQty);
    const takenPnlDelta = lotPnlDelta === undefined ? '0' : takenShare(lotPnlDelta, c.qtyMinor, origQty);
    const lotCarrying = addMinor(addMinor(c.costMinor, takenDelta), negMinor(takenImpair));
    carrying = addMinor(carrying, lotCarrying);
    reclassDelta = addMinor(reclassDelta, takenPnlDelta);
  }
  return { carryingMinor: carrying, reclassDeltaMinor: reclassDelta };
}

// §4.5（CPA B1）：GAAP_FV lot 的先前未實現損益隨處分比例重分類為已實現。無 valuation（reclassDelta='0'）
// → 沒有任何行（回歸鎖）。IFRS/GAAP_COST 的減損已在 P&L 認列，不重分類。
// 已實現那一邊用事件自己類型的科目。未實現那一邊先找事件自己的類型，找不到用 SPOT_TRADE_SWAP 的同名 leg
// （1c-B2 §5.5）：公司存下來的對照表只有 swap 的這兩列，而重估分錄的未實現科目不分事件類型。
export function reclassLines(coaMapping: CoaMapping, eventType: EventType, coinType: string, reclassDeltaMinor: string): JeLine[] | RuleException {
  if (isZeroMinor(reclassDeltaMinor)) return [];
  const realized = (leg: 'DISPOSAL_GAIN' | 'DISPOSAL_LOSS') => coaMapping.resolve({ eventType, leg, coinType });
  const unrealized = (leg: 'UNREALIZED_GAIN_RECLASS' | 'UNREALIZED_LOSS_RECLASS') =>
    coaMapping.resolve({ eventType, leg, coinType }) ?? coaMapping.resolve({ eventType: 'SPOT_TRADE_SWAP', leg, coinType });
  if (ltMinor(reclassDeltaMinor, '0')) {
    // 先前未實現損失轉已實現：Dr DisposalLoss / Cr UnrealizedLossCryptoPnL
    const dispLossAcct = realized('DISPOSAL_LOSS');
    const unrealLossAcct = unrealized('UNREALIZED_LOSS_RECLASS');
    if (!dispLossAcct || !unrealLossAcct) return { phase: 9, code: 'MAPPING_MISSING', detail: { dispLossAcct, unrealLossAcct } };
    const amt = negMinor(reclassDeltaMinor);
    return [
      { account: dispLossAcct, side: 'DEBIT', amountMinor: amt, origCoinType: null, origQtyMinor: null, priceRef: null, fxRef: null, leg: 'DISPOSAL_LOSS_RECLASS' },
      { account: unrealLossAcct, side: 'CREDIT', amountMinor: amt, origCoinType: null, origQtyMinor: null, priceRef: null, fxRef: null, leg: 'UNREALIZED_LOSS_RECLASS' },
    ];
  }
  // 先前未實現利得轉已實現：Dr UnrealizedGainCryptoPnL / Cr DisposalGain
  const unrealGainAcct = unrealized('UNREALIZED_GAIN_RECLASS');
  const dispGainAcct = realized('DISPOSAL_GAIN');
  if (!unrealGainAcct || !dispGainAcct) return { phase: 9, code: 'MAPPING_MISSING', detail: { unrealGainAcct, dispGainAcct } };
  return [
    { account: unrealGainAcct, side: 'DEBIT', amountMinor: reclassDeltaMinor, origCoinType: null, origQtyMinor: null, priceRef: null, fxRef: null, leg: 'UNREALIZED_GAIN_RECLASS' },
    { account: dispGainAcct, side: 'CREDIT', amountMinor: reclassDeltaMinor, origCoinType: null, origQtyMinor: null, priceRef: null, fxRef: null, leg: 'DISPOSAL_GAIN_RECLASS' },
  ];
}
