import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { AuthCallback } from './AuthCallback';

it('shows a waiting message and does not touch storage or the URL fragment', () => {
  // WHY: the Enoki popup's opener reads this page's URL itself; our page must not read, forward or
  // persist the token that sits in the fragment.
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const getItem = vi.spyOn(Storage.prototype, 'getItem');
  render(<MemoryRouter initialEntries={['/auth/callback#id_token=SECRET']}><AuthCallback /></MemoryRouter>);
  expect(screen.getByText(/Signing you in/)).toBeInTheDocument();
  expect(document.body.textContent).not.toContain('SECRET');
  expect(setItem).not.toHaveBeenCalled();
  expect(getItem).not.toHaveBeenCalled();
  setItem.mockRestore();
  getItem.mockRestore();
});
