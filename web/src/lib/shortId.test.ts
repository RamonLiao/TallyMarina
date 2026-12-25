// WHY: these short forms are all a person sees of an address or coin type. Two different values must not be
// shortened by different rules on different screens, and a zero-padded coin type must read like its short form.
import { describe, expect, it } from 'vitest';
import { coinSymbol, shortAddress, shortCoinType, shortHash } from './shortId';

const PKG = `0x9a52${'ab'.repeat(28)}d74b`;
const PADDED_SUI = `0x${'0'.repeat(63)}2::sui::SUI`;

describe('shortAddress', () => {
  it('keeps the first 6 and last 4 of a long address', () => {
    expect(PKG).toHaveLength(66);
    expect(shortAddress(PKG)).toBe('0x9a52…d74b');
  });
  it('leaves 14 characters or fewer alone and shortens from 15', () => {
    expect(shortAddress('')).toBe('');
    expect(shortAddress('0x2')).toBe('0x2');
    expect(shortAddress('0xacmeTreasury')).toBe('0xacmeTreasury');
    expect(shortAddress(`0x${'a'.repeat(12)}`)).toBe(`0x${'a'.repeat(12)}`);
    expect(shortAddress(`0x${'a'.repeat(9)}1234`)).toBe('0xaaaa…1234'); // 15
  });
});

describe('shortHash', () => {
  it('leaves 18 characters or fewer alone and shortens from 19 to the first 10 and last 6', () => {
    expect(shortHash('abc')).toBe('abc');
    expect(shortHash('a'.repeat(18))).toBe('a'.repeat(18));
    expect(shortHash('0123456789abcdefghi')).toBe('0123456789…defghi');
  });
});

describe('coinSymbol', () => {
  it('is the type name after the last top-level ::', () => {
    expect(coinSymbol('0x2::sui::SUI')).toBe('SUI');
    expect(coinSymbol(`${PKG}::usdc::USDC`)).toBe('USDC');
  });
  it('cuts generics, whatever :: they contain', () => {
    expect(coinSymbol('0xa::pool::LP<0x2::sui::SUI>')).toBe('LP<…>');
    expect(coinSymbol('0xa::pool::LP<0x2::sui::SUI, 0xb::c::D<0xe::f::G>>')).toBe('LP<…>');
  });
  it('returns the input itself when it is not x::y::z', () => {
    for (const s of ['', 'SUI', '0x2::sui', 'a::b::c::d', '::sui::SUI', '0x2::::SUI', '0x2::sui::', '0xa::b::C<0x2::sui::SUI']) {
      expect(coinSymbol(s)).toBe(s);
    }
  });
});

describe('shortCoinType', () => {
  const OTHER = `0xbbbb${'0'.repeat(56)}2222`;

  it('is <package>::<module>::<Type>, with the padded and the short form of 0x2 reading the same', () => {
    expect(shortCoinType(PADDED_SUI)).toBe('0x2::sui::SUI');
    expect(shortCoinType('0x2::sui::SUI')).toBe('0x2::sui::SUI');
    expect(shortCoinType(`${PKG}::usdc::USDC`)).toBe('0x9a52…d74b::usdc::USDC');
  });
  it('keeps every type parameter, shortened by the same rule', () => {
    expect(shortCoinType(`0xa::pool::LP<${PADDED_SUI}, ${OTHER}::usdc::USDC>`)).toBe('0xa::pool::LP<0x2::sui::SUI, 0xbbbb…2222::usdc::USDC>');
    expect(shortCoinType('0xa::pool::LP<0x2::sui::SUI,0xb::c::D>')).toBe('0xa::pool::LP<0x2::sui::SUI, 0xb::c::D>');
    expect(shortCoinType(`0xa::w::W<u64, vector<${PKG}::usdc::USDC>, vector<u8>>`)).toBe('0xa::w::W<u64, vector<0x9a52…d74b::usdc::USDC>, vector<u8>>');
  });
  it('shows different coins differently: by module, by parameter and by a nested parameter', () => {
    const groups = [
      [`${PKG}::usdc::USDC`, `${PKG}::usdc_v2::USDC`],
      ['0xa::pool::LP<0x2::sui::SUI>', '0xa::pool::LP<0xb::usdc::USDC>'],
      ['0xa::pool::LP<0x2::sui::SUI, 0xb::c::D>', '0xa::pool::LP<0xb::c::D, 0x2::sui::SUI>'],
      ['0xa::w::W<0xa::pool::LP<0x2::sui::SUI>>', '0xa::w::W<0xa::pool::LP<0x3::sui::SUI>>'],
    ];
    for (const [one, two] of groups) expect(shortCoinType(one!)).not.toBe(shortCoinType(two!));
  });
  it('keeps one zero of an all-zero package', () => {
    expect(shortCoinType('0x000::a::B')).toBe('0x0::a::B');
  });
  it('shortens anything that is not a well-formed type like an address, and never throws', () => {
    expect(shortCoinType('SUI')).toBe('SUI');
    expect(shortCoinType(PKG)).toBe('0x9a52…d74b');
    expect(shortCoinType(`${PKG}::usdc`)).toBe('0x9a52…usdc');
    for (const bad of [
      `${PKG}::a::B<`, `${PKG}::a::B<0x2::sui::SUI`, `${PKG}::a::B>`, `${PKG}::a::B<>`, `${PKG}::a::B<u64,>`,
      `${PKG}::a::B<u64>x`, `${PKG}::a::B<u64>>`, `${PKG}::a::B<<u64>`, `${PKG}::a::B<a::b>`, `${PKG}::a::B<${PKG}>`,
      `${'0xa::b::C<'.repeat(20000)}u8${'>'.repeat(20000)}`,
    ]) {
      expect(shortCoinType(bad)).toBe(shortAddress(bad));
    }
  });
});
