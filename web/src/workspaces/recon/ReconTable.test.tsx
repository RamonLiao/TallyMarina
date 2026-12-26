import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ReconTable } from './ReconTable';
import type { ReconRowDTO } from '../../api/types';

const suiType = '0x2::sui::SUI';

const row = (over: Partial<ReconRowDTO>): ReconRowDTO => ({
  wallet: '0xacmeTreasury', coinType: suiType, decimals: 9,
  symbol: 'SUI', assetSource: 'chain', unregisteredAsset: false,
  // 1202000000 @ 9dp is a whole-unit break → flat/first significant decimal are null.
  precision: { exactlyZero: false, flatToDecimal: null, firstSignificantDecimal: null, lastSignificantDecimal: 3 },
  openingMinor: '1200000000', movementMinor: '3800000000', computedMinor: '5000000000',
  statementMinor: '3798000000', breakMinor: '1202000000', thresholdMinor: '1000000000', statement: 'MOCK', material: true,
  control: { debitMinor: '5000000000', creditMinor: '1200000000', legs: 2 },
  provenance: { computed: 'book', statement: 'mock', chain: 'live' }, disposition: null, ...over,
});

const key = (r: ReconRowDTO) => `${r.wallet}|${r.coinType}`;

describe('ReconTable', () => {
  it('renders a material break with a blocking marker, signed break value, and direction label', () => {
    // clientMovements matches DTO → no drift; clientComputed = 1200000000+3800000000=5000000000
    // clientBreak = 5000000000 − 3798000000 = 1202000000 → +1.202000000
    const r = row({});
    render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: 3800000000n }} />);
    // Material row must exist — WHY: material breaks require user action before close
    const materialEl = screen.getByLabelText(/material break/i);
    expect(materialEl).toBeInTheDocument();
    // Break must be SIGNED positive — WHY: unsigned breaks are ambiguous direction
    const breakRow = materialEl.closest('tr')!;
    expect(within(breakRow).getByText(/\+1\.202000000/)).toBeInTheDocument();
    // Direction label tells accountant which side dominates — WHY: sign alone isn't enough
    expect(within(breakRow).getByText(/book over statement/i)).toBeInTheDocument();
  });

  it('non-SUI chain provenance renders em-dash (n/a), not live', () => {
    render(<ReconTable rows={[row({ coinType: '0xbeef::usdc::USDC', provenance: { computed: 'book', statement: 'mock', chain: 'n/a' } })]} selectedKey={null} onSelect={() => {}} />);
    // WHY: non-SUI assets have no on-chain balance; must never show "live"
    expect(screen.queryByText(/live/i)).not.toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('chain=unavailable renders warn treatment and NOT the live marker', () => {
    render(<ReconTable rows={[row({ provenance: { computed: 'book', statement: 'mock', chain: 'unavailable' } })]} selectedKey={null} onSelect={() => {}} />);
    // WHY: fail-loud — a read failure must never be silently treated as "live"
    expect(screen.queryByText(/live/i)).not.toBeInTheDocument();
    expect(screen.getByText(/unavailable/i)).toBeInTheDocument();
  });

  it('row click fires onSelect with composite key', () => {
    const onSelect = vi.fn();
    render(<ReconTable rows={[row({})]} selectedKey={null} onSelect={onSelect} />);
    fireEvent.click(screen.getByText('SUI'));
    expect(onSelect).toHaveBeenCalledWith('0xacmeTreasury|0x2::sui::SUI');
  });

  it('negative break renders U+2212 minus sign', () => {
    // opening=3800000000, movement=-500000000 → clientComputed=3300000000
    // statement=3800000000 → clientBreak = 3300000000-3800000000 = -500000000
    const r = row({
      openingMinor: '3800000000',
      movementMinor: '-500000000',
      computedMinor: '3300000000',
      statementMinor: '3800000000',
      breakMinor: '-500000000',
    });
    render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: -500000000n }} />);
    // WHY: U+2212 (−) not hyphen-minus (-) for typographic correctness; negative = statement-over-book
    const breakEl = screen.getByLabelText(/material break/i);
    // text contains the minus char U+2212
    expect(breakEl.textContent).toMatch(/−/);
    // must NOT have a leading +
    expect(breakEl.textContent).not.toMatch(/^\+/);
  });

  it('shows NO drift warning when clientMovements matches DTO', () => {
    // WHY: the drift marker must only fire on genuine backend disagreement
    const r = row({});
    render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: 3800000000n }} />);
    expect(screen.queryByLabelText(/evidence drift/i)).not.toBeInTheDocument();
  });

  it('shows drift warning when clientMovements disagrees with DTO movementMinor', () => {
    // WHY: browser independently verifies backend — disagreement must be visible
    const r = row({ movementMinor: '3800000000' });
    const badClientMovement = 3700000000n; // disagrees by 100000000
    render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: badClientMovement }} />);
    expect(screen.getByLabelText(/evidence drift/i)).toBeInTheDocument();
    expect(screen.getByText(/evidence drift.*browser recomputed.*≠.*backend/i)).toBeInTheDocument();
  });

  it('shows drift warning when key is ABSENT from clientMovements and movementMinor is non-zero (e.g. recompute error)', () => {
    // WHY: §5.1 — if recomputeMovements threw and returned {}, the absent key must NOT
    // silently fall back to the DTO value. 0n fallback means backend's non-zero movement
    // disagrees with client's 0, correctly surfacing the integrity gap as drift.
    const r = row({ movementMinor: '3800000000' });
    // Pass empty clientMovements — simulates recompute failure returning {}
    render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{}} />);
    expect(screen.getByLabelText(/evidence drift/i)).toBeInTheDocument();
    expect(screen.getByText(/evidence drift.*browser recomputed.*≠.*backend/i)).toBeInTheDocument();
  });

  it('shows NO drift when key is ABSENT from clientMovements and movementMinor is zero', () => {
    // WHY: a legitimately zero-movement row (no JEs) with 0n fallback = 0 === 0 → no drift
    const r = row({ movementMinor: '0', computedMinor: '1200000000', breakMinor: '-2598000000' });
    render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{}} />);
    expect(screen.queryByLabelText(/evidence drift/i)).not.toBeInTheDocument();
  });

  it('hides the break precision profile (and its sr-only label) when evidence drift is present', () => {
    // WHY: r.precision describes the SERVER's break (breakMinor), but on drift the visible
    // break text is the CLIENT's recompute (clientBreak) — a different number. Dimming by a
    // precision profile that belongs to a different number silently misinforms screen-reader
    // users (they have no second channel to catch it). On drift we must render plain text and
    // an empty sr-only description rather than guess a profile for a number we don't have one for.
    const r = row({ movementMinor: '3800000000' });
    const driftedClientMovement = 3700000000n; // disagrees with DTO by 100000000 → hasDrift === true
    render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: driftedClientMovement }} />);
    const materialEl = screen.getByLabelText(/material break/i);
    const breakRow = materialEl.closest('tr')!;
    // No split spans — the profile-driven dim/bold rendering must not appear on drift.
    expect(breakRow.querySelector('.brk-profile__flat')).not.toBeInTheDocument();
    expect(breakRow.querySelector('.brk-profile__sig')).not.toBeInTheDocument();
    // sr-only description must be empty, not a profileLabel for the wrong number.
    const srOnly = breakRow.querySelector('.recon-sr-only');
    expect(srOnly).not.toBeNull();
    expect(srOnly!.textContent).toBe('');
  });

  it('renders the flat/significant precision split when there is NO drift and flatToDecimal is mid-string', () => {
    // WHY: the existing "+1.202000000" fixture has flatToDecimal:null (whole-unit break), so it
    // takes the `cut = text.length` branch and never exercises the actual split arithmetic
    // (dot + 1 + flatToDecimal). This test uses a fractional flatToDecimal so the cut lands
    // strictly inside the string, proving BreakProfileNumber slices at the right decimal place.
    const r = row({
      decimals: 6,
      precision: { exactlyZero: false, flatToDecimal: 2, firstSignificantDecimal: 3, lastSignificantDecimal: 5 },
      openingMinor: '1000000', movementMinor: '234500', computedMinor: '1234500',
      statementMinor: '0', breakMinor: '1234500', thresholdMinor: '1000000',
    });
    render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: 234500n }} />);
    const materialEl = screen.getByLabelText(/material break/i);
    const breakRow = materialEl.closest('tr')!;
    // fmtBreak(1234500, 6) = "+1.234500"; dot at index 2; cut = 2+1+2 = 5 → "+1.23" | "4500"
    const flat = breakRow.querySelector('.brk-profile__flat');
    const sig = breakRow.querySelector('.brk-profile__sig');
    expect(flat).toBeInTheDocument();
    expect(sig).toBeInTheDocument();
    expect(flat!.textContent).toBe('+1.23');
    expect(sig!.textContent).toBe('4500');
    // sr-only description carries the real profile label — WHY: SR users get the same info
    // sighted users get from the dim/bold split.
    const srOnly = breakRow.querySelector('.recon-sr-only');
    expect(srOnly!.textContent).toMatch(/flat to decimal 2; unflat from decimal 3/);
  });

  // Finding 2: assert the ACTUAL textContent of each span, not merely that both spans exist.
  // WHY: `.brk-profile__flat` (dimmed) = "these leading positions were all zero"; `.brk-profile__sig`
  // (full ink + bold) = the first digit that broke and everything after. A jsdom "both spans exist"
  // check can't tell WHICH span holds the number, so it silently passed the whole-unit bug where the
  // entire — most material — break rendered dimmed. These pin the split character-for-character.
  const flatSig = (container: HTMLElement) => ({
    flat: container.querySelector('.brk-profile__flat')!.textContent,
    sig: container.querySelector('.brk-profile__sig')!.textContent,
  });

  it('whole-unit break (flatToDecimal:null) → flat is EMPTY, whole number is significant', () => {
    // WHY: flatToDecimal===null means the break reaches whole units with NOT ONE flat position — the
    // most material class of break. It must render entirely bold/full-ink (sig), nothing dimmed.
    // Mutation guard: revert `cut = 0` back to `text.length` and this flips to flat=whole, sig=EMPTY.
    const r = row({}); // default fixture: +1.202000000 @ 9dp, flatToDecimal:null
    const { container } = render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: 3800000000n }} />);
    const { flat, sig } = flatSig(container);
    expect(flat).toBe('');
    expect(sig).toBe('+1.202000000');
  });

  it('dust break → the eight zero decimals are flat, the trailing 1 is significant', () => {
    // WHY: 8 leading fractional zeros WERE flat; only decimal 9 broke. flat carries the zeros, sig
    // the single meaningful digit — the reader sees at a glance it is sub-threshold dust.
    const r = row({
      decimals: 9,
      precision: { exactlyZero: false, flatToDecimal: 8, firstSignificantDecimal: 9, lastSignificantDecimal: 9 },
      openingMinor: '0', movementMinor: '0', computedMinor: '1',
      statementMinor: '-1', breakMinor: '1', thresholdMinor: '1000000000', material: false,
    });
    const { container } = render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: 0n }} />);
    const { flat, sig } = flatSig(container);
    // fmtBreak(1,9) = "+0.000000001"; dot at 2; cut = 2+1+8 = 11
    expect(flat).toBe('+0.00000000');
    expect(sig).toBe('1');
  });

  it('USDC sub-cent break → nothing is flat past the dot, whole fraction is significant', () => {
    // WHY: flatToDecimal:0 means the very first decimal already broke; only the sign+dot prefix is
    // "flat". sig must hold the entire fraction so the magnitude reads at full ink.
    const r = row({
      decimals: 6,
      precision: { exactlyZero: false, flatToDecimal: 0, firstSignificantDecimal: 1, lastSignificantDecimal: 1 },
      openingMinor: '0', movementMinor: '0', computedMinor: '0',
      statementMinor: '500000', breakMinor: '-500000', thresholdMinor: '1000000', material: false,
    });
    const { container } = render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: 0n }} />);
    const { flat, sig } = flatSig(container);
    // fmtBreak(-500000,6) = "−0.500000"; dot at 2; cut = 2+1+0 = 3
    expect(flat).toBe('−0.');
    expect(sig).toBe('500000');
  });

  it('exactly-zero break → the whole number is flat, sig is EMPTY (no digit ever broke)', () => {
    // WHY: exactlyZero means no position broke at all, so there IS no significant run — the mirror
    // image of the whole-unit case. Everything dims, sig stays empty.
    const r = row({
      decimals: 6,
      precision: { exactlyZero: true, flatToDecimal: 6, firstSignificantDecimal: null, lastSignificantDecimal: 0 },
      openingMinor: '0', movementMinor: '0', computedMinor: '0',
      statementMinor: '0', breakMinor: '0', thresholdMinor: '1000000', material: false,
    });
    const { container } = render(<ReconTable rows={[r]} selectedKey={null} onSelect={() => {}} clientMovements={{ [key(r)]: 0n }} />);
    const { flat, sig } = flatSig(container);
    // fmtBreak(0,6) = "0.000000"; cut = 1+1+6 = 8 = text.length
    expect(flat).toBe('0.000000');
    expect(sig).toBe('');
  });
});
