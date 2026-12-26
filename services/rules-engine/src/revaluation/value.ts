import { mulDivFloor } from '../core/decimal.js';

// 處分 takeQty（該 lot 當時剩 fromQty）帶走的估值份額（減損、重估 delta 皆同一規則）。
// 捨入只在此定義一次：帶走的份額向零捨去，餘數留在未賣出的數量；全數賣出則整筆帶走。逐次相減 → 不增不減。
export function takenShare(amountMinor: string, takeQtyMinor: string, fromQtyMinor: string): string {
  return takeQtyMinor === fromQtyMinor ? amountMinor : mulDivFloor(amountMinor, takeQtyMinor, fromQtyMinor);
}

// 代幣 minor × 單價（法幣 minor / whole coin）→ 法幣 minor，floor。
export function valueOfQty(qtyMinor: string, unitPriceMinor: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0) throw new Error(`valueOfQty: bad decimals ${decimals}`);
  return (BigInt(qtyMinor) * BigInt(unitPriceMinor) / 10n ** BigInt(decimals)).toString();
}
