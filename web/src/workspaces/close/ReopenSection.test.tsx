// web/src/workspaces/close/ReopenSection.test.tsx
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReopenRequestDTO, ReopenViewer } from '../../api/types';
import { setActionSigner } from '../../api/client';
import { StubSigningCredentialProvider } from '../../signing/testUtils';
import { ReopenSection } from './ReopenSection';
import { CloseCockpit } from './CloseCockpit';

const cockpitRefetch = vi.fn(async () => {});
vi.mock('../../data/useCloseCockpit', () => ({
  useCloseCockpit: () => ({
    data: { lights: [], status: 'LOCKED', anchored: false, closeable: false, reopenCount: 0, anchorStaleness: null, pendingReview: false },
    loading: false, error: undefined, refetch: cockpitRefetch,
  }),
}));
vi.mock('../../app/WorkspaceContext', () => ({ useWorkspace: () => ({ setWorkspace: vi.fn() }) }));
vi.mock('../../app/EntityContext', () => ({ useEntityCtx: () => ({ setStep: vi.fn(), periodId: '2026-06' }) }));
vi.mock('./RevaluationCard', () => ({ RevaluationCard: () => null }));

afterEach(() => { setActionSigner(null); vi.unstubAllGlobals(); cockpitRefetch.mockClear(); });

const row = (over: Partial<ReopenRequestDTO> = {}): ReopenRequestDTO => ({
  id: 'ror_1', periodId: '2026-06', status: 'OPEN', reasonCode: 'ERROR_CORRECTION', restatementReason: 'misposted lot',
  affectedAmountEstimate: '150000', requestedBy: 'a@x.test', requestedAt: Date.UTC(2026, 11, 24, 6, 2),
  decidedBy: null, decidedAt: null, separation: null, membersRemovedSinceLock: null, membersJoinedSinceLock: null, ...over,
});
const approved = (over: Partial<ReopenRequestDTO> = {}) => row({
  status: 'APPROVED', decidedBy: 'b@x.test', decidedAt: Date.UTC(2026, 11, 24, 7, 0), separation: 'SEPARATED',
  membersRemovedSinceLock: [], membersJoinedSinceLock: [], ...over,
});
const OTHER: ReopenViewer = { isRequester: false, approvalWouldBe: 'SEPARATED', joinedSinceLock: [] };
const WAITING: ReopenViewer = { isRequester: true, approvalWouldBe: null, joinedSinceLock: [] };
const SOLO: ReopenViewer = { isRequester: true, approvalWouldBe: 'SINGLE_MEMBER', joinedSinceLock: [] };
const NONE: ReopenViewer = { isRequester: false, approvalWouldBe: null, joinedSinceLock: [] };

/** A server whose GET answers `state`; signed posts answer `post` (status, body) and may change `state` first. */
function server(requests: ReopenRequestDTO[] = [], viewer: ReopenViewer = NONE) {
  const s = {
    state: { requests, viewer },
    read: async (): Promise<Response> => new Response(JSON.stringify(s.state), { status: 200 }),
    post: (_path: string): [number, unknown] => [200, {}],
  };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'GET') return s.read();
    if ((init!.headers as Record<string, string>)['x-action-prepare']) {
      return new Response(JSON.stringify({ nonce: 'n1', statement: 'S' }), { status: 200 });
    }
    const [status, body] = s.post(url);
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  setActionSigner(async () => ({ signature: 'sig', address: '0xabc' }));
  const posts = () => fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST');
  const finals = () => posts().filter((c) => !(c[1]!.headers as Record<string, string>)['x-action-prepare']).map((c) => String(c[0]));
  const reads = () => fetchMock.mock.calls.length - posts().length;
  return Object.assign(s, { fetchMock, posts, finals, reads });
}

const onChanged = vi.fn(async () => {});
function renderSection(props: Partial<Parameters<typeof ReopenSection>[0]> = {}) {
  onChanged.mockClear();
  return render(
    <StubSigningCredentialProvider>
      <ReopenSection entityId="e1" periodId="2026-06" status="LOCKED" reopenCount={0} onChanged={onChanged} {...props} />
    </StubSigningCredentialProvider>,
  );
}
const btn = (name: string) => screen.getByRole('button', { name });
const noBtn = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull();
const ACTIONS = ['Reopen…', 'Approve & reopen', 'Decline', 'Withdraw request'];
const noActions = () => ACTIONS.forEach(noBtn);
const heading = () => screen.getByRole('heading', { name: 'Reopen' });
const refocus = () => act(async () => { window.dispatchEvent(new Event('focus')); });

describe('ReopenSection', () => {
  it('asks for a reopen without approving it, then says so and shows the request', async () => {
    const s = server();
    s.post = () => { s.state = { requests: [row()], viewer: WAITING }; return [201, {}]; };
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Reopen…' }));
    noBtn('Reopen…');
    expect(screen.getByRole('button', { name: 'Request reopen' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Restatement reason (required)'), 'misposted lot');
    await userEvent.click(btn('Request reopen'));
    expect(await screen.findByText('Reopen requested.')).toHaveAttribute('role', 'status');
    expect(s.finals()).toHaveLength(1);
    expect(s.finals()[0]).toMatch(/\/period\/reopen-requests$/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Waiting for another member to approve.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it('Cancel on the form sends nothing and returns focus to the trigger', async () => {
    const s = server();
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Reopen…' }));
    await userEvent.click(btn('Cancel'));
    expect(btn('Reopen…')).toHaveFocus();
    expect(s.posts()).toHaveLength(0);
  });

  it('a request that already exists closes the form, keeps the message and shows the open one', async () => {
    const s = server();
    s.post = () => {
      s.state = { requests: [row()], viewer: OTHER };
      return [409, { error: { code: 'REOPEN_REQUEST_EXISTS', message: 'x' } }];
    };
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Reopen…' }));
    await userEvent.type(screen.getByLabelText('Restatement reason (required)'), 'r');
    await userEvent.click(btn('Request reopen'));
    expect(await screen.findByRole('alert')).toHaveTextContent('A reopen request for this period is already open.');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(btn('Approve & reopen')).toBeInTheDocument();
  });

  it.each([['NO_SIGNER', 'Sign in again with Google to approve this action.'], ['CANCELLED', 'Signing was cancelled.']])(
    'request and approve both report %s and stay retryable', async (kind, text) => {
      const fail = () => setActionSigner(kind === 'NO_SIGNER' ? null : async () => { throw new Error('User rejected'); });
      const s = server();
      renderSection();
      fail();
      await userEvent.click(await screen.findByRole('button', { name: 'Reopen…' }));
      await userEvent.type(screen.getByLabelText('Restatement reason (required)'), 'typed');
      await userEvent.click(btn('Request reopen'));
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      expect(screen.getByLabelText('Restatement reason (required)')).toHaveValue('typed');
      await userEvent.click(btn('Cancel'));

      s.state = { requests: [row()], viewer: OTHER };
      await refocus();
      await userEvent.click(await screen.findByRole('button', { name: 'Approve & reopen' }));
      await userEvent.click(btn('Sign and approve'));
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      expect(await screen.findByRole('button', { name: 'Approve & reopen' })).toBeInTheDocument();
      expect(s.finals()).toHaveLength(0);
    });

  it('the requester who cannot approve only waits or withdraws, and gets no one-person warning', async () => {
    // WHY: the warning follows the server's answer about approval, not "you are the requester".
    server([row()], WAITING);
    renderSection();
    expect(await screen.findByText('Waiting for another member to approve.')).toBeInTheDocument();
    expect(btn('Withdraw request')).toBeInTheDocument();
    noBtn('Approve & reopen'); noBtn('Decline'); noBtn('Reopen…');
    expect(screen.queryByText(/Single member, not separated/)).toBeNull();
  });

  it('shows who asked, when, why and the estimate exactly as typed', async () => {
    server([row({ affectedAmountEstimate: '0150,000.0' })], OTHER);
    renderSection();
    expect(await screen.findByText('Reopen requested')).toBeInTheDocument();
    expect(screen.getByText(/a@x\.test/)).toHaveTextContent('Error correction');
    expect(document.querySelector('time')).toHaveAttribute('dateTime', '2026-12-24T06:02:00.000Z');
    expect(screen.getByText('misposted lot')).toBeInTheDocument();
    expect(screen.getByText('Affected amount estimate: 0150,000.0')).toBeInTheDocument();
  });

  it.each([
    ['Approve & reopen', 'Sign and approve', OTHER, 'approve', 'Period reopened.', /Approving/],
    ['Decline', 'Sign and decline', OTHER, 'close', 'Request declined.', /Declining/],
    ['Withdraw request', 'Sign and withdraw', WAITING, 'close', 'Request withdrawn.', /Withdrawing/],
  ] as const)('%s sends nothing until confirmed, then acts on the shown request', async (verb, confirm, viewer, path, ok, detail) => {
    // WHY: the Google credential signs silently; without the confirm step one click reopens a period.
    const s = server([row({ id: 'ror_9' })], viewer);
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: verb }));
    const box = screen.getByRole('group', { name: /Sign with/ });
    expect(within(box).getByText(detail)).toHaveTextContent('a@x.test');
    expect(within(box).getByText(detail)).toHaveTextContent('2026-06');
    noBtn(verb);
    await userEvent.click(within(box).getByRole('button', { name: 'Cancel' }));
    expect(s.posts()).toHaveLength(0);
    expect(btn(verb)).toHaveFocus();

    s.post = () => { s.state = { requests: [], viewer: NONE }; return [200, {}]; };
    await userEvent.click(btn(verb));
    expect(s.posts()).toHaveLength(0);
    await userEvent.click(btn(confirm));
    expect(await screen.findByText(ok)).toHaveAttribute('role', 'status');
    expect(s.finals()).toEqual([expect.stringMatching(new RegExp(`/period/reopen-requests/ror_9/${path}$`))]);
    expect(onChanged).toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: /Sign with/ })).toBeNull();
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it('stays Signing… from the click until the call ends', async () => {
    server([row()], OTHER);
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve & reopen' }));
    setActionSigner(() => new Promise(() => {}));
    await userEvent.click(btn('Sign and approve'));
    expect(btn('Signing…')).toHaveAttribute('aria-disabled', 'true');
    noActions();
  });

  it('closes the confirm box without sending when the shown request changes under it', async () => {
    const s = server([row()], OTHER);
    renderSection();
    await screen.findByRole('button', { name: 'Approve & reopen' });
    let release!: (r: Response) => void;
    s.read = () => new Promise<Response>((res) => { release = res; });
    await refocus(); // in flight before the box opens
    await userEvent.click(btn('Approve & reopen'));
    await act(async () => {
      release(new Response(JSON.stringify({ requests: [row({ id: 'ror_2', restatementReason: 'another' })], viewer: OTHER }), { status: 200 }));
    });
    await screen.findByText('another');
    expect(screen.queryByRole('group', { name: /Sign with/ })).toBeNull();
    expect(s.posts()).toHaveLength(0);
  });

  it('a failed re-read keeps the older data, alerts, and offers no action until a read succeeds', async () => {
    const s = server([row()], OTHER);
    renderSection();
    await screen.findByRole('button', { name: 'Approve & reopen' });
    const good = s.read;
    s.read = async () => { throw new Error('offline'); };
    await refocus();
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.getByText('misposted lot')).toBeInTheDocument();
    noActions();
    s.read = good;
    await userEvent.click(btn('Try again'));
    expect(await screen.findByRole('button', { name: 'Approve & reopen' })).toBeInTheDocument();
  });

  it('a failed re-read with nothing open withholds the trigger too', async () => {
    const s = server([approved()]);
    renderSection();
    await screen.findByRole('button', { name: 'Reopen…' });
    s.read = async () => { throw new Error('offline'); };
    await refocus();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    noActions();
  });

  it('shows neither trigger nor card while loading, and an alert but no trigger when the first read fails', async () => {
    // WHY: "could not read" must never look like "no request".
    const s = server();
    let fail!: (e: Error) => void;
    s.read = () => new Promise<Response>((_res, rej) => { fail = rej; });
    const { container } = renderSection();
    expect(container).toBeEmptyDOMElement();
    await act(async () => { fail(new Error('offline')); });
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(btn('Try again')).toBeInTheDocument();
    noActions();
  });

  it('warns a one-member company before approving', async () => {
    server([row()], SOLO);
    renderSection();
    const note = await screen.findByText(/This company has one member/);
    expect(note).toHaveTextContent('This company has one member. The approval will be recorded as "Single member, not separated".');
    expect(btn('Approve & reopen')).toBeInTheDocument();
    expect(btn('Withdraw request')).toBeInTheDocument();
    noBtn('Decline');
  });

  it('does not warn the sole remaining member who is not the requester', async () => {
    server([row()], OTHER);
    renderSection();
    expect(await screen.findByRole('button', { name: 'Approve & reopen' })).toBeInTheDocument();
    expect(btn('Decline')).toBeInTheDocument();
    expect(screen.queryByText(/Single member, not separated/)).toBeNull();
  });

  it('lists decided requests with the mark, the removed members and the reason', async () => {
    server([
      approved({ id: '1', requestedBy: 'a@x.test', decidedBy: 'a@x.test', separation: 'SINGLE_MEMBER', membersRemovedSinceLock: ['b@x.test'] }),
      approved({ id: '2', restatementReason: 'second' }),
      row({ id: '3', status: 'DECLINED', decidedBy: 'd@x.test', decidedAt: 1 }),
      row({ id: '4', status: 'WITHDRAWN', decidedBy: 'a@x.test', decidedAt: 1 }),
    ]);
    renderSection({ status: 'OPEN', reopenCount: 2 });
    expect(await screen.findByRole('heading', { name: 'Reopen history' })).toBeInTheDocument();
    const [solo, sep, declined, withdrawn] = screen.getAllByRole('listitem');
    expect(solo).toHaveTextContent('Approved · a@x.test → a@x.test');
    expect(within(solo!).getByText('Single member, not separated')).toBeInTheDocument();
    expect(within(solo!).queryByText('Separated')).toBeNull();
    expect(solo).toHaveTextContent('Members removed since the lock: b@x.test');
    expect(within(sep!).getByText('Separated')).toBeInTheDocument();
    expect(sep).not.toHaveTextContent('Members removed since the lock:');
    expect(sep).toHaveTextContent('Error correction');
    expect(sep).toHaveTextContent('second');
    expect(declined).toHaveTextContent('Declined · a@x.test → d@x.test');
    expect(withdrawn).toHaveTextContent('Withdrawn · a@x.test');
    expect(withdrawn).not.toHaveTextContent('→');
    expect(screen.queryByText(/before approvals were tracked/)).toBeNull();
    noActions();
  });

  it('names who joined after the lock in the history', async () => {
    // WHY: a second account invited after the lock still reads "Separated"; this line is what gives it away.
    server([
      approved({ id: '1', membersJoinedSinceLock: ['b@x.test'] }),
      approved({ id: '2', membersJoinedSinceLock: [] }),
      approved({ id: '3', membersJoinedSinceLock: null }),
      row({ id: '4', status: 'DECLINED', decidedBy: 'd@x.test', decidedAt: 1 }),
    ]);
    renderSection({ status: 'OPEN', reopenCount: 3 });
    await screen.findByRole('heading', { name: 'Reopen history' });
    const [named, nobody, unrecorded, declined] = screen.getAllByRole('listitem');
    expect(named).toHaveTextContent('Joined after the lock: b@x.test');
    expect(nobody).not.toHaveTextContent('Joined after the lock');
    expect(unrecorded).not.toHaveTextContent('Joined after the lock');
    // WHY: an approval from before joins were tracked must not read like one that was checked and found clean.
    expect(unrecorded).toHaveTextContent('Joins after the lock were not recorded');
    for (const li of [named, nobody, declined]) expect(li).not.toHaveTextContent('not recorded');
  });

  it('says before signing that the record will name a newcomer', async () => {
    server([row()], { ...OTHER, joinedSinceLock: ['b@x.test'] });
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve & reopen' }));
    const box = () => screen.getByRole('group', { name: /Sign with/ });
    expect(box()).toHaveTextContent('The record will show who joined after the lock: b@x.test.');
    await userEvent.click(within(box()).getByRole('button', { name: 'Cancel' }));
    await userEvent.click(btn('Decline'));
    expect(box()).not.toHaveTextContent('joined after the lock');
  });

  it('approving with nobody new says nothing about joining', async () => {
    server([row()], OTHER);
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve & reopen' }));
    expect(screen.getByRole('group', { name: /Sign with/ })).not.toHaveTextContent('joined after the lock');
  });

  it('keeps rows after the fifth behind "Show N earlier"', async () => {
    server(Array.from({ length: 7 }, (_, i) => approved({ id: String(i) })));
    const { container } = renderSection({ status: 'OPEN', reopenCount: 7 });
    expect(await screen.findByText('Show 2 earlier')).toBeInTheDocument();
    expect(container.querySelectorAll('details li')).toHaveLength(2);
    expect(container.querySelectorAll('li')).toHaveLength(7);
  });

  it.each([[[]], [[approved()]]])('says when there were reopens from before approvals were tracked', async (requests) => {
    server(requests);
    renderSection({ status: 'OPEN', reopenCount: 2 });
    expect(await screen.findByText('Earlier reopens were recorded before approvals were tracked.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Reopen history' })).toBeInTheDocument();
  });

  it('renders user text as text', async () => {
    const attack = '<img src=x onerror=alert(1)>';
    server([row({ restatementReason: attack, affectedAmountEstimate: attack }), approved({ id: '2', restatementReason: attack, membersRemovedSinceLock: [attack], membersJoinedSinceLock: [attack] })], { ...OTHER, joinedSinceLock: [attack] });
    const { container } = renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve & reopen' }));
    expect(screen.getAllByText(attack).length).toBeGreaterThan(0);
    expect(screen.getByText(`Joined after the lock: ${attack}`)).toBeInTheDocument();
    expect(screen.getByRole('group', { name: /Sign with/ })).toHaveTextContent(`joined after the lock: ${attack}.`);
    expect(container.querySelector('img')).toBeNull();
  });

  it.each([
    ['REOPEN_NEEDS_OTHER_MEMBER', 'Another member has to approve this request.'],
    ['REOPEN_REQUEST_CLOSED', 'This request was already decided.'],
  ])('approve answering %s shows why and re-reads', async (code, text) => {
    const s = server([row()], SOLO);
    s.post = () => [409, { error: { code, message: 'x' } }];
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve & reopen' }));
    const before = s.reads();
    await userEvent.click(btn('Sign and approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    await waitFor(() => expect(s.reads()).toBe(before + 1));
    expect(onChanged).toHaveBeenCalled();
  });

  it('a focus re-read that cannot read the requests leaves the cockpit alone', async () => {
    // WHY: the cockpit drops its data on a failed read; coming back to the window offline must not blank the screen.
    const s = server([row()], OTHER);
    renderSection();
    await screen.findByRole('button', { name: 'Approve & reopen' });
    s.read = async () => { throw new Error('offline'); };
    await refocus();
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.getByText('misposted lot')).toBeInTheDocument();
    noActions();
  });

  /** The form is open with typed text, the request fails, and so does the re-read after it. */
  async function failRequestAndReread() {
    const s = server();
    s.post = () => {
      s.read = async () => { throw new Error('offline'); };
      return [500, { error: { code: 'BOOM', message: 'request failed' } }];
    };
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Reopen…' }));
    await userEvent.type(screen.getByLabelText('Restatement reason (required)'), 'a long reason');
    await userEvent.click(btn('Request reopen'));
    await screen.findByText('offline');
    return s;
  }

  it('a failed request with a failed re-read leaves the cockpit alone and keeps the typed text', async () => {
    // WHY: re-reading the cockpit offline drops its data and unmounts this card, the typed reason with it.
    await failRequestAndReread();
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Restatement reason (required)')).toHaveValue('a long reason');
    expect(screen.getByText('request failed')).toHaveAttribute('role', 'alert');
    expect(btn('Try again')).toBeInTheDocument();
  });

  it('the open form cannot be sent while the requests cannot be read', async () => {
    const s = await failRequestAndReread();
    expect(btn('Request reopen')).toBeDisabled();
    const sent = s.posts().length;
    await userEvent.click(btn('Request reopen'));
    expect(s.posts()).toHaveLength(sent);
    expect(screen.getByLabelText('Restatement reason (required)')).toHaveValue('a long reason');
  });

  it('an approval that went through stays reported when the re-read fails', async () => {
    const s = server([row()], OTHER);
    s.post = () => { s.read = async () => { throw new Error('offline'); }; return [200, {}]; };
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve & reopen' }));
    await userEvent.click(btn('Sign and approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.getByText('Period reopened.')).toHaveAttribute('role', 'status');
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: /Sign with/ })).toBeNull();
    noActions();
  });

  it('Try again re-reads the requests and then the cockpit', async () => {
    // WHY: with a stale cockpit, an already reopened period would still offer "Reopen…".
    const s = server([row()], OTHER);
    renderSection();
    await screen.findByRole('button', { name: 'Approve & reopen' });
    const good = s.read;
    s.read = async () => { throw new Error('offline'); };
    await refocus();
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(onChanged).not.toHaveBeenCalled();
    s.read = good;
    const before = s.reads();
    await userEvent.click(btn('Try again'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(s.reads()).toBe(before + 1);
  });

  it('re-reads requests and cockpit on window focus, but not over a form or a confirm box', async () => {
    const s = server();
    renderSection();
    await screen.findByRole('button', { name: 'Reopen…' });
    await refocus();
    expect(s.reads()).toBe(2);
    expect(onChanged).toHaveBeenCalledTimes(1);

    await userEvent.click(btn('Reopen…'));
    await userEvent.type(screen.getByLabelText('Restatement reason (required)'), 'half typed');
    await refocus();
    expect(s.reads()).toBe(2);
    expect(screen.getByLabelText('Restatement reason (required)')).toHaveValue('half typed');
    await userEvent.click(btn('Cancel'));

    s.state = { requests: [row()], viewer: OTHER };
    await refocus();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve & reopen' }));
    const before = s.reads();
    await refocus();
    expect(s.reads()).toBe(before);
    setActionSigner(() => new Promise(() => {}));
    await userEvent.click(btn('Sign and approve'));
    await refocus();
    expect(s.reads()).toBe(before);
  });
});

describe('period ribbon', () => {
  it('carries a Reopen requested button that goes to the card', async () => {
    // WHY: the card sits below every light card; the other member must not miss it.
    server([row()], OTHER);
    render(<StubSigningCredentialProvider><CloseCockpit entityId="e1" /></StubSigningCredentialProvider>);
    const chip = await screen.findByRole('button', { name: 'Reopen requested' });
    expect(chip.closest('.period-ribbon')).not.toBeNull();
    await userEvent.click(chip);
    expect(heading()).toHaveFocus();
    expect(screen.queryByText(/Separation of duties is not enforced/)).toBeNull();
  });

  it('has no such button without an open request', async () => {
    server([approved()]);
    render(<StubSigningCredentialProvider><CloseCockpit entityId="e1" /></StubSigningCredentialProvider>);
    await screen.findByRole('button', { name: 'Reopen…' });
    noBtn('Reopen requested');
  });
});
