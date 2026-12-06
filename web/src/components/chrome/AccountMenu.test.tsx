import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';

const auth = {
  status: 'authenticated' as 'loading' | 'anonymous' | 'authenticated',
  account: { id: 'acc-1', email: 'ada@example.com' } as { id: string; email: string } | null,
  login: vi.fn(),
  logout: vi.fn(),
};
vi.mock('../../auth/AuthContext', () => ({ useAuth: () => auth }));

import { AccountMenu } from './AccountMenu';

beforeEach(() => {
  auth.status = 'authenticated';
  auth.account = { id: 'acc-1', email: 'ada@example.com' };
  auth.logout = vi.fn().mockResolvedValue(undefined);
});

it('shows the signed-in email', () => {
  render(<AccountMenu />);
  expect(screen.getByText('ada@example.com')).toBeInTheDocument();
});

it('Sign out calls logout', async () => {
  render(<AccountMenu />);
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(auth.logout).toHaveBeenCalledTimes(1);
});

it('renders nothing without an account', () => {
  auth.status = 'anonymous';
  auth.account = null;
  const { container } = render(<AccountMenu />);
  expect(container).toBeEmptyDOMElement();
});
