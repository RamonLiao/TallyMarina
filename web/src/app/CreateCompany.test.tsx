import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { EntityProvider, useEntityCtx } from './EntityContext';
import { ApiClientError } from '../api/client';
import * as endpoints from '../api/endpoints';
import { CreateCompany } from './CreateCompany';

function Probe() {
  const { entity } = useEntityCtx();
  return <output aria-label="selected">{entity ? entity.id : 'none'}</output>;
}

function renderIt() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <EntityProvider><CreateCompany /><Probe /></EntityProvider>
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => { vi.restoreAllMocks(); });

const created = { id: 'e-new', displayName: 'Acme Ltd', chainObjectId: null, capObjectId: null, originalPackageId: null };

it('creates a company with the trimmed name and selects it', async () => {
  const spy = vi.spyOn(endpoints, 'createEntity').mockResolvedValue(created);
  renderIt();
  await userEvent.type(screen.getByLabelText('Company name'), '  Acme Ltd  ');
  await userEvent.click(screen.getByRole('button', { name: 'Create company' }));
  await waitFor(() => expect(screen.getByLabelText('selected')).toHaveTextContent('e-new'));
  expect(spy).toHaveBeenCalledWith('Acme Ltd');
});

it('disables submit for an empty or whitespace-only name and for more than 80 characters, counted as code points', async () => {
  vi.spyOn(endpoints, 'createEntity').mockResolvedValue(created);
  renderIt();
  const btn = screen.getByRole('button', { name: 'Create company' });
  const input = screen.getByLabelText('Company name');
  expect(btn).toBeDisabled();
  await userEvent.type(input, '   ');
  expect(btn).toBeDisabled();
  await userEvent.clear(input);
  // 80 emoji = 80 code points but 160 UTF-16 units: a .length check would wrongly reject it.
  await userEvent.type(input, '😀'.repeat(80));
  expect(btn).toBeEnabled();
  await userEvent.type(input, 'x');
  expect(btn).toBeDisabled();
});

it('shows the server message when the name is rejected and does not select anything', async () => {
  vi.spyOn(endpoints, 'createEntity').mockRejectedValue(new ApiClientError('VALIDATION', 'displayName must not contain control characters', 400));
  renderIt();
  await userEvent.type(screen.getByLabelText('Company name'), 'Acme');
  await userEvent.click(screen.getByRole('button', { name: 'Create company' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('displayName must not contain control characters');
  expect(screen.getByLabelText('selected')).toHaveTextContent('none');
});
