import { createContext, forwardRef, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentPropsWithoutRef, KeyboardEvent, ReactNode } from "react";

import { Checkbox } from "./checkbox";
import { cn, formatNumber } from "./utils";

export type SortDirection = "ascending" | "descending";

export interface Column<Row> {
  id: keyof Row & string;
  header: ReactNode;
  align?: "start" | "center" | "end";
  sortable?: boolean;
  /** Renders the cell. The default prints the value. */
  cell?: (row: Row, index: number) => ReactNode;
}

interface TableProps<Row extends { id: string }> extends ComponentPropsWithoutRef<"table"> {
  rows: readonly Row[];
  columns: readonly Column<Row>[];
  pageSize?: number;
  onSelectionChange?: (ids: ReadonlySet<string>) => void;
}

interface Sort<Row> {
  column: keyof Row & string;
  direction: SortDirection;
}

const TableContext = createContext<{ dense: boolean; pageSize: number } | null>(null);

function useTable() {
  const context = useContext(TableContext);
  if (context === null) throw new Error("useTable() needs a <Table> around it");
  return context;
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a ?? "").localeCompare(String(b ?? ""), undefined, { numeric: true });
}

const SortIcon = memo(function SortIcon({ direction }: { direction?: SortDirection }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className={cn("icon", !direction && "icon--idle")}>
      <path d="M8 3l4 5H4z" opacity={direction === "descending" ? 0.3 : 1} />
      <path d="M8 13L4 8h8z" opacity={direction === "ascending" ? 0.3 : 1} />
    </svg>
  );
});

const Cell = forwardRef<HTMLTableCellElement, ComponentPropsWithoutRef<"td"> & { align?: string }>(
  ({ align = "start", className, children, ...props }, ref) => {
    const { dense } = useTable();
    return (
      <td ref={ref} data-align={align} className={cn("cell", dense && "cell--dense", className)} {...props}>
        {typeof children === "number" ? formatNumber(children) : children}
      </td>
    );
  },
);
Cell.displayName = "Cell";

function Pagination({ page, pages, onChange }: { page: number; pages: number; onChange(page: number): void }) {
  if (pages <= 1) return null;
  return (
    <nav aria-label="Pages" className="pagination">
      <button type="button" disabled={page === 0} onClick={() => onChange(page - 1)}>
        Previous
      </button>
      <ol>
        {Array.from({ length: pages }, (_, index) => (
          <li key={index}>
            <button
              type="button"
              aria-current={index === page ? "page" : undefined}
              onClick={() => onChange(index)}
            >
              {index + 1}
            </button>
          </li>
        ))}
      </ol>
      <button type="button" disabled={page === pages - 1} onClick={() => onChange(page + 1)}>
        Next
      </button>
    </nav>
  );
}

export function Table<Row extends { id: string }>({
  rows,
  columns,
  pageSize = 25,
  onSelectionChange,
  className,
  ...props
}: TableProps<Row>) {
  const [sort, setSort] = useState<Sort<Row> | null>(null);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const body = useRef<HTMLTableSectionElement>(null);

  const sorted = useMemo(() => {
    if (!sort) return rows;
    const sign = sort.direction === "ascending" ? 1 : -1;
    return [...rows].sort((a, b) => sign * compare(a[sort.column], b[sort.column]));
  }, [rows, sort]);
  const visible = sorted.slice(page * pageSize, (page + 1) * pageSize);
  const pages = Math.ceil(sorted.length / pageSize);

  useEffect(() => {
    onSelectionChange?.(selected);
  }, [onSelectionChange, selected]);

  const toggle = useCallback((id: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLTableSectionElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step === undefined || !(event.target instanceof HTMLElement)) return;
    event.preventDefault();
    const all = [...(body.current?.querySelectorAll<HTMLElement>("tr[tabindex]") ?? [])];
    all[(all.indexOf(event.target) + step + all.length) % all.length]?.focus();
  };

  return (
    <TableContext.Provider value={{ dense: pageSize > 50, pageSize }}>
      <table className={cn("table", className)} {...props}>
        <thead>
          <tr>
            <th scope="col">
              <span className="visually-hidden">Selected</span>
            </th>
            {columns.map(({ id, header, sortable = true, align }) => {
              const direction = sort?.column === id ? sort.direction : undefined;
              return (
                <th key={id} scope="col" data-align={align} aria-sort={direction ?? "none"}>
                  {sortable ? (
                    <button
                      type="button"
                      onClick={() =>
                        setSort({
                          column: id,
                          direction: direction === "ascending" ? "descending" : "ascending",
                        })
                      }
                    >
                      {header} <SortIcon direction={direction} />
                    </button>
                  ) : (
                    header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody ref={body} onKeyDown={onKeyDown}>
          {visible.map((row, index) => (
            <tr key={row.id} tabIndex={0} aria-selected={selected.has(row.id)}>
              <Cell>
                <Checkbox checked={selected.has(row.id)} onChange={() => toggle(row.id)} label={`Select ${row.id}`} />
              </Cell>
              {columns.map((column) => (
                <Cell key={column.id} align={column.align}>
                  {column.cell ? column.cell(row, index) : (row[column.id] as ReactNode)}
                </Cell>
              ))}
            </tr>
          ))}
          {visible.length === 0 && (
            <tr>
              <Cell colSpan={columns.length + 1}>Nothing to show &mdash; yet.</Cell>
            </tr>
          )}
        </tbody>
      </table>
      <Pagination page={page} pages={pages} onChange={setPage} />
    </TableContext.Provider>
  );
}
