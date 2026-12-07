/** Lowercase, `0x`-prefixed, 64 hex digits. Throws on anything that is not a 1..64 digit hex address. */
export function normalizeAddress(a: string): string {
  if (typeof a !== 'string') throw new Error(`address must be a string, got ${typeof a}`);
  const s = a.startsWith('0x') || a.startsWith('0X') ? a.slice(2) : a;
  if (s.length === 0 || s.length > 64 || !/^[0-9a-fA-F]+$/.test(s)) {
    throw new Error(`invalid address "${a}"`);
  }
  return '0x' + s.toLowerCase().padStart(64, '0');
}
