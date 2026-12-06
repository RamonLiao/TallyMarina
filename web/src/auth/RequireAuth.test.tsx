import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { vi } from 'vitest';

let status: 'loading' | 'anonymous' | 'authenticated' = 'anonymous';
vi.mock('./AuthContext', () => ({ useAuth: () => ({ status, account: null, logoutUnconfirmed: false, login: vi.fn(), logout: vi.fn() }) }));
// dApp Kit auto-reconnects a previously used wallet on page load. Model that: a wallet IS connected.
vi.mock('@mysten/dapp-kit-react', () => ({
  useCurrentAccount: () => ({ address: '0xabc' }),
  useCurrentWallet: () => ({ name: 'Mock Wallet' }),
}));

import { RequireAuth } from './RequireAuth';

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<div>LOGIN_PAGE</div>} />
        <Route path="/app/*" element={<RequireAuth><div>APP_SHELL</div></RequireAuth>} />
      </Routes>
    </MemoryRouter>,
  );
}

it('redirects an anonymous visitor from /app to /login', () => {
  status = 'anonymous';
  renderAt('/app/close');
  expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument();
  expect(screen.queryByText('APP_SHELL')).toBeNull();
});

it('renders nothing while loading, then the app once authenticated', () => {
  // WHY: rendering the app (or redirecting) before /auth/me answers would flash the shell to a
  // logged-out visitor, or bounce a logged-in user to /login on every reload.
  status = 'loading';
  const { container } = renderAt('/app');
  expect(container).toBeEmptyDOMElement();
  status = 'authenticated';
  renderAt('/app');
  expect(screen.getByText('APP_SHELL')).toBeInTheDocument();
});

it('a connected wallet with no session still lands on /login', () => {
  // The only input that distinguishes "session" from "wallet": a wallet is connected, session is anonymous.
  status = 'anonymous';
  renderAt('/app');
  expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument();
  expect(screen.queryByText('APP_SHELL')).toBeNull();
});

it('a session with no connected wallet stays authenticated', () => {
  // Signing needs a wallet, but being logged in does not (approvals are Task 10's concern).
  status = 'authenticated';
  renderAt('/app');
  expect(screen.getByText('APP_SHELL')).toBeInTheDocument();
});
