import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { vi } from 'vitest';
import { ApiClientError } from '../api/client';

const auth = { status: 'anonymous' as 'loading' | 'anonymous' | 'authenticated', account: null, logoutUnconfirmed: false, login: vi.fn(), logout: vi.fn() };
vi.mock('./AuthContext', () => ({ useAuth: () => auth }));
const cfg = { enokiConfigured: true };
vi.mock('../wallet/dapp-kit', () => ({ get enokiConfigured() { return cfg.enokiConfigured; } }));

import { LoginPage } from './LoginPage';

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/app" element={<div>APP_HOME</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => { auth.logoutUnconfirmed = false; auth.status = 'anonymous'; auth.login = vi.fn().mockResolvedValue(undefined); cfg.enokiConfigured = true; });

it('offers Sign in with Google and starts the login on click', async () => {
  renderPage();
  await userEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
  expect(auth.login).toHaveBeenCalledTimes(1);
});

it('shows the failure instead of failing silently when sign-in is rejected', async () => {
  auth.login = vi.fn().mockRejectedValue(new ApiClientError('NO_ID_TOKEN', 'The wallet session has no ID token', 0));
  renderPage();
  await userEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/ID token/i);
  expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeEnabled();
});

it('shows a configuration error and no sign-in button when Enoki is not configured', () => {
  // WHY: a button that opens nothing looks like a broken product; say what is missing.
  cfg.enokiConfigured = false;
  renderPage();
  expect(screen.getByRole('alert')).toHaveTextContent(/VITE_ENOKI_API_KEY/);
  expect(screen.getByRole('alert')).toHaveTextContent(/VITE_GOOGLE_CLIENT_ID/);
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
});

it('sends an already authenticated user to /app', async () => {
  auth.status = 'authenticated';
  renderPage();
  await waitFor(() => expect(screen.getByText('APP_HOME')).toBeInTheDocument());
});

it('renders nothing actionable while the session is still being checked', () => {
  auth.status = 'loading';
  renderPage();
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
});

it('tells the user when the previous sign-out could not be confirmed with the server', () => {
  // WHY: local state was cleared but the server cookie may still be valid; the next person on this browser could be signed in as the previous one.
  auth.logoutUnconfirmed = true;
  renderPage();
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Sign-out could not be confirmed with the server. Close this browser window, or sign in and sign out again.',
  );
  expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
});

it('shows no sign-out warning after a confirmed sign-out', () => {
  renderPage();
  expect(screen.queryByRole('alert')).toBeNull();
});
