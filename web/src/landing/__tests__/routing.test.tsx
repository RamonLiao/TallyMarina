import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../../AppRoutes';

// Stub the heavy app shell — this test verifies ROUTING, not the dashboard.
vi.mock('../../App', () => ({ default: () => <div>DASHBOARD_MARKER</div> }));
// Routing is under test, not the session: drive RequireAuth/LoginPage from a mutable status.
const auth = { status: 'authenticated' as 'loading' | 'anonymous' | 'authenticated', account: null, logoutUnconfirmed: false, login: vi.fn(), logout: vi.fn() };
vi.mock('../../auth/AuthContext', () => ({ useAuth: () => auth }));

describe('landing → app routing', () => {
  beforeEach(() => { auth.status = 'authenticated'; });

  it('renders the Landing at "/" and not the dashboard', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <AppRoutes />
      </MemoryRouter>,
    );
    expect(screen.queryByText('DASHBOARD_MARKER')).toBeNull();
    expect(screen.getAllByRole('button', { name: /launch app/i }).length).toBeGreaterThan(0);
  });

  it('navigates to the dashboard when Launch App is clicked', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/']}>
        <AppRoutes />
      </MemoryRouter>,
    );
    const buttons = screen.getAllByRole('button', { name: /launch app/i });
    await user.click(buttons[0]!);
    expect(screen.getByText('DASHBOARD_MARKER')).toBeInTheDocument();
  });

  it('renders the dashboard directly on a /app deep-link', () => {
    render(
      <MemoryRouter initialEntries={['/app']}>
        <AppRoutes />
      </MemoryRouter>,
    );
    expect(screen.getByText('DASHBOARD_MARKER')).toBeInTheDocument();
  });

  it('keeps the landing page public for an anonymous visitor', () => {
    auth.status = 'anonymous';
    render(<MemoryRouter initialEntries={['/']}><AppRoutes /></MemoryRouter>);
    expect(screen.getAllByRole('button', { name: /launch app/i }).length).toBeGreaterThan(0);
  });

  it('sends an anonymous /app deep-link to the login page, not the dashboard', () => {
    auth.status = 'anonymous';
    render(<MemoryRouter initialEntries={['/app']}><AppRoutes /></MemoryRouter>);
    expect(screen.queryByText('DASHBOARD_MARKER')).toBeNull();
    expect(screen.getByRole('heading', { name: 'TallyMarina' })).toBeInTheDocument();
  });

  it('keeps /auth/callback public', () => {
    auth.status = 'anonymous';
    render(<MemoryRouter initialEntries={['/auth/callback']}><AppRoutes /></MemoryRouter>);
    expect(screen.getByText(/Signing you in/)).toBeInTheDocument();
  });

  it('redirects an authenticated visitor from /login to the dashboard', () => {
    render(<MemoryRouter initialEntries={['/login']}><AppRoutes /></MemoryRouter>);
    expect(screen.getByText('DASHBOARD_MARKER')).toBeInTheDocument();
  });
});
