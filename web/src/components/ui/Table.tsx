/**
 * Table — data surface primitive. Mascot-free (§8.4 hard rule).
 * Numeric/hash cells should use className="mono" for tabular-nums + IBM Plex Mono.
 */
import React from 'react';
import styles from './Table.module.css';

export interface Column<T> {
  key: string;
  header: React.ReactNode;
  render: (row: T, idx: number) => React.ReactNode;
  /** hint for column type — 'mono' auto-applies tabular-nums styling */
  type?: 'text' | 'mono' | 'badge';
  /**
   * One line, ends with an ellipsis; clip columns share the width the fixed columns leave.
   * 'wide' takes the largest share (the column holding an address). Put the full value in a `title` inside the cell.
   */
  clip?: boolean | 'wide';
  /** Never wraps and takes its natural width. */
  nowrap?: boolean;
  /** The column's name as a plain string, shown before the value in the stacked layout. */
  label?: string;
  /** The action column: natural width, right-aligned, never wraps; its header holds the hidden text "Actions". */
  action?: true;
}

/** A column of a table that sets `stack`: it names itself, unless it is the action column. */
export type StackColumn<T> = Column<T> & ({ label: string } | { action: true });

interface TableBaseProps<T> {
  rows: T[];
  /** unique key extractor */
  getKey: (row: T, idx: number) => string | number;
  className?: string;
  /** aria-label for the table */
  label?: string;
}

export type TableProps<T> = TableBaseProps<T> & (
  | { columns: Column<T>[]; stack?: undefined }
  /** Turns the rows into stacked blocks when the table's OWN wrapper is narrower than 520px ('sm') or 720px ('lg'). */
  | { columns: StackColumn<T>[]; stack: 'sm' | 'lg' }
);

export function Table<T>({ columns, rows, getKey, className = '', label, stack }: TableProps<T>) {
  const cols: Column<T>[] = columns;
  const aria = (role: string) => (stack ? { role } : {});
  // Clip columns divide the leftover width by weight (a 'wide' column counts 4). Percentages that add up to 100 are
  // what the browser scales down to fit around the fixed columns; percentages that add up to less hand the surplus to them.
  const weight = (col: Column<T>) => (col.clip === 'wide' ? 4 : col.clip ? 1 : 0);
  const totalWeight = cols.reduce((sum, col) => sum + weight(col), 0);
  const table = (
    <div className={stack ? styles.tableWrap : [styles.tableWrap, className].filter(Boolean).join(' ')}>
      <table className={styles.table} aria-label={label} {...aria('table')}>
        <thead {...aria('rowgroup')}>
          <tr {...aria('row')}>
            {cols.map((col) => (
              <th key={col.key} className={[styles.th, col.action ? styles['th--action'] : ''].filter(Boolean).join(' ')} scope="col" {...aria('columnheader')}>
                {col.action ? <span className="sr-only">Actions</span> : col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody {...aria('rowgroup')}>
          {rows.map((row, idx) => (
            <tr key={getKey(row, idx)} className={styles.tr} {...aria('row')}>
              {cols.map((col) => (
                <td
                  key={col.key}
                  className={[
                    styles.td,
                    col.type === 'mono' ? styles['td--mono'] : '',
                    col.clip ? styles['td--clip'] : '',
                    col.nowrap || col.action ? styles['td--nowrap'] : '',
                    col.action ? styles['td--action'] : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={col.clip ? ({ '--clip-share': `${(weight(col) / totalWeight) * 100}%` } as React.CSSProperties) : undefined}
                  {...aria('cell')}
                  {...(stack && col.label && !col.action ? { 'data-label': col.label } : {})}
                >
                  {col.render(row, idx)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  if (!stack) return table;
  // The wrapper that carries the table's border cannot restyle itself from its own container query, so the
  // query container is one level up.
  return (
    <div className={[styles.stackBox, styles[`stackBox--${stack}`], className].filter(Boolean).join(' ')}>
      {table}
    </div>
  );
}
