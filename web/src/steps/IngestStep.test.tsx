import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EntityProvider, useEntityCtx } from '../app/EntityContext';
import { IngestStep } from './IngestStep';
import * as endpoints from '../api/endpoints';
import { periodsBody } from '../test/periodFixtures';

afterEach(() => { sessionStorage.clear(); });

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}><EntityProvider>{ui}</EntityProvider></QueryClientProvider>;
}

it('loads the seeded entity then ingests fixture events', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([
    { id: 'acme:pilot-001', displayName: 'Acme Pilot', chainObjectId: '0x1', originalPackageId: '0x3' },
  ]);
  vi.spyOn(endpoints, 'ingest').mockResolvedValue({ ingested: 7, events: [] });

  render(wrap(<IngestStep />));
  await screen.findByText('Acme Pilot');
  await userEvent.click(screen.getByRole('button', { name: /ingest/i }));
  await waitFor(() => expect(screen.getByText(/7/)).toBeInTheDocument());
});

it('shows empty state when no entity exists', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([]);

  render(wrap(<IngestStep />));
  await waitFor(() => expect(screen.getByText(/No demo entity seeded\./)).toBeInTheDocument());
});

// NOTE: IngestStep itself renders NO events table (deferred to the Classify
// step). The opportunistic `normalized.eventTime`/amount safe-access rendering
// — and its `'—'` fallback for absent keys — lives with the events Table in a
// later step, and is asserted there. This test only verifies that ingest
// succeeds and reports its count when the payload carries event-bearing rows
// with heterogeneous `normalized` shapes (one with `eventTime`, one empty) —
// it does NOT claim to cover the safe-accessor rendering.
it('reports the ingested count for event-bearing payloads with mixed normalized shapes', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([
    { id: 'acme:pilot-001', displayName: 'Acme Pilot', chainObjectId: '0x1', originalPackageId: '0x3' },
  ]);
  vi.spyOn(endpoints, 'ingest').mockResolvedValue({
    ingested: 2,
    events: [
      { id: 'e1', entityId: 'acme:pilot-001', status: 'INGESTED' as const, normalized: { eventTime: '2024-01-01' }, ai: null, final: null, routing: {} as never },
      { id: 'e2', entityId: 'acme:pilot-001', status: 'INGESTED' as const, normalized: {}, ai: null, final: null, routing: {} as never },
    ],
  });

  render(wrap(<IngestStep />));
  await screen.findByText('Acme Pilot');
  await userEvent.click(screen.getByRole('button', { name: /ingest/i }));
  await waitFor(() => expect(screen.getByText(/Ingested 2 events/)).toBeInTheDocument());
});

it('button label changes to Ingesting… while pending', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([
    { id: 'acme:pilot-001', displayName: 'Acme Pilot', chainObjectId: '0x1', originalPackageId: '0x3' },
  ]);
  let resolve!: (v: { ingested: number; events: [] }) => void;
  vi.spyOn(endpoints, 'ingest').mockReturnValue(new Promise(r => { resolve = r; }));

  render(wrap(<IngestStep />));
  await screen.findByText('Acme Pilot');
  await userEvent.click(screen.getByRole('button', { name: /ingest fixture/i }));
  expect(screen.getByRole('button', { name: /ingesting/i })).toBeInTheDocument();
  resolve({ ingested: 0, events: [] });
});

// A locked month is anchored from the last step, and changing month starts the flow here. The only way on must not be a
// write: ingest classifies the whole company's waiting events.
describe('the way on to Classify', () => {
  const ENTITY = { id: 'acme:pilot-001', displayName: 'Acme Pilot', chainObjectId: '0x1', originalPackageId: '0x3' };
  const EVENT = { id: 'e1', entityId: ENTITY.id, status: 'POSTED' as const, normalized: {}, ai: null, final: null, routing: null };
  function StepProbe() { return <p data-testid="step">{useEntityCtx().step}</p>; }
  const ingestButton = () => screen.findByRole('button', { name: 'Ingest fixture' });
  const onward = () => screen.queryByRole('button', { name: 'Go to classification →' });

  /** The step for one month. */
  async function open(month: string, events: Array<typeof EVENT>) {
    vi.spyOn(endpoints, 'listEntities').mockResolvedValue([ENTITY]);
    vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
    vi.spyOn(endpoints, 'listEvents').mockResolvedValue(events as never);
    const ingest = vi.spyOn(endpoints, 'ingest').mockResolvedValue({ ingested: 0, events: [] });
    sessionStorage.setItem(`tally.period.${ENTITY.id}`, month);
    render(wrap(<><IngestStep /><StepProbe /></>));
    return ingest;
  }

  it.each([['with events', [EVENT]], ['without events', []]])('a locked month %s takes no ingest, says why, and leads on', async (_name, events) => {
    const ingest = await open('2026-05', events);
    const button = await ingestButton();
    await waitFor(() => expect(button).toBeDisabled());
    expect(button).toHaveAccessibleDescription('2026-05 is locked');
    expect(screen.getByText('2026-05 is locked')).toBeInTheDocument();
    await userEvent.click(onward()!);
    expect(screen.getByTestId('step')).toHaveTextContent('classify');
    expect(ingest).not.toHaveBeenCalled();
  });

  it.each([['active', '2026-06'], ['future', '2026-07']])('the %s month: with events, it offers both', async (_name, month) => {
    const ingest = await open(month, [EVENT]);
    await screen.findByRole('button', { name: 'Go to classification →' });
    expect(await ingestButton()).toBeEnabled();
    expect(screen.queryByText(/is locked/)).toBeNull();
    await userEvent.click(onward()!);
    expect(screen.getByTestId('step')).toHaveTextContent('classify');
    expect(ingest).not.toHaveBeenCalled();
  });

  it('an active month without events offers the ingest alone', async () => {
    const ingest = await open('2026-06', []);
    const button = await ingestButton();
    await waitFor(() => expect(endpoints.listEvents).toHaveBeenCalledWith(ENTITY.id, '2026-06')); // read, and empty
    expect(button).toBeEnabled();
    expect(onward()).toBeNull();
    await userEvent.click(button);
    expect(ingest).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId('step')).toHaveTextContent('classify'));
  });
});
