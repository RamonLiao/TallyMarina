// WHY: a person sees only the short form, so every other route to the value must give the whole one: Copy,
// screen readers, select-and-copy and the float. Copy must never throw and must say what happened, aloud too.
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressText } from './AddressText';
import { CoinText } from './CoinText';

const LONG = `0x${'1a2b3c4d'.repeat(7)}ab9f3c1d`;
const SHORT = '0x1a2b…3c1d';

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** userEvent.setup() installs its own clipboard stub, so it must run before ours replaces it. */
function setup(writeText: unknown) {
  const u = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  Object.defineProperty(navigator, 'clipboard', { value: writeText === undefined ? undefined : { writeText }, configurable: true });
  return u;
}
const status = () => screen.getByRole('status');
const copy = (name = 'Copy address') => screen.getByRole('button', { name });
const float = () => screen.queryByRole('tooltip');

it('shows the short form, and keeps the whole value as text for screen readers and select-and-copy', () => {
  expect(LONG).toHaveLength(66);
  render(<AddressText address={LONG} />);
  const shown = screen.getByText(SHORT);
  expect(shown).toHaveAttribute('aria-hidden', 'true');
  expect(screen.getByText(LONG)).toHaveClass('sr-only');
  expect(screen.getByText(LONG)).not.toHaveAttribute('aria-hidden');
  expect(document.querySelector('[title]')).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(1); // one tab stop
  expect(float()).toBeNull();
});

it('a value that needs no shortening is plain visible text with Copy and no float', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const u = setup(writeText);
  render(<AddressText address="0xacmeTreasury" />);
  const shown = screen.getByText('0xacmeTreasury');
  expect(shown).not.toHaveAttribute('aria-hidden');
  expect(shown).not.toHaveClass('sr-only');
  await u.hover(shown);
  await u.click(shown);
  expect(float()).toBeNull();
  await u.click(copy());
  expect(writeText).toHaveBeenCalledWith('0xacmeTreasury');
});

it('copies the full address, shows a check and announces it, then returns after 1.5 s', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const u = setup(writeText);
  render(<AddressText address={LONG} />);
  expect(status()).toHaveTextContent('');
  expect(copy()).toHaveAttribute('data-state', 'idle');
  await u.click(copy());
  expect(writeText).toHaveBeenCalledWith(LONG);
  expect(copy()).toHaveAttribute('data-state', 'copied');
  expect(status()).toHaveTextContent('Address copied to clipboard');
  act(() => { vi.advanceTimersByTime(1400); });
  expect(copy()).toHaveAttribute('data-state', 'copied');
  act(() => { vi.advanceTimersByTime(200); });
  expect(copy()).toHaveAttribute('data-state', 'idle');
  expect(status()).toHaveTextContent('');
});

it.each([
  ['navigator.clipboard is missing', undefined],
  ['writeText rejects', () => vi.fn().mockRejectedValue(new Error('denied'))],
  ['writeText throws synchronously', () => vi.fn(() => { throw new Error('sync'); })],
])('when %s it shows a cross, announces it and throws nothing', async (_n, make) => {
  const u = setup(make?.());
  render(<AddressText address={LONG} />);
  await u.click(copy());
  expect(copy()).toHaveAttribute('data-state', 'failed');
  expect(status()).toHaveTextContent('Could not copy the address');
});

it('the label names the Copy control and the announcements', async () => {
  const u = setup(vi.fn().mockResolvedValue(undefined));
  render(<AddressText address={LONG} label="object id" />);
  await u.click(copy('Copy object id'));
  expect(status()).toHaveTextContent('Object id copied to clipboard');
});

it('a second click restarts the 1.5 s timer instead of letting the first one cut the message short', async () => {
  const u = setup(vi.fn().mockResolvedValue(undefined));
  render(<AddressText address={LONG} />);
  await u.click(copy());
  act(() => { vi.advanceTimersByTime(1000); });
  await u.click(copy());
  act(() => { vi.advanceTimersByTime(1000); }); // 2 s after the first click, 1 s after the second
  expect(copy()).toHaveAttribute('data-state', 'copied');
  act(() => { vi.advanceTimersByTime(600); });
  expect(copy()).toHaveAttribute('data-state', 'idle');
});

it('unmount leaves no timer and no float', async () => {
  const u = setup(vi.fn().mockResolvedValue(undefined));
  const { unmount } = render(<AddressText address={LONG} />);
  await u.click(screen.getByText(SHORT));
  await u.click(copy());
  expect(float()).not.toBeNull();
  const before = vi.getTimerCount();
  expect(before).toBeGreaterThan(0);
  unmount();
  expect(vi.getTimerCount()).toBeLessThan(before);
  expect(float()).toBeNull();
});

describe('the float', () => {
  it('shows the whole value on hover, on document.body, and goes when the pointer leaves', async () => {
    const u = setup(undefined);
    const { container } = render(<AddressText address={LONG} />);
    await u.hover(screen.getByText(SHORT));
    expect(float()).toHaveTextContent(LONG);
    expect(container.contains(float())).toBe(false);
    await u.unhover(screen.getByText(SHORT));
    expect(float()).toBeNull();
  });

  it('can itself be hovered without vanishing', async () => {
    const u = setup(undefined);
    render(<AddressText address={LONG} />);
    await u.hover(screen.getByText(SHORT));
    // user-event leaves relatedTarget empty, which React reads as "left the window": name it, as a browser does.
    // jsdom has no PointerEvent, so the two fields React reads are put on a plain Event.
    const fire = (type: string, target: Element, relatedTarget: Element) =>
      fireEvent(target, Object.assign(new Event(type, { bubbles: true }), { relatedTarget, pointerType: 'mouse' }));
    const move = (from: Element, to: Element) => { fire('pointerout', from, to); fire('pointerover', to, from); };
    move(screen.getByText(SHORT), float()!);
    expect(float()).not.toBeNull();
    move(float()!, document.body);
    expect(float()).toBeNull();
  });

  it('shows on keyboard focus of the Copy button and goes on blur', async () => {
    const u = setup(undefined);
    render(<><AddressText address={LONG} /><button type="button">next</button></>);
    await u.tab();
    expect(copy()).toHaveFocus();
    expect(float()).toHaveTextContent(LONG);
    await u.tab();
    expect(float()).toBeNull();
  });

  it('copying with the mouse does not leave it open after the pointer has gone', async () => {
    const u = setup(vi.fn().mockResolvedValue(undefined));
    focusVisible(false); // what a browser says about a button focused by a click
    render(<AddressText address={LONG} />);
    await u.click(copy());
    await u.unhover(copy());
    expect(float()).toBeNull();
  });

  it('a click pins it; a second click closes it', async () => {
    const u = setup(undefined);
    render(<AddressText address={LONG} />);
    const shown = screen.getByText(SHORT);
    await u.click(shown);
    await u.unhover(shown);
    expect(float()).not.toBeNull();
    await u.click(shown);
    expect(float()).toBeNull();
  });

  it('on a touch screen a tap opens it, a second tap closes it, and a tap outside closes it', async () => {
    const u = setup(undefined);
    render(<><AddressText address={LONG} /><p>elsewhere</p></>);
    const tap = (target: Element) => u.pointer({ keys: '[TouchA]', target });
    await tap(screen.getByText(SHORT));
    expect(float()).toHaveTextContent(LONG);
    await tap(screen.getByText(SHORT));
    expect(float()).toBeNull();
    await tap(screen.getByText(SHORT));
    await tap(screen.getByText('elsewhere'));
    expect(float()).toBeNull();
  });

  it('Escape closes it and nothing behind it; when it is closed Escape passes through', async () => {
    const u = setup(undefined);
    const behind = vi.fn();
    const onDocument = vi.fn();
    document.addEventListener('keydown', onDocument);
    render(<div onKeyDown={behind}><AddressText address={LONG} /></div>);
    await u.tab();
    behind.mockClear(); onDocument.mockClear();
    await u.keyboard('{Escape}');
    expect(float()).toBeNull();
    expect(behind).not.toHaveBeenCalled();
    expect(onDocument).not.toHaveBeenCalled();
    await u.keyboard('{Escape}');
    expect(behind).toHaveBeenCalledTimes(1);
    expect(onDocument).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', onDocument);
  });

  it('closes on a scroll that moves the text, not on one that leaves it where it is, and closes on resize', async () => {
    const u = setup(undefined);
    let top = 100;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(10, top, 80, 20));
    render(<AddressText address={LONG} />);
    await u.click(screen.getByText(SHORT));
    act(() => { fireEvent.scroll(document.body); });
    expect(float()).not.toBeNull();
    top = 40;
    act(() => { fireEvent.scroll(document.body); });
    expect(float()).toBeNull();
    await u.click(screen.getByText(SHORT));
    expect(float()).not.toBeNull();
    act(() => { fireEvent(window, new Event('resize')); });
    expect(float()).toBeNull();
  });

  it.each([
    ['above the text', 300, '280px', '10px'],
    ['below it when there is no room above', 5, '25px', '10px'],
  ])('sits %s', async (_n, anchorTop, top, left) => {
    const u = setup(undefined);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(10, anchorTop, 80, 20));
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(20);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(375);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800);
    render(<AddressText address={LONG} />);
    await u.hover(screen.getByText(SHORT));
    expect(float()!.style.top).toBe(top);
    expect(float()!.style.left).toBe(left);
  });

  it('never leaves the viewport on the right', async () => {
    const u = setup(undefined);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(360, 300, 10, 20));
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(20);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(375);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800);
    render(<AddressText address={LONG} />);
    await u.hover(screen.getByText(SHORT));
    expect(float()!.style.left).toBe('67px'); // 375 - 300 - 8
  });
});

it('clicks inside it, the float included, do not reach a clickable row', async () => {
  const u = setup(vi.fn().mockResolvedValue(undefined));
  const onRow = vi.fn();
  render(<div onClick={onRow}><AddressText address={LONG} /></div>);
  await u.click(screen.getByText(SHORT));
  await u.click(float()!);
  await u.click(copy());
  expect(onRow).not.toHaveBeenCalled();
});

/** jsdom's answer for :focus-visible is not a browser's: each test states what the browser would say. */
function focusVisible(answer: boolean | 'unsupported') {
  const real = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
    if (selector !== ':focus-visible') return real.call(this, selector);
    if (answer === 'unsupported') throw new DOMException('unknown pseudo-class', 'SyntaxError');
    return answer;
  });
}

describe('focus', () => {
  const refocus = () => { act(() => { copy().blur(); }); act(() => { copy().focus(); }); };

  it('a window switch after a mouse click focuses the button again without opening the float', async () => {
    const u = setup(vi.fn().mockResolvedValue(undefined));
    focusVisible(false);
    render(<AddressText address={LONG} />);
    await u.click(copy());
    await u.unhover(copy());
    refocus();
    expect(copy()).toHaveFocus();
    expect(float()).toBeNull();
  });

  it('a focus the browser shows as focus opens it', () => {
    focusVisible(true);
    render(<AddressText address={LONG} />);
    act(() => { copy().focus(); });
    expect(float()).toHaveTextContent(LONG);
  });

  it('where the selector is unknown, focus opens it and nothing is thrown', () => {
    focusVisible('unsupported');
    render(<AddressText address={LONG} />);
    act(() => { copy().focus(); });
    expect(float()).toHaveTextContent(LONG);
  });
});

describe('when the address changes under it (another row is selected)', () => {
  const NEXT = `0x${'9'.repeat(64)}`;

  it('drops the check mark, the announcement, the float and the timer', async () => {
    const u = setup(vi.fn().mockResolvedValue(undefined));
    const { rerender } = render(<AddressText address={LONG} />);
    await u.click(screen.getByText(SHORT));
    await u.click(copy());
    expect(copy()).toHaveAttribute('data-state', 'copied');
    const timers = vi.getTimerCount();
    rerender(<AddressText address={NEXT} />);
    expect(copy()).toHaveAttribute('data-state', 'idle');
    expect(status()).toHaveTextContent('');
    expect(float()).toBeNull();
    expect(vi.getTimerCount()).toBeLessThan(timers);
  });

  it('a copy of the previous one that resolves afterwards is not reported on the new one', async () => {
    let resolve!: () => void;
    const u = setup(vi.fn(() => new Promise<void>((r) => { resolve = r; })));
    const { rerender } = render(<AddressText address={LONG} />);
    await u.click(copy());
    rerender(<AddressText address={NEXT} />);
    await act(async () => { resolve(); });
    expect(copy()).toHaveAttribute('data-state', 'idle');
    expect(status()).toHaveTextContent('');
  });
});

it('a long coin type can wrap, at the separators first; a plain address stays on one line', () => {
  const { container } = render(<><CoinText coinType={`0xa::pool::LP<0x2::sui::SUI, 0xb::usdc::USDC>`} /><AddressText address={LONG} /></>);
  // Short packages: nothing is shortened, so the visible text is the whole value; it must wrap all the same.
  const coin = container.querySelector('wbr')!.parentElement!;
  expect(coin.textContent).toBe('0xa::pool::LP<0x2::sui::SUI, 0xb::usdc::USDC>');
  expect(coin.querySelectorAll('wbr').length).toBeGreaterThan(3);
  expect(screen.getByText(SHORT).querySelectorAll('wbr')).toHaveLength(0);
});

describe('CoinText', () => {
  const A = `0xaaaa${'0'.repeat(56)}1111::usdc::USDC`;
  const B = `0xbbbb${'0'.repeat(56)}2222::usdc::USDC`;

  it('two coins with one symbol differ by the shortened type, which is never dropped', () => {
    const { container } = render(<><p><CoinText coinType={A} /></p><p><CoinText coinType={B} /></p></>);
    expect(screen.getAllByText('USDC')).toHaveLength(2);
    expect(screen.getByText('0xaaaa…1111::usdc::USDC')).toBeInTheDocument();
    expect(screen.getByText('0xbbbb…2222::usdc::USDC')).toBeInTheDocument();
    expect(container.querySelectorAll('[aria-hidden="true"]:not(svg)')).toHaveLength(2);
  });

  it('copies the whole coin type', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const u = setup(writeText);
    render(<CoinText coinType={A} symbol="USD Coin" />);
    expect(screen.getByText('USD Coin')).toBeInTheDocument();
    await u.click(copy('Copy coin type'));
    expect(writeText).toHaveBeenCalledWith(A);
    expect(status()).toHaveTextContent('Coin type copied to clipboard');
  });

  it('a value that is no coin type is shown once, shortened, not twice and not whole', () => {
    render(<CoinText coinType={LONG} />);
    expect(screen.getAllByText(SHORT)).toHaveLength(1);
    expect(screen.getByText(LONG)).toHaveClass('sr-only');
  });
});
