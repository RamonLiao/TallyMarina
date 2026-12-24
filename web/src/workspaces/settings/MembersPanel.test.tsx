import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import * as endpoints from '../../api/endpoints';
import { renderSettings } from './testUtils';
import { MembersPanel } from './MembersPanel';

const members = {
  members: [
    { accountId: 'a-me', email: 'me@x.co', joinedAt: '2026-12-01T00:00:00.000Z' },
    { accountId: 'a-bob', email: 'bob@x.co', joinedAt: '2026-12-02T00:00:00.000Z' },
  ],
  invitations: [{ id: 'inv1', email: 'carol@x.co', invitedBy: 'zed@x.co', createdAt: '2026-12-03T00:00:00.000Z' }],
};

afterEach(() => { vi.restoreAllMocks(); });

function setup() {
  const list = vi.spyOn(endpoints, 'listMembers').mockResolvedValue(members);
  const view = renderSettings(<MembersPanel entityId="e1" selfAccountId="a-me" />);
  return { list, ...view };
}

it('lists members and open invitations', async () => {
  setup();
  expect(await screen.findByText('bob@x.co')).toBeInTheDocument();
  expect(screen.getByText('me@x.co')).toBeInTheDocument();
  expect(screen.getByText('carol@x.co')).toBeInTheDocument();
});

it('always shows that no email is sent', async () => {
  setup();
  await screen.findByText('bob@x.co');
  expect(screen.getByText('No email is sent. Ask your colleague to sign in with the Google account for this address.')).toBeInTheDocument();
});

it('invites the typed email and tells the user the invitation is recorded', async () => {
  const { list } = setup();
  const invite = vi.spyOn(endpoints, 'inviteMember').mockResolvedValue({ status: 'invited' });
  await screen.findByText('bob@x.co');
  await userEvent.type(screen.getByLabelText('Email'), 'dave@x.co');
  await userEvent.click(screen.getByRole('button', { name: 'Invite' }));
  expect(await screen.findByText('Invitation recorded. They will join the next time they sign in.')).toBeInTheDocument();
  expect(invite).toHaveBeenCalledWith('e1', 'dave@x.co');
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1)); // list refreshed
});

it('shows the mapped message for ALREADY_INVITED and never the success notice', async () => {
  setup();
  vi.spyOn(endpoints, 'inviteMember').mockRejectedValue(new ApiClientError('ALREADY_INVITED', 'raw server text', 409));
  await screen.findByText('bob@x.co');
  await userEvent.type(screen.getByLabelText('Email'), 'carol@x.co');
  await userEvent.click(screen.getByRole('button', { name: 'Invite' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That person is already a member or already invited.');
  expect(screen.queryByText(/Invitation recorded/)).not.toBeInTheDocument();
});

it('shows the mapped message for LAST_MEMBER when removing someone', async () => {
  setup();
  vi.spyOn(endpoints, 'removeMember').mockRejectedValue(new ApiClientError('LAST_MEMBER', 'raw', 409));
  await userEvent.click(await screen.findByRole('button', { name: 'Remove bob@x.co' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Remove bob@x.co' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('A company must keep at least one member.');
});

it('removing a member needs a second click; Cancel backs out without calling the API', async () => {
  setup();
  const remove = vi.spyOn(endpoints, 'removeMember').mockResolvedValue(undefined);
  await userEvent.click(await screen.findByRole('button', { name: 'Remove bob@x.co' }));
  expect(remove).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(remove).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Remove bob@x.co' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Remove bob@x.co' }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith('e1', 'a-bob'));
});

it('revoking an invitation needs a second click', async () => {
  setup();
  const revoke = vi.spyOn(endpoints, 'revokeInvitation').mockResolvedValue(undefined);
  await userEvent.click(await screen.findByRole('button', { name: 'Revoke carol@x.co' }));
  expect(revoke).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Revoke carol@x.co' }));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith('e1', 'inv1'));
});

it('leaving: own row says "Leave company", needs confirm, then the company is deselected and the list refreshed', async () => {
  const { invalidate } = setup();
  const remove = vi.spyOn(endpoints, 'removeMember').mockResolvedValue(undefined);
  await waitFor(() => expect(screen.getByLabelText('selected')).toHaveTextContent('e1'));
  const meRow = (await screen.findByText('me@x.co')).closest('tr')!;
  expect(within(meRow).queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument();
  await userEvent.click(within(meRow).getByRole('button', { name: 'Leave company' }));
  expect(remove).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Leave company' }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith('e1', 'a-me'));
  await waitFor(() => expect(screen.getByLabelText('selected')).toHaveTextContent('none'));
  expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ['entities'] }));
});

it('when the company turns out to be gone (404 ENTITY_NOT_FOUND) the company list is refreshed (the gate then deselects) and no raw error is shown', async () => {
  vi.spyOn(endpoints, 'listMembers').mockRejectedValue(new ApiClientError('ENTITY_NOT_FOUND', 'no entity e1', 404));
  const { invalidate } = renderSettings(<MembersPanel entityId="e1" selfAccountId="a-me" />);
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ['entities'] })));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('a 404 MEMBER_NOT_FOUND on removing someone else does not deselect the company', async () => {
  setup();
  vi.spyOn(endpoints, 'removeMember').mockRejectedValue(new ApiClientError('MEMBER_NOT_FOUND', 'no member', 404));
  await userEvent.click(await screen.findByRole('button', { name: 'Remove bob@x.co' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Remove bob@x.co' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('no member');
  expect(screen.getByLabelText('selected')).toHaveTextContent('e1');
});

it.each([
  ['listed', 'this member is a signer of the company chain; remove all their addresses on chain first'],
  ['pending', 'a pending proposal would make this member a signer of the company chain; withdraw or let it expire first'],
])('removing or leaving is refused while on the signer list (%s): the server sentence is shown as it is and the company stays selected', async (_n, message) => {
  setup();
  const remove = vi.spyOn(endpoints, 'removeMember').mockRejectedValue(new ApiClientError('MEMBER_IS_SIGNER', message, 409));
  await userEvent.click(await screen.findByRole('button', { name: 'Remove bob@x.co' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Remove bob@x.co' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  await userEvent.click(screen.getByRole('button', { name: 'Leave company' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Leave company' }));
  await waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(screen.getByLabelText('selected')).toHaveTextContent('e1');
});

it('renders an email containing markup as text, never as elements', async () => {
  vi.spyOn(endpoints, 'listMembers').mockResolvedValue({
    members: [{ accountId: 'a1', email: '<img src=x onerror=alert(1)>@x.co', joinedAt: '2026-12-01T00:00:00.000Z' }],
    invitations: [],
  });
  const { container } = renderSettings(<MembersPanel entityId="e1" selfAccountId="other" />);
  expect(await screen.findByText('<img src=x onerror=alert(1)>@x.co')).toBeInTheDocument();
  expect(container.querySelector('img')).toBeNull();
});
