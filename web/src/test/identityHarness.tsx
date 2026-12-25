/**
 * Shared harness for the identity monkey tests: the REAL app (AppProviders + AppRoutes + every hook and endpoint
 * function) against a scripted fake API behind `fetch`. Only the wallet library, the Google login flow and the
 * network are faked. The module mocks live in identityMocks.tsx (it must not import the app: a vi.mock factory that
 * imports the app deadlocks).
 */
import { Component, type ReactNode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { AppProviders } from '../providers/AppProviders';
import { AppRoutes } from '../AppRoutes';
import { appQueryClient } from '../api/queryClient';
import { setActionSigner, setUnauthenticatedHandler } from '../api/client';

export { wallet, kit, login } from './identityMocks';
import { wallet, kit, login } from './identityMocks';
import { notEnabledView } from './chainFixtures';
import { periodsBody } from './periodFixtures';

// ---- scripted API ----
export type Reply = () => Response | Promise<Response>;
export const json = (body: unknown, status = 200): Reply => () => new Response(JSON.stringify(body), { status });
export const raw = (text: string, status = 200): Reply => () => new Response(text, { status });
export const envelope = (status: number, code: string, message = `raw ${code}`): Reply => json({ error: { code, message } }, status);
export const down: Reply = () => { throw new TypeError('Failed to fetch'); };
export const noContent: Reply = () => new Response(null, { status: 204 });

export const ACCOUNT = { id: 'acc-me', email: 'me@x.co' };
export const COMPANY = { id: 'e1', displayName: 'Acme', chainObjectId: null, originalPackageId: null };
export const ADDR = `0x${'ab'.repeat(32)}`;
export const MEMBERS = {
  members: [
    { accountId: 'acc-me', email: 'me@x.co', joinedAt: '2026-12-01T00:00:00.000Z' },
    { accountId: 'acc-2', email: 'two@x.co', joinedAt: '2026-12-02T00:00:00.000Z' },
  ],
  invitations: [{ id: 'inv-1', email: 'pending@x.co', invitedBy: 'me@x.co', createdAt: '2026-12-03T00:00:00.000Z' }],
};
export const ADDRESSES = {
  addresses: [{ id: 'ad-1', chain: 'sui', address: ADDR, label: 'Hot wallet', addedBy: 'me@x.co', addedAt: '2026-12-01T00:00:00.000Z', ownership: { verified: false, verifiedAt: null } }],
};
export const ME = { account: ACCOUNT, credentials: [{ address: `0x${'11'.repeat(32)}`, kind: 'zklogin', addedAt: '2026-12-01T00:00:00.000Z' }] };

type Route = { method: string; pattern: RegExp; reply: Reply };
let routes: Route[] = [];
export let sent: string[] = [];
/** Replace (or add) the answer for `METHOD /path-regex`. The last registration wins. */
export function on(method: string, pattern: RegExp, reply: Reply): void { routes.unshift({ method, pattern, reply }); }
export const count = (method: string, pattern: RegExp): number => sent.filter((s) => s.startsWith(`${method} `) && pattern.test(s.slice(method.length + 1))).length;

export function resetApi(): void {
  routes = []; sent = [];
  on('GET', /^\/auth\/me$/, json(ME));
  on('GET', /^\/entities$/, json({ entities: [COMPANY] }));
  on('GET', /^\/entities\/[^/]+\/periods$/, json(periodsBody()));
  on('GET', /^\/entities\/[^/]+\/members$/, json(MEMBERS));
  on('GET', /^\/entities\/[^/]+\/addresses$/, json(ADDRESSES));
  on('GET', /^\/entities\/[^/]+\/chain$/, json(notEnabledView())); // the Settings page shows the On-chain signers panel
  on('POST', /^\/auth\/logout$/, json({}));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    sent.push(`${method} ${path}`);
    const hit = routes.find((r) => r.method === method && r.pattern.test(path));
    // Anything not scripted (the Close workspace's own queries) fails in a way that never means "company gone".
    return hit ? hit.reply() : new Response(JSON.stringify({ error: { code: 'UNROUTED', message: 'unscripted' } }), { status: 500 });
  }));
}

// ---- crash and unhandled-rejection detection ----
export class Boundary extends Component<{ children: ReactNode }, { crashed: string | null }> {
  state = { crashed: null as string | null };
  static getDerivedStateFromError(e: unknown) { return { crashed: e instanceof Error ? e.message : String(e) }; }
  componentDidCatch() { /* the state is the record */ }
  render() { return this.state.crashed !== null ? <div data-testid="crashed">{this.state.crashed}</div> : this.props.children; }
}
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
export function watchUnhandled(): void { unhandled.length = 0; process.on('unhandledRejection', onUnhandled); }
export function unwatchUnhandled(): unknown[] { process.off('unhandledRejection', onUnhandled); return [...unhandled]; }

export function resetWorld(): void {
  appQueryClient.clear();
  appQueryClient.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 2_000 } }); // the app retries once after a second; tests must not wait for it
  setActionSigner(null);
  setUnauthenticatedHandler(null);
  wallet.account = null; wallet.current = null;
  login.loginWithGoogle.mockReset();
  kit.connectWallet.mockReset(); kit.connectWallet.mockResolvedValue(undefined);
  resetApi();
}

export function renderApp(path = '/app') {
  return render(
    <Boundary><AppProviders><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></AppProviders></Boundary>,
  );
}

export const crashed = () => screen.queryByTestId('crashed');

/** Sign in is assumed done (the fake /auth/me says so); lands in the shell with the first company selected. */
export async function openShell() {
  const view = renderApp('/app');
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe(COMPANY.id));
  return view;
}
export async function openSettings() {
  const view = await openShell();
  await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
  await screen.findByRole('heading', { name: 'Members' });
  return view;
}

// ---- hostile text ----
export const HOSTILE = [
  '<script>window.__pwned=1</script>',
  '<img src=x onerror="window.__pwned=1">',
  '<a href="javascript:window.__pwned=1">click</a>',
  '"><svg onload="window.__pwned=1">',
  '&lt;b&gt;entity&amp;&lt;/b&gt;',
  'a'.repeat(10_000),
  '😀👨\u200D👩\u200D👧\u200D👦🏴\u200D☠️',
  'zero\u200Bwidth\u200Djoin\uFEFFed',
  '\u202Ereversed\u202C name',
  'line\nbreak\ttab',
] as const;

/** Nothing the data could have created is in the DOM, and no handler of it ran. */
export function expectInert(): void {
  const body = document.body;
  expect(body.querySelectorAll('script, iframe, object, embed, [onerror], [onload], [onclick], a[href^="javascript:" i]')).toHaveLength(0);
  expect((window as unknown as { __pwned?: unknown }).__pwned).toBeUndefined();
}
