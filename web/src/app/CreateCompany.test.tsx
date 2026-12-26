import { render, screen, waitFor, within } from '@testing-library/react';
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

const created = { id: 'e-new', displayName: 'Acme Ltd', chainObjectId: null, originalPackageId: null };

it('creates a company with the trimmed name and selects it', async () => {
  const spy = vi.spyOn(endpoints, 'createEntity').mockResolvedValue(created);
  renderIt();
  await userEvent.type(screen.getByLabelText('Company name'), '  Acme Ltd  ');
  await userEvent.click(screen.getByRole('button', { name: 'Create company' }));
  await waitFor(() => expect(screen.getByLabelText('selected')).toHaveTextContent('e-new'));
  expect(spy).toHaveBeenCalledWith({ displayName: 'Acme Ltd', timezone: 'Asia/Taipei' });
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

// WHY: the timezone and the first month decide which month every transaction is booked in, and which are refused.
const zone = () => screen.getByRole('combobox', { name: 'Timezone' });
const month = () => screen.getByRole('textbox', { name: 'First month (optional)' });
const submit = () => screen.getByRole('button', { name: /^(Create company|Creating…)$/ });
async function fill(firstPeriod?: string) {
  await userEvent.type(screen.getByLabelText('Company name'), 'Acme');
  if (firstPeriod) await userEvent.type(month(), firstPeriod);
}

it('asks for a timezone, starting in Taipei, and for an optional first month it does not guess', () => {
  renderIt();
  expect(zone()).toHaveValue('Asia/Taipei');
  expect(zone()).toHaveAccessibleDescription('Decides which month a transaction falls in.');
  expect(within(zone()).getByRole('option', { name: 'UTC' }).parentElement).toHaveAttribute('label', 'Other');
  expect(within(zone()).getByRole('option', { name: 'Europe/Paris' }).parentElement).toHaveAttribute('label', 'Europe');
  expect(month()).toHaveValue('');
  expect(month()).not.toBeRequired();
  expect(month()).not.toHaveAttribute('max');
  expect(month()).not.toHaveAttribute('inputmode');
  expect(month()).toHaveAttribute('placeholder', 'YYYY-MM');
  expect(month()).toHaveAttribute('title', 'YYYY-MM, for example 2026-04');
  expect(month()).toHaveAccessibleDescription('Leave it empty to start the books in the current month. Earlier transactions are refused.');
  expect(screen.getByText('You can change these in Settings until something is posted.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Fiscal year starts in')).toBeNull();
});

it('sends the chosen timezone and first month', async () => {
  const spy = vi.spyOn(endpoints, 'createEntity').mockResolvedValue(created);
  renderIt();
  await fill('2026-04');
  await userEvent.selectOptions(zone(), 'Europe/Paris');
  await userEvent.click(submit());
  expect(spy).toHaveBeenCalledWith({ displayName: 'Acme', timezone: 'Europe/Paris', firstPeriod: '2026-04' });
});

it('does not send a first month that is not YYYY-MM', async () => {
  const spy = vi.spyOn(endpoints, 'createEntity').mockResolvedValue(created);
  renderIt();
  await fill('2026/04');
  await userEvent.click(submit());
  expect(spy).not.toHaveBeenCalled();
});

it('holds every field while it sends', async () => {
  let release!: () => void;
  vi.spyOn(endpoints, 'createEntity').mockReturnValue(new Promise((r) => { release = () => r(created); }));
  renderIt();
  await fill();
  await userEvent.click(submit());
  expect(submit()).toHaveTextContent('Creating…');
  expect(submit()).toBeDisabled();
  for (const f of [screen.getByLabelText('Company name'), zone(), month()]) expect(f).toBeDisabled();
  release();
  await waitFor(() => expect(screen.getByLabelText('selected')).toHaveTextContent('e-new'));
});

it.each([
  ['firstPeriod', month, 'Leave it empty to start the books in the current month. Earlier transactions are refused. ', '{Backspace}'],
  ['timezone', zone, 'Decides which month a transaction falls in. ', 'Asia/Tokyo'],
])('shows a refusal that names %s beside that field, focused, until the field is edited', async (field, control, help, edit) => {
  vi.spyOn(endpoints, 'createEntity').mockRejectedValue(new ApiClientError('VALIDATION', 'the server says no', 400, field));
  renderIt();
  await fill('2027-13');
  await userEvent.click(submit());
  await screen.findByText('the server says no');
  expect(control()).toHaveAttribute('aria-invalid', 'true');
  expect(control()).toHaveAccessibleDescription(`${help}the server says no`);
  expect(control()).toHaveFocus();
  expect(screen.queryByRole('alert')).toBeNull();
  if (edit === '{Backspace}') await userEvent.type(control(), edit);
  else await userEvent.selectOptions(control(), edit);
  expect(screen.queryByText('the server says no')).toBeNull();
  expect(control()).not.toHaveAttribute('aria-invalid');
});

it.each([
  ['a 409', new ApiClientError('PERIOD_NOT_FOUND', 'no period', 409), 'no period'],
  ['the network', new TypeError('Failed to fetch'), 'Failed to fetch'],
])('shows %s under the form and marks no field', async (_name, error, message) => {
  vi.spyOn(endpoints, 'createEntity').mockRejectedValue(error);
  renderIt();
  await fill('2026-04');
  await userEvent.click(submit());
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  for (const f of [zone(), month()]) expect(f).not.toHaveAttribute('aria-invalid');
  expect(screen.getByRole('alert').closest('form')).toBeNull();
});
