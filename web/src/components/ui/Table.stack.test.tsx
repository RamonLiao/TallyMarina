// WHY: Table gained opt-in behaviour for the Settings tables (clip, stack, action). Every other table
// (the two report tables) must keep exactly the DOM it had, or their evidence views change silently.
// jsdom computes no CSS: where a cell lands and whether the table scrolls is proved in the browser (e2e).
import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Table, type Column } from './Table';
import { TrialBalanceTable } from '../../workspaces/reports/TrialBalanceTable';
import { RollForwardTable } from '../../workspaces/reports/RollForwardTable';

/** CSS-module class names come out hashed (`_td_8ea813`); strip the hash so markup can be compared literally. */
const norm = (html: string) => html.replace(/_([\w-]+?)_[0-9a-f]{6}\b/g, '$1');

type Row = { id: string; v: string };
const rows: Row[] = [{ id: 'r1', v: 'one' }];

it('a table that passes no new prop renders exactly the markup it rendered before', () => {
  const columns: Column<Row>[] = [
    { key: 'id', header: 'ID', render: (r) => r.id, type: 'mono' },
    { key: 'v', header: 'Value', render: (r) => r.v },
  ];
  const { container } = render(<Table columns={columns} rows={rows} getKey={(r) => r.id} label="Plain" />);
  expect(norm(container.innerHTML)).toBe(
    '<div class="tableWrap"><table class="table" aria-label="Plain"><thead><tr>'
    + '<th class="th" scope="col">ID</th><th class="th" scope="col">Value</th></tr></thead>'
    + '<tbody><tr class="tr"><td class="td td--mono">r1</td><td class="td">one</td></tr></tbody></table></div>',
  );
});

const tb = {
  account: 'Cash', accountClass: 'ASSET', openingMinor: '0', debitMinor: '100', creditMinor: '0', closingMinor: '100',
} as never;

function expectPlain(container: HTMLElement) {
  expect(container.querySelectorAll('[role]')).toHaveLength(0);
  expect(container.querySelectorAll('[data-label]')).toHaveLength(0);
  expect(container.querySelectorAll('.sr-only')).toHaveLength(0);
  const classes = new Set(norm(container.innerHTML).match(/class="[^"]*"/g)?.flatMap((c) => c.slice(7, -1).split(' ')));
  // only the classes the table had before (the Amount spans use inline style, not classes)
  expect([...classes].sort()).toEqual(['table', 'tableWrap', 'td', 'td--mono', 'th', 'tr'].sort());
}

it('the trial balance table has no role, no data-label and no new class', () => {
  const { container } = render(<TrialBalanceTable rows={[tb]} />);
  expectPlain(container);
});

it('the roll-forward table has no role, no data-label and no new class', () => {
  const data = {
    notApplicable: false,
    rows: [{ coinType: '0x2::sui::SUI', openingFvMinor: '0', additionsMinor: '0', disposalsMinor: '0', gainsMinor: '0', lossesMinor: '0', closingFvMinor: '0', identityOk: true }],
    tbTie: null,
  } as never;
  const { container } = render(<RollForwardTable data={data} />);
  expect(container.querySelector('table')).not.toBeNull();
  // the report wraps the table in its own div; look at the table's wrapper only
  const holder = document.createElement('div');
  holder.append(container.querySelector('table')!.parentElement!.cloneNode(true));
  // The coin cell holds CoinText, which brings its own roles and classes: take out that cell's content only.
  const coinCell = holder.querySelector('td')!;
  expect(within(coinCell).getByRole('button', { name: 'Copy coin type' })).toBeTruthy(); // the holder is detached
  coinCell.replaceChildren();
  expectPlain(holder);
});

it('a stacked table carries explicit table roles, data-labels and a hidden "Actions" header for the action column', () => {
  render(
    <Table<Row>
      label="Stacked"
      stack="sm"
      rows={rows}
      getKey={(r) => r.id}
      columns={[
        { key: 'id', header: 'ID', label: 'Identifier', render: (r) => r.id },
        { key: 'act', header: '', action: true, render: () => <button type="button">Go</button> },
      ]}
    />,
  );
  const table = screen.getByRole('table', { name: 'Stacked' });
  expect(table.getAttribute('role')).toBe('table');
  expect(table.querySelectorAll('thead,tbody')).toHaveLength(2);
  for (const g of table.querySelectorAll('thead,tbody')) expect(g.getAttribute('role')).toBe('rowgroup');
  expect(within(table).getAllByRole('row')).toHaveLength(2);
  expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['ID', 'Actions']);
  expect(within(table).getByText('Actions')).toHaveClass('sr-only');
  const cells = within(table).getAllByRole('cell');
  expect(cells).toHaveLength(2);
  expect(cells[0]).toHaveAttribute('data-label', 'Identifier');
  expect(cells[1]).not.toHaveAttribute('data-label');
});

it('a table without stack never gets roles even when its columns use clip, nowrap or action', () => {
  const { container } = render(
    <Table<Row>
      rows={rows}
      getKey={(r) => r.id}
      columns={[
        { key: 'id', header: 'ID', label: 'ID', clip: true, render: (r) => r.id },
        { key: 'act', header: '', action: true, render: () => null },
      ]}
    />,
  );
  expect(container.querySelectorAll('[role]')).toHaveLength(0);
  expect(container.querySelectorAll('[data-label]')).toHaveLength(0);
});
