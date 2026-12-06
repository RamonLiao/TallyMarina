// WHY: a 66-character address must stay whole text (select-and-copy, screen readers) while it can shorten
// itself in the middle by CSS; the Copy control must never throw and must say what happened, aloud too.
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AddressText } from './AddressText';

const LONG = `0x${'1a2b3c4d'.repeat(7)}ab9f3c1d`;

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** userEvent.setup() installs its own clipboard stub, so it must run before ours replaces it. */
function setup(writeText: unknown) {
  const u = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  Object.defineProperty(navigator, 'clipboard', { value: writeText === undefined ? undefined : { writeText }, configurable: true });
  return u;
}
const status = () => screen.getByRole('status');

it('a long address is split into a head and a tail of 6, and its textContent is the whole address', () => {
  expect(LONG).toHaveLength(66);
  const { container } = render(<AddressText address={LONG} />);
  const text = screen.getByTitle(LONG);
  expect(text.textContent).toBe(LONG);
  expect(text.children).toHaveLength(2);
  expect(text.children[1]!.textContent).toBe(LONG.slice(-6));
  expect(container.querySelector('[aria-label]')?.getAttribute('aria-label')).toBe('Copy address'); // only the button is labelled; the text is not replaced
});

it('an address of 16 characters or fewer stays one span', () => {
  render(<AddressText address="0xacmeTreasury" />);
  expect(screen.getByTitle('0xacmeTreasury').children).toHaveLength(1);
  const sixteen = `0x${'a'.repeat(14)}`;
  render(<AddressText address={sixteen} />);
  expect(screen.getByTitle(sixteen).children).toHaveLength(1);
  const seventeen = `0x${'a'.repeat(15)}`;
  render(<AddressText address={seventeen} />);
  expect(screen.getByTitle(seventeen).children).toHaveLength(2);
});

it('copies the full address, shows "Copied" and announces it, then returns to "Copy" after 1.5 s', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const u = setup(writeText);
  render(<AddressText address={LONG} />);
  expect(status()).toHaveTextContent('');
  await u.click(screen.getByRole('button', { name: 'Copy address' }));
  expect(writeText).toHaveBeenCalledWith(LONG);
  expect(screen.getByRole('button', { name: 'Copy address' })).toHaveTextContent('Copied');
  expect(status()).toHaveTextContent('Address copied to clipboard');
  act(() => { vi.advanceTimersByTime(1400); });
  expect(screen.getByRole('button', { name: 'Copy address' })).toHaveTextContent('Copied');
  act(() => { vi.advanceTimersByTime(200); });
  expect(screen.getByRole('button', { name: 'Copy address' })).toHaveTextContent(/^Copy$/);
  expect(status()).toHaveTextContent('');
});

it('with navigator.clipboard missing it shows "Copy failed", announces it and throws nothing', async () => {
  const u = setup(undefined);
  render(<AddressText address={LONG} />);
  await u.click(screen.getByRole('button', { name: 'Copy address' }));
  expect(screen.getByRole('button', { name: 'Copy address' })).toHaveTextContent('Copy failed');
  expect(status()).toHaveTextContent('Could not copy the address');
});

it('when writeText rejects it shows "Copy failed"', async () => {
  const u = setup(vi.fn().mockRejectedValue(new Error('denied')));
  render(<AddressText address={LONG} />);
  await u.click(screen.getByRole('button', { name: 'Copy address' }));
  expect(screen.getByRole('button', { name: 'Copy address' })).toHaveTextContent('Copy failed');
  expect(status()).toHaveTextContent('Could not copy the address');
});

it('when writeText throws synchronously it is a failure too', async () => {
  const u = setup(vi.fn(() => { throw new Error('sync'); }));
  render(<AddressText address={LONG} />);
  await u.click(screen.getByRole('button', { name: 'Copy address' }));
  expect(screen.getByRole('button', { name: 'Copy address' })).toHaveTextContent('Copy failed');
});

it('a second click restarts the 1.5 s timer instead of letting the first one cut the message short', async () => {
  const u = setup(vi.fn().mockResolvedValue(undefined));
  render(<AddressText address={LONG} />);
  await u.click(screen.getByRole('button', { name: 'Copy address' }));
  act(() => { vi.advanceTimersByTime(1000); });
  await u.click(screen.getByRole('button', { name: 'Copy address' }));
  act(() => { vi.advanceTimersByTime(1000); }); // 2 s after the first click, 1 s after the second
  expect(screen.getByRole('button', { name: 'Copy address' })).toHaveTextContent('Copied');
  act(() => { vi.advanceTimersByTime(600); });
  expect(screen.getByRole('button', { name: 'Copy address' })).toHaveTextContent(/^Copy$/);
});

it('clears its timer on unmount', async () => {
  const u = setup(vi.fn().mockResolvedValue(undefined));
  const { unmount } = render(<AddressText address={LONG} />);
  await u.click(screen.getByRole('button', { name: 'Copy address' }));
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  const before = vi.getTimerCount();
  unmount();
  expect(vi.getTimerCount()).toBeLessThan(before);
});
