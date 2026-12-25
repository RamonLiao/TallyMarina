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

/** Type arguments that are not structs. Only `vector` takes an argument of its own. */
const PRIMITIVE = /^(u8|u16|u32|u64|u128|u256|bool|address|signer)$/;
/** Deeper than any real type: past this the input is treated as malformed instead of overflowing the stack. */
const MAX_DEPTH = 32;

/** The list between a type's outer `<` and `>`, split at the commas that are not inside a nested list. */
function typeArgs(list: string): string[] | null {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '<') depth++;
    else if (list[i] === '>') { if (--depth < 0) return null; }
    else if (depth === 0 && list[i] === ',') { args.push(list.slice(start, i)); start = i + 1; }
  }
  args.push(list.slice(start));
  return depth === 0 ? args : null;
}

/** One type, shortened, its arguments by the same rule; null when it is not well formed. */
function shortType(type: string, depth: number): string | null {
  if (depth > MAX_DEPTH) return null;
  const open = type.indexOf('<');
  const base = open < 0 ? type : type.slice(0, open);
  let args: string[] = [];
  if (open >= 0) {
    if (!type.endsWith('>')) return null;
    const split = typeArgs(type.slice(open + 1, -1));
    if (!split) return null;
    for (const arg of split) {
      const short = shortType(arg.trim(), depth + 1);
      if (short === null) return null;
      args.push(short);
    }
  }
  const suffix = args.length ? `<${args.join(', ')}>` : '';
  if (base === 'vector') return args.length === 1 ? `vector${suffix}` : null;
  if (PRIMITIVE.test(base)) return depth > 0 && !args.length ? base : null;
  const parts = base.split('::');
  if (parts.length !== 3 || !parts.every(Boolean) || base.includes('>')) return null;
  const [pkg, module, name] = parts as [string, string, string];
  return `${shortAddress(pkg.replace(/^0x0+(?=[0-9a-fA-F])/, '0x'))}::${module}::${name}${suffix}`;
}

/** `<package>::<module>::<Type>`: everything that tells two coins apart stays, only the packages are shortened. */
export const shortCoinType = (coinType: string): string => shortType(coinType, 0) ?? shortAddress(coinType);
