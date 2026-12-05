import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AgentProposalCard } from './AgentProposalCard';
import type { ProposalDTO, ExceptionDTO } from '../../api/types';
import { stubSignedServer, cleanupSignedServer } from '../../test/signedFetchHarness';
import { setActionSigner } from '../../api/client';

const proposal: ProposalDTO = {
  id: 7, exceptionId: 'CLASSIFY_REVIEW:ev-1', eventId: 'ev-1', entityId: 'e1', periodId: '2026-Q2',
  action: 'deferred', reasonCode: 'PENDING_DOC', reasonNote: null,
  rationale: 'Missing the counterparty invoice; park it pending documentation.',
  confidence: 0.82, status: 'proposed', model: 'm2', createdAt: 1,
};
const exception: ExceptionDTO = {
  exceptionId: 'CLASSIFY_REVIEW:ev-1', category: 'CLASSIFY_REVIEW', eventId: 'ev-1', severity: 2,
  reason: 'r', amount: '100', ai: null, disposition: null, anchoredReadOnly: false,
};

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => { vi.restoreAllMocks(); });

describe('AgentProposalCard', () => {
  it('renders draft affordance, mono confidence text, consequence-named Accept CTA', () => {
    wrap(<AgentProposalCard proposal={proposal} exception={exception} entityId="e1" />);
    expect(screen.getByText(/AGENT PROPOSAL · NOT APPLIED/i)).toBeInTheDocument();
    expect(screen.getByText('confidence 0.82')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept — deferred as PENDING_DOC' })).toHaveClass('btn-primary');
    expect(screen.getByText(proposal.rationale)).toBeInTheDocument();
    // NOT the AUTO/threshold ConfidenceBar semantics
    expect(screen.queryByText(/AUTO/)).toBeNull();
  });

  it('shows the will-NOT-post warning only for dismissed proposals', () => {
    const { rerender } = wrap(<AgentProposalCard proposal={proposal} exception={exception} entityId="e1" />);
    expect(screen.queryByText(/will NOT post/)).toBeNull();
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <AgentProposalCard proposal={{ ...proposal, action: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' }} exception={exception} entityId="e1" />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/will NOT post/)).toBeInTheDocument();
  });

  it('renders reasonNote when present (OTHER contract)', () => {
    wrap(<AgentProposalCard proposal={{ ...proposal, reasonCode: 'OTHER', reasonNote: 'weird one-off' }} exception={exception} entityId="e1" />);
    expect(screen.getByText(/weird one-off/)).toBeInTheDocument();
  });

  it('Accept POSTs to /triage/proposals/:id/accept', async () => {
    const { finalCalls } = stubSignedServer();
    wrap(<AgentProposalCard proposal={proposal} exception={exception} entityId="e1" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Accept — / })); });
    await vi.waitFor(() => expect(finalCalls()).toHaveLength(1));
    const spy = { mock: { calls: finalCalls() } };
    expect(String(spy.mock.calls[0]![0])).toContain('/triage/proposals/7/accept');
    // Regression: fetchJson always sets content-type: application/json; a request with that
    // header but no body trips Fastify's FST_ERR_CTP_EMPTY_JSON_BODY (real-browser 500, not
    // caught by jsdom's mocked fetch unless we assert the body explicitly).
    expect(spy.mock.calls[0]![1]?.body).toBe('{}');
    cleanupSignedServer();
  });

  it('Reject expands optional note then confirms', async () => {
    const { finalCalls } = stubSignedServer();
    wrap(<AgentProposalCard proposal={proposal} exception={exception} entityId="e1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Reject…' }));
    fireEvent.change(screen.getByPlaceholderText(/why/i), { target: { value: 'not a duplicate' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Reject' })); });
    await vi.waitFor(() => expect(finalCalls()).toHaveLength(1));
    expect(String(finalCalls()[0]![0])).toContain('/triage/proposals/7/reject');
    expect(finalCalls()[0]![1]?.body).toContain('not a duplicate');
    cleanupSignedServer();
  });

  it('hidden when anchoredReadOnly', () => {
    wrap(<AgentProposalCard proposal={proposal} exception={{ ...exception, anchoredReadOnly: true }} entityId="e1" />);
    expect(screen.queryByText(/AGENT PROPOSAL/)).toBeNull();
  });

  it('Accept goes through the signed path; a cancelled signature shows the cancel message, sends no final request and is retryable', async () => {
    const { fetchMock } = stubSignedServer();
    setActionSigner(async () => { throw new Error('User rejected'); });
    wrap(<AgentProposalCard proposal={proposal} exception={exception} entityId="e1" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Accept/ })); });
    expect(await screen.findByText('Signing was cancelled.')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1); // prepare only
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/triage\/proposals\/7\/accept$/);
    expect(screen.getByRole('button', { name: /^Accept/ })).toBeEnabled();
    cleanupSignedServer();
  });

  it('Reject sends the note in the signed body and maps CREDENTIAL_NOT_BOUND to its message', async () => {
    const { fetchMock, finalCalls } = stubSignedServer({ error: { code: 'CREDENTIAL_NOT_BOUND', message: 'x' } }, 403);
    wrap(<AgentProposalCard proposal={proposal} exception={exception} entityId="e1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Reject…' }));
    fireEvent.change(screen.getByPlaceholderText(/Why\?/), { target: { value: 'wrong' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Reject' })); });
    expect(await screen.findByText('This wallet is not linked to your account as a signing credential.')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(finalCalls()[0]![1].body as string)).toEqual({ note: 'wrong' });
    cleanupSignedServer();
  });
});
