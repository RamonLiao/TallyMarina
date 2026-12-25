// The only place a long identifier is shortened for display. The whole value must stay reachable wherever a
// short form is shown (AddressText, CoinText, or a title on a control).

const middle = (s: string, head: number, tail: number) => `${s.slice(0, head)}…${s.slice(-tail)}`;

export const shortAddress = (a: string): string => (a.length <= 14 ? a : middle(a, 6, 4));

/** For digests and leaf/root hashes. */
export const shortHash = (h: string): string => (h.length <= 18 ? h : middle(h, 10, 6));

/** `package::module::TYPE`, split only at the `::` outside generics; null when it is not that shape. */
function coinParts(t: string): [string, string, string] | null {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '<') depth++;
    else if (t[i] === '>') depth--;
    else if (depth === 0 && t.startsWith('::', i)) {
      parts.push(t.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  parts.push(t.slice(start));
  return depth === 0 && parts.length === 3 && parts.every(Boolean) ? (parts as [string, string, string]) : null;
}

export function coinSymbol(coinType: string): string {
  const name = coinParts(coinType)?.[2];
  if (name === undefined) return coinType;
  const generics = name.indexOf('<');
  return generics < 0 ? name : `${name.slice(0, generics)}<…>`;
}

/** `<package>::<symbol>`: the package keeps two coins with one symbol apart. */
export function shortCoinType(coinType: string): string {
  const parts = coinParts(coinType);
  if (!parts) return shortAddress(coinType);
  return `${shortAddress(parts[0].replace(/^0x0+(?=[0-9a-fA-F])/, '0x'))}::${coinSymbol(coinType)}`;
}
