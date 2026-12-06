// WHY: the second click is the only guard in front of a destructive action. Keyboard users must land on the
// safe choice (Cancel) when it arms, be able to back out with Escape, and not lose their place afterwards.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ConfirmAction } from './ConfirmAction';

it('arming moves focus to Cancel, not to the destructive button', async () => {
  render(<ConfirmAction label="Remove" ariaLabel="Remove Treasury" onConfirm={() => {}} />);
  await userEvent.click(screen.getByRole('button', { name: 'Remove Treasury' }));
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Confirm Remove Treasury' })).not.toHaveFocus();
});

it('Escape disarms, focus returns to the trigger and nothing is confirmed', async () => {
  const onConfirm = vi.fn();
  render(<ConfirmAction label="Remove" ariaLabel="Remove Treasury" onConfirm={onConfirm} />);
  await userEvent.click(screen.getByRole('button', { name: 'Remove Treasury' }));
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Remove Treasury' })).toHaveFocus();
  expect(onConfirm).not.toHaveBeenCalled();
});

it('Cancel disarms and returns focus to the trigger', async () => {
  render(<ConfirmAction label="Remove" onConfirm={() => {}} />);
  await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('button', { name: 'Remove' })).toHaveFocus();
});

it('Confirm calls onConfirm once and focus goes back to the trigger when the row is still there', async () => {
  const onConfirm = vi.fn();
  render(<ConfirmAction label="Remove" ariaLabel="Remove Treasury" onConfirm={onConfirm} />);
  await userEvent.click(screen.getByRole('button', { name: 'Remove Treasury' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Remove Treasury' }));
  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Remove Treasury' })).toHaveFocus();
});

it('Escape while not armed does nothing and the width-reserving pair is hidden from the accessibility tree', async () => {
  render(<ConfirmAction label="Remove" onConfirm={() => {}} />);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  await userEvent.keyboard('{Escape}');
  expect(screen.getAllByRole('button')).toHaveLength(1);
});
