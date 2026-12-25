import { render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EntityProvider, useEntityCtx } from '../app/EntityContext';
import { ReviewStep } from './ReviewStep';
import * as endpoints from '../api/endpoints';
import { useAcceptProposal, useDisposition } from '../api/hooks';
import { ApiClientError } from '../api/client';
import { StubSigningCredentialProvider, type StubSigningProps } from '../signing/testUtils';
import { periodsBody } from '../test/periodFixtures';

afterEach(() => { sessionStorage.clear(); });
beforeEach(() => { vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody()); });

function wrap(ui: React.ReactNode, signing: Partial<StubSigningProps> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <StubSigningCredentialProvider {...signing}><EntityProvider>{ui}</EntityProvider></StubSigningCredentialProvider>
    </QueryClientProvider>
  );
}
const ev = {
  id: 'e9', entityId: 'acme:pilot-001', status: 'NEEDS_REVIEW' as const,
  normalized: { coinType: '0x2::sui::SUI' },
  ai: { eventType: 'DIGITAL_ASSET_PAYMENT', purpose: 'VENDOR_PAYMENT', counterparty: '0xcp', confidence: 0.6, reasoning: 'low signal' },
  final: null, routing: 'NEEDS_REVIEW' as const,
};

it('asks the copilot and renders red flags, then approves', async () => {
  // seed entity so ctx has an id
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([ev]);
  vi.spyOn(endpoints, 'copilot').mockResolvedValue({
    explanation: 'Looks like a vendor payment.',
    redFlags: ['Counterparty not in vendor list'],
    suggestedEntry: { lines: [{ account: 'Expense', side: 'DEBIT', amountMinor: '100' }, { account: 'Cash', side: 'CREDIT', amountMinor: '100' }] },
    citations: ['policy:AP-1'],
  });
  vi.spyOn(endpoints, 'decide').mockResolvedValue({ ...ev, status: 'APPROVED', final: { eventType: 'DIGITAL_ASSET_PAYMENT', purpose: 'VENDOR_PAYMENT' } });

  render(wrap(<ReviewStep />));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: /ask copilot/i }));
  await screen.findByText('Counterparty not in vendor list');
  await userEvent.click(screen.getByRole('button', { name: /approve/i }));
  await waitFor(() => expect(endpoints.decide).toHaveBeenCalled());
});

// KEY TEST: avatar pose maps to hook state (isPending → thinking) — must fail if mapping breaks
it('avatar pose is "thinking" while copilot isPending, "confident" after advice, "raising-hand" before ask', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([ev]);

  let resolveAdvice!: (v: import('../api/types').CopilotAdvice) => void;
  vi.spyOn(endpoints, 'copilot').mockReturnValue(new Promise((res) => { resolveAdvice = res; }));

  render(wrap(<ReviewStep />));
  await screen.findByText('e9');

  // Before asking: raising-hand (NEEDS_REVIEW default)
  expect(screen.getByRole('img', { name: /raising hand/i })).toBeInTheDocument();

  // Click ask — while pending: thinking
  await userEvent.click(screen.getByRole('button', { name: /ask copilot/i }));
  await waitFor(() => expect(screen.getByRole('img', { name: /thinking/i })).toBeInTheDocument());

  // Resolve — after advice: confident
  resolveAdvice({
    explanation: 'OK', redFlags: [], suggestedEntry: null, citations: [],
  });
  await waitFor(() => expect(screen.getByRole('img', { name: /confident/i })).toBeInTheDocument());
});

// KEY TEST: "Adopt" only pre-fills the form, does NOT call decide
it('Adopt AI draft pre-fills form fields and does NOT call decide', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([ev]);
  vi.spyOn(endpoints, 'copilot').mockResolvedValue({
    explanation: 'Vendor payment.',
    redFlags: [],
    suggestedEntry: { lines: [{ account: 'Expense', side: 'DEBIT', amountMinor: '50' }] },
    citations: [],
  });
  const decideSpy = vi.spyOn(endpoints, 'decide').mockResolvedValue({ ...ev, status: 'APPROVED', final: { eventType: 'DIGITAL_ASSET_PAYMENT', purpose: 'VENDOR_PAYMENT' } });

  render(wrap(<ReviewStep />));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: /ask copilot/i }));
  await screen.findByText('Vendor payment.');

  // Click Adopt — form gets pre-filled but decide NOT called
  await userEvent.click(screen.getByRole('button', { name: /adopt ai draft/i }));
  expect(decideSpy).not.toHaveBeenCalled();

  // Fields should now reflect ai values (pre-filled, not empty)
  const inputs = screen.getAllByRole('textbox');
  const values = inputs.map((i) => (i as HTMLInputElement).value);
  expect(values.some((v) => v.length > 0)).toBe(true);
});

// KEY TEST: Approve calls useDecide with human-entered values (AI has no direct posting path)
it('Approve calls decide with human-entered final values, not AI values', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([ev]);
  const decideSpy = vi.spyOn(endpoints, 'decide').mockResolvedValue({ ...ev, status: 'APPROVED', final: { eventType: 'HUMAN_TYPE', purpose: 'HUMAN_PURPOSE' } });

  render(wrap(<ReviewStep />));
  await screen.findByText('e9');

  // Clear and type human-entered values
  const [eventTypeInput, purposeInput] = screen.getAllByRole('textbox') as HTMLInputElement[];
  await userEvent.clear(eventTypeInput!);
  await userEvent.type(eventTypeInput!, 'HUMAN_TYPE');
  await userEvent.clear(purposeInput!);
  await userEvent.type(purposeInput!, 'HUMAN_PURPOSE');

  await userEvent.click(screen.getByRole('button', { name: /approve/i }));

  await waitFor(() => expect(decideSpy).toHaveBeenCalledWith(
    'e9',
    { finalEventType: 'HUMAN_TYPE', finalPurpose: 'HUMAN_PURPOSE' }
  ));
});

// AI-unavailable/degraded: copilot error surfaces gracefully
it('surfaces gracefully when copilot call fails', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([ev]);
  vi.spyOn(endpoints, 'copilot').mockRejectedValue(new Error('Gemini unavailable'));

  render(wrap(<ReviewStep />));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: /ask copilot/i }));

  // Decide form still present — human can still approve without AI
  await waitFor(() => expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument());
  // No crash, no red-flags rendered
  expect(screen.queryByText(/red flags/i)).toBeNull();
});

// Empty queue renders "queue clear" message
it('renders queue-clear message when reviewQueue is empty', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([]);

  render(wrap(<ReviewStep />));
  await screen.findByText(/review queue clear/i);
  expect(screen.getByRole('button', { name: /post the journal/i })).toBeInTheDocument();
});

// A month that takes no approval still has to lead on: a locked month is anchored from the last step, and the step rail
// only goes back.
/** The close flow as it stands on its third step, showing which step it is on. */
function OnReview() {
  const { step, setStep } = useEntityCtx();
  useEffect(() => { setStep('review'); }, [setStep]);
  return <><ReviewStep /><p data-testid="step">{step}</p></>;
}
it.each([
  ['locked', '2026-05'],
  ['future', '2026-07'],
])('an empty queue in a %s month leads on to the journal step', async (_name, month) => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([ENTITY]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([]);
  sessionStorage.setItem(`tally.period.${ENTITY.id}`, month);

  render(wrap(<OnReview />));
  await screen.findByText(`Nothing to review in ${month}.`);
  expect(screen.queryByRole('button', { name: /post the journal/i })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Go to journal →' }));
  expect(screen.getByTestId('step')).toHaveTextContent('journal');
});

it('the active month still offers to post', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([ENTITY]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([]);
  render(wrap(<OnReview />));
  await userEvent.click(await screen.findByRole('button', { name: 'Post the journal →' }));
  expect(screen.getByTestId('step')).toHaveTextContent('journal');
  expect(screen.queryByRole('button', { name: 'Go to journal →' })).toBeNull();
});

// ---- the signing credential on the sign-off path ----
const ENTITY = { id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' };
function seed(decideError?: unknown) {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([ENTITY]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([ev]);
  const decide = vi.spyOn(endpoints, 'decide');
  if (decideError) decide.mockRejectedValue(decideError); else decide.mockResolvedValue({ ...ev, status: 'APPROVED', final: null });
  return decide;
}

it('shows nothing extra while the signing credential can sign', async () => {
  seed();
  render(wrap(<ReviewStep />));
  await screen.findByText('e9');
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button', { name: /Sign in with Google again|Reconnect wallet/ })).toBeNull();
});

it('when the credential cannot sign, a restore action sits above the form and Approve still works', async () => {
  // WHY: the server reports NO_SIGNER itself; the user must not be locked out by a client-side guess.
  const decide = seed();
  const restore = vi.fn(async () => {});
  render(wrap(<ReviewStep />, { status: 'needsReauth', restore }));
  await screen.findByText('e9');
  expect(screen.getByText('Your Google sign-in has expired for signing.')).toBeInTheDocument();
  const approve = screen.getByRole('button', { name: 'Approve' });
  expect(approve).toBeEnabled();
  await userEvent.click(screen.getByRole('button', { name: 'Sign in with Google again' }));
  expect(restore).toHaveBeenCalledTimes(1);
  await userEvent.click(approve);
  await waitFor(() => expect(decide).toHaveBeenCalled());
});

it.each(['NO_SIGNER', 'SIGNING_FAILED', 'INVALID_SIGNATURE'])('%s while the credential cannot sign: the restore action replaces the dead error line', async (code) => {
  seed(new ApiClientError(code, 'raw', 0));
  render(wrap(<ReviewStep />, { status: 'needsReauth' }));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(endpoints.decide).toHaveBeenCalled());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign in with Google again' })).toBeInTheDocument();
});

it('INVALID_SIGNATURE while the credential looks ready is still shown (nothing else would tell the user)', async () => {
  seed(new ApiClientError('INVALID_SIGNATURE', 'raw', 401));
  render(wrap(<ReviewStep />));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The signature could not be verified. Sign in again with Google and retry.');
});

it('any other error is still shown even while the credential cannot sign', async () => {
  seed(new ApiClientError('ACTION_NONCE_USED', 'raw', 409));
  render(wrap(<ReviewStep />, { status: 'walletNotAuthorized' }));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('This approval was already submitted.');
});

it('after a restore the earlier "cannot sign" error does not come back as a dead red line', async () => {
  // WHY: the error was hidden because the restore action replaced it; once the credential can sign again it must be gone, not revealed.
  seed(new ApiClientError('NO_SIGNER', 'raw', 0));
  const view = render(wrap(<ReviewStep />, { status: 'needsReauth' }));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(endpoints.decide).toHaveBeenCalled());
  expect(screen.queryByRole('alert')).toBeNull();
  view.rerender(wrap(<ReviewStep />, { status: 'ready' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Sign in with Google again' })).toBeNull());
  expect(screen.queryByRole('alert')).toBeNull();
});

it('credentials could not be read: Approve that cannot be signed still says why (no restore line is shown, so the error must be)', async () => {
  // WHY: hiding the error is only allowed when the restore action replaces it; otherwise Approve silently does nothing.
  seed(new ApiClientError('NO_SIGNER', 'raw', 0));
  render(wrap(<ReviewStep />, { status: 'none', loaded: false }));
  await screen.findByText('e9');
  expect(screen.queryByRole('button', { name: 'Sign in with Google again' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign in again with Google to approve this action.');
});

it('an approval that is still running is not reset when the credential becomes ready', async () => {
  // WHY: reset() detaches the running request: Approve would re-enable and its real result would never be shown.
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([ENTITY]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([ev]);
  vi.spyOn(endpoints, 'decide').mockReturnValue(new Promise(() => {}));
  const view = render(wrap(<ReviewStep />, { status: 'needsReauth' }));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect(await screen.findByRole('button', { name: 'Approving…' })).toBeDisabled();
  view.rerender(wrap(<ReviewStep />, { status: 'ready' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Sign in with Google again' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Approving…' })).toBeDisabled();
});

it('a real (non-signer) error is not cleared when the credential becomes ready', async () => {
  seed(new ApiClientError('ACTION_NONCE_USED', 'raw', 409));
  const view = render(wrap(<ReviewStep />, { status: 'needsReauth' }));
  await screen.findByText('e9');
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('This approval was already submitted.');
  view.rerender(wrap(<ReviewStep />, { status: 'ready' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Sign in with Google again' })).toBeNull());
  expect(screen.getByRole('alert')).toHaveTextContent('This approval was already submitted.');
});

// An event dismissed as an exception (by hand, or by accepting the agent's proposal) is no longer to be reviewed. The step
// may be read already: it must not go on offering the event until its answer happens to be old enough to be asked for again.
describe('an event dismissed as an exception leaves the step that is on screen', () => {
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    return { promise: new Promise<T>((r) => { resolve = r; }), resolve };
  };
  function Dismissals() {
    const { entity, periodId } = useEntityCtx();
    const dispose = useDisposition(entity?.id);
    const accept = useAcceptProposal(entity?.id);
    return (
      <>
        <button onClick={() => dispose.mutate({ exceptionId: 'CLASSIFY_REVIEW:e9', state: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED', periodId })}>dismiss by hand</button>
        <button onClick={() => accept.mutate(7)}>accept the proposal</button>
      </>
    );
  }

  it.each(['dismiss by hand', 'accept the proposal'])('%s', async (how) => {
    vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
    const queue = vi.spyOn(endpoints, 'reviewQueue').mockReset().mockResolvedValueOnce([ev]);
    const [dismissed, reread] = [deferred<never>(), deferred<never[]>()];
    vi.spyOn(endpoints, 'disposeException').mockReturnValue(dismissed.promise);
    vi.spyOn(endpoints, 'acceptProposal').mockReturnValue(dismissed.promise);
    render(wrap(<><ReviewStep /><Dismissals /></>));
    await screen.findByText('e9');
    queue.mockReturnValue(reread.promise);

    await userEvent.click(screen.getByRole('button', { name: how }));
    expect(queue).toHaveBeenCalledTimes(1); // nothing to read again before the server has taken it
    dismissed.resolve({} as never);
    await waitFor(() => expect(queue).toHaveBeenCalledTimes(2));
    expect(screen.getByText('e9')).toBeInTheDocument();
    reread.resolve([]);
    await waitFor(() => expect(screen.queryByText('e9')).toBeNull());
    expect(screen.getByRole('button', { name: 'Post the journal →' })).toBeInTheDocument();
  });
});
