/**
 * Pending approvals in the navigation. WHY these behaviours matter: a two-person approval only works if the second
 * person finds out. The indicator must count exactly what this viewer can act on (approve, or the removal veto that
 * only they can cast), say which action each item needs, go to the screen where it can be done, and be absent from
 * the page (not merely hidden) when nothing waits, so it never trains people to ignore it.
 */
import { useEffect } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import * as endpoints from '../../api/endpoints';
import type { ChainViewDTO } from '../../api/types';
import { EntityProvider, useEntityCtx } from '../../app/EntityContext';
import { WorkspaceProvider, useWorkspace } from '../../app/WorkspaceContext';
import { GOOGLE_CRED, StubSigningCredentialProvider } from '../../signing/testUtils';
import {
  GOOGLE_ADDRESS, OTHER_ADDRESS, OTHER_EMAIL, chainView, inDays, meSigner, notEnabledView, otherSigner, proposal, twoSignerView, type Spy,
} from '../../test/chainFixtures';

vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => ({}), useWallets: () => [], useCurrentAccount: () => null }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));

import { PendingApprovals } from './PendingApprovals';
import { periodsBody } from '../../test/periodFixtures';

const anchorAction = (periodId = '2026-06') => ({ kind: 'anchor' as const, manifestHash: '0xMH', merkleRoot: '0xMR', periodId, baseSeq: 0, supersedesSeq: 0, snapshotId: 's1' });
const approve = (id: string, action: Parameters<typeof proposal>[0]['action'], over: Partial<Parameters<typeof proposal>[0]> = {}) =>
  proposal({ id, action, iCanApprove: true, ...over });

let view: ChainViewDTO;
let getView: Spy;

function Seed({ withEntity }: { withEntity: boolean }) {
  const { setEntity } = useEntityCtx();
  useEffect(() => { if (withEntity) setEntity({ id: 'e1', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }); }, [withEntity, setEntity]);
  return null;
}
function Probe() {
  const { activeWorkspace } = useWorkspace();
  const { step } = useEntityCtx();
  return <output aria-label="where">{activeWorkspace}|{step}</output>;
}
function renderIndicator({ withEntity = true, selected }: { withEntity?: boolean; selected?: string } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <EntityProvider><WorkspaceProvider>
        <StubSigningCredentialProvider available={[GOOGLE_CRED]} selected={selected}>
          <Seed withEntity={withEntity} />
          <button type="button">outside</button>
          <PendingApprovals />
          <Probe />
        </StubSigningCredentialProvider>
      </WorkspaceProvider></EntityProvider>
    </QueryClientProvider>,
  );
}
const where = () => screen.getByLabelText('where').textContent;
const toggle = () => screen.findByRole('button', { name: /proposals? waiting for you$/ });

beforeEach(() => {
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
  view = twoSignerView();
  getView = vi.spyOn(endpoints, 'getChainView').mockImplementation(async () => view);
});
afterEach(() => { vi.restoreAllMocks(); document.getElementById('proposal-5')?.remove(); });

describe('when it shows', () => {
  it('shows the count of proposals this viewer can approve, with an accessible name that says what it is', async () => {
    view = twoSignerView({ proposals: [approve('1', anchorAction()), approve('2', { kind: 'setThresholds', admin: 3, anchor: 2 }), proposal({ id: '3', action: { kind: 'setThresholds', admin: 2, anchor: 1 } })] });
    renderIndicator();
    const button = await toggle();
    expect(button).toHaveAccessibleName('2 proposals waiting for you');
    expect(button).toHaveTextContent('Waiting for you');
    expect(button).toHaveTextContent('2');
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('says "proposal" for one', async () => {
    view = twoSignerView({ proposals: [approve('1', anchorAction())] });
    renderIndicator();
    expect(await toggle()).toHaveAccessibleName('1 proposal waiting for you');
  });

  it('nothing waiting (count 0): the control is not in the page at all', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '1', action: anchorAction() })] });
    const { container } = renderIndicator();
    await waitFor(() => expect(getView).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: /waiting for you/ })).toBeNull();
    expect(container.querySelector('.approvals-toggle, .approvals-pop')).toBeNull();
    expect(container.textContent).not.toMatch(/Waiting for you/);
  });

  it('a veto-only proposal (the member being removed) counts, and says "Veto window"; it is not a count of 0', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '5', action: { kind: 'removeSigner', address: GOOGLE_ADDRESS }, iCanApprove: false, iCanVeto: true, delayEndsAt: inDays(2) })] });
    renderIndicator();
    const button = await toggle();
    expect(button).toHaveAccessibleName('1 proposal waiting for you');
    await userEvent.click(button);
    expect(screen.getByText(/^Veto window: removal of your address 0x1111…1111$/)).toBeInTheDocument();
    expect(screen.getByText(/Takes effect in 2 days unless you veto it/)).toBeInTheDocument();
  });

  it('a proposal the viewer could both approve and veto is listed once, as the veto', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '5', action: { kind: 'removeSigner', address: GOOGLE_ADDRESS }, iCanApprove: true, iCanVeto: true, delayEndsAt: inDays(2) })] });
    renderIndicator();
    await userEvent.click(await toggle());
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText(/^Veto window:/)).toBeInTheDocument();
    expect(screen.queryByText(/^Approve:/)).toBeNull();
  });

  it('a veto waiting period that is over says it can be applied at any time', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '5', action: { kind: 'removeSigner', address: GOOGLE_ADDRESS }, iCanApprove: false, iCanVeto: true, delayEndsAt: new Date(Date.now() - 60_000).toISOString() })] });
    renderIndicator();
    await userEvent.click(await toggle());
    expect(screen.getByText('Waiting period over — can be applied at any time')).toBeInTheDocument();
  });

  it('caps the pill at 9+ but keeps the exact number in the accessible name', async () => {
    view = twoSignerView({ proposals: Array.from({ length: 11 }, (_, i) => approve(String(i + 1), { kind: 'setThresholds', admin: 3, anchor: 2 })) });
    renderIndicator();
    const button = await toggle();
    expect(button).toHaveAccessibleName('11 proposals waiting for you');
    expect(button).toHaveTextContent('9+');
  });

  it.each([
    ['the company is not enabled', () => notEnabledView()],
    ['the company is not enabled (even if a proposal is somehow listed)', () => chainView({ enabled: false, proposals: [approve('1', anchorAction())] })],
    ['the viewer has nothing to act on', () => chainView()],
  ])('renders nothing when %s', async (_n, make) => {
    view = make();
    const { container } = renderIndicator();
    await waitFor(() => expect(getView).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector('.topbar-approvals, .approvals-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: /waiting for you/ })).toBeNull();
  });

  it('renders nothing while loading, and when the chain view cannot be read (no alert in the top bar)', async () => {
    getView.mockImplementation(() => new Promise(() => {}));
    const first = renderIndicator();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: /waiting for you/ })).toBeNull();
    first.unmount();
    getView.mockRejectedValue(new ApiClientError('CHAIN_UNREACHABLE', 'down', 502));
    renderIndicator();
    await waitFor(() => expect(getView).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: /waiting for you/ })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('with no company selected it does not even read a chain', async () => {
    view = twoSignerView({ proposals: [approve('1', anchorAction())] });
    renderIndicator({ withEntity: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(getView).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /waiting for you/ })).toBeNull();
  });
});

describe('the list', () => {
  beforeEach(() => {
    view = twoSignerView({
      proposals: [
        approve('1', anchorAction(), { votesHave: 1, votesNeeded: 2, expiresAt: inDays(3) }),
        approve('2', { kind: 'addSigner', address: OTHER_ADDRESS, memberAccountId: 'a-new', memberEmail: 'new@x.co' }),
        approve('3', { kind: 'removeSigner', address: OTHER_ADDRESS }),
        approve('4', { kind: 'setThresholds', admin: 3, anchor: 2 }),
      ],
    });
  });

  it('opens a disclosure (not a menu) and each item says which action it needs, first', async () => {
    renderIndicator();
    const button = await toggle();
    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveAttribute('aria-controls', 'approvals-list');
    const pop = document.getElementById('approvals-list')!;
    expect(screen.queryByRole('menu')).toBeNull();
    expect(within(pop).getByRole('heading', { name: 'Waiting for you' })).toBeInTheDocument();
    expect(within(pop).getByText(`Approve: anchor 2026-06, prepared by ${OTHER_EMAIL}`)).toBeInTheDocument();
    expect(within(pop).getByText('Approve: add new@x.co as a signer')).toBeInTheDocument();
    expect(within(pop).getByText(`Approve: remove 0x2222…2222 (${OTHER_EMAIL}) from the signers`)).toBeInTheDocument();
    expect(within(pop).getByText('Approve: change approvals needed — list changes 3, anchoring 2')).toBeInTheDocument();
    expect(within(pop).getAllByText('1 of 2 · expires in 3 days')).toHaveLength(4);
  });

  it('an anchor proposal goes to the anchor step of the Close workspace and closes the list', async () => {
    renderIndicator();
    await userEvent.click(await toggle());
    await userEvent.click(screen.getByRole('button', { name: /^Approve: anchor 2026-06/ }));
    expect(where()).toBe('close|anchor');
    expect(screen.queryByRole('button', { name: /^Approve: anchor/ })).toBeNull();
    expect(await toggle()).toHaveAttribute('aria-expanded', 'false');
  });

  it('any other proposal goes to the signers panel in Settings and focuses that proposal once it is there', async () => {
    renderIndicator();
    await userEvent.click(await toggle());
    await userEvent.click(screen.getByRole('button', { name: /^Approve: change approvals needed/ }));
    expect(where()).toBe('settings|ingest');
    const row = document.createElement('li');
    row.id = 'proposal-4'; row.tabIndex = -1;
    row.scrollIntoView = vi.fn();
    document.body.append(row);
    await waitFor(() => expect(row).toHaveFocus());
    expect(row.scrollIntoView).toHaveBeenCalled();
    row.remove();
  });

  it('an anchor proposal of a month the company does not have goes to Settings', async () => {
    view = twoSignerView({ proposals: [approve('1', anchorAction('2026-01'))] });
    renderIndicator();
    await userEvent.click(await toggle());
    await userEvent.click(screen.getByRole('button', { name: /^Approve: anchor 2026-01/ }));
    expect(where()).toBe('settings|ingest');
  });

  // WHY: anchoring is for locked months and the month on screen is normally the active one; opening the anchor step
  // only for the chosen month would nearly always miss.
  it('an anchor proposal of another month the company has switches to that month and opens its anchor step', async () => {
    view = twoSignerView({ proposals: [approve('1', anchorAction('2026-05'))] });
    renderIndicator();
    await userEvent.click(await toggle());
    await userEvent.click(screen.getByRole('button', { name: /^Approve: anchor 2026-05/ }));
    expect(where()).toBe('close|anchor');
    expect(sessionStorage.getItem('tally.period.e1')).toBe('2026-05');
  });

  it('Escape closes it and puts focus back on the toggle', async () => {
    renderIndicator();
    const button = await toggle();
    await userEvent.click(button);
    await userEvent.keyboard('{Escape}');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).toHaveFocus();
  });

  it('a click outside closes it', async () => {
    renderIndicator();
    const button = await toggle();
    await userEvent.click(button);
    await userEvent.click(screen.getByRole('button', { name: 'outside' }));
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('tabbing out of the list closes it, tabbing within it does not', async () => {
    renderIndicator();
    const button = await toggle();
    await userEvent.click(button);
    await userEvent.tab();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    screen.getByRole('button', { name: 'outside' }).focus();
    await waitFor(() => expect(button).toHaveAttribute('aria-expanded', 'false'));
  });

  it('when the signing credential is not on the list, each item says to switch credential', async () => {
    view = twoSignerView({ signers: [otherSigner()], proposals: [approve('1', anchorAction())] });
    renderIndicator();
    await userEvent.click(await toggle());
    expect(screen.getByText('Switch your signing credential to act on this.')).toBeInTheDocument();
  });

  it('with the credential on the list there is no such line', async () => {
    view = twoSignerView({ signers: [meSigner(), otherSigner()], proposals: [approve('1', anchorAction())] });
    renderIndicator();
    await userEvent.click(await toggle());
    expect(screen.queryByText('Switch your signing credential to act on this.')).toBeNull();
  });
});

