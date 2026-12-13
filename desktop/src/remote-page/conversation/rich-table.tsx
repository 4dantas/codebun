import { Input } from "@heroui/react";
import { useMemo, useState } from "react";
import { Button } from "../design/Button";
import { i18n, useT } from "../i18n";
import { readInlineText, renderInlineMarkup } from "./inline-markup";
import type { TableBlock } from "./text-blocks";
import styles from "./rich-table.module.css";

type TableRow = { index: number; cells: string[]; displayed: string[] };
type Sort = { column: number; direction: "ascending" | "descending" };

const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const MAX_CHART_ROWS = 20;

function readNumber(text: string) {
  const hasDecimalComma = i18n.locale !== "en";
  if (i18n.locale === "fr" && /^[+-]?\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:,\d+)?$/.test(text))
    text = text.replaceAll(/\s/g, "");
  const grouped = hasDecimalComma && i18n.locale !== "fr"
    ? /^[+-]?[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/
    : /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
  const digits = i18n.locale !== "fr" && grouped.test(text) ? text.replaceAll(hasDecimalComma ? "." : ",", "") : text;
  const normalized = hasDecimalComma ? digits.replace(",", ".") : digits;
  const numeric = DECIMAL_NUMBER.test(normalized) ? Number(normalized) : NaN;
  return Number.isFinite(numeric) ? numeric : undefined;
}

function compareCells(left: string, right: string, collator: Intl.Collator) {
  const leftNumber = readNumber(left);
  const rightNumber = readNumber(right);
  if (leftNumber !== undefined && rightNumber !== undefined)
    return leftNumber - rightNumber;
  if (leftNumber !== undefined) return -1;
  if (rightNumber !== undefined) return 1;
  return collator.compare(left, right);
}

function sortRows(rows: TableRow[], sort: Sort, collator: Intl.Collator) {
  const direction = sort.direction === "ascending" ? 1 : -1;
  return rows.toSorted((left, right) => {
    const leftCell = left.displayed[sort.column]?.trim() ?? "";
    const rightCell = right.displayed[sort.column]?.trim() ?? "";
    if (!leftCell || !rightCell) return Number(!leftCell) - Number(!rightCell);
    return direction * compareCells(leftCell, rightCell, collator);
  });
}

function normalizeFilter(text: string, locale: string) {
  return text.toLocaleLowerCase(locale).normalize("NFD").replace(/\p{M}/gu, "");
}

function prepareTable(block: TableBlock) {
  const width = block.rows.reduce(
    (width, row) => Math.max(width, row.length),
    block.header.length,
  );
  const headers = Array.from(
    { length: width },
    (_, column) => block.header[column] ?? "",
  );
  const rows = block.rows.map((cells, index) => ({
    index,
    cells,
    displayed: cells.map(readInlineText),
  }));
  return { headers, rows };
}

function readChartRows(rows: TableRow[]) {
  if (rows.length < 2 || rows.length > MAX_CHART_ROWS) return undefined;
  const chartRows: {
    label: string;
    numeric: number;
    text: string;
    index: number;
  }[] = [];
  for (const {
    displayed: [label, text],
    index,
  } of rows) {
    if (!label?.trim() || text === undefined) return undefined;
    const numeric = readNumber(text.trim());
    if (numeric === undefined || numeric < 0) return undefined;
    chartRows.push({ label, numeric, text, index });
  }
  return chartRows;
}

function TableChart({ rows, heading }: { rows: TableRow[]; heading: string }) {
  const t = useT();
  const chartRows = readChartRows(rows);
  if (!chartRows) return null;
  const max = Math.max(...chartRows.map(({ numeric }) => numeric));
  if (max === 0) return null;
  return (
    <details className={styles.chart}>
      <summary>{t("rich.tableChart")}</summary>
      <dl aria-label={heading}>
        {chartRows.map(({ label, numeric, text, index }) => (
          <div key={index}>
            <dt>{label}</dt>
            <dd>
              <span>{text}</span>
              <span className={styles.track} aria-hidden="true">
                <span style={{ width: `${(numeric / max) * 100}%` }} />
              </span>
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function TableFilter({
  filter,
  onFilter,
  visible,
  total,
}: {
  filter: string;
  onFilter: (filter: string) => void;
  visible: number;
  total: number;
}) {
  const t = useT();
  return (
    <div className={styles.toolbar}>
      <Input
        type="search"
        value={filter}
        onChange={(event) => onFilter(event.target.value)}
        aria-label={t("rich.filterTable")}
        placeholder={t("rich.filterTable")}
      />
      <span role="status">
        {t(total === 1 ? "rich.tableRow" : "rich.tableRows", {
          visible,
          total,
        })}
      </span>
    </div>
  );
}

function TableHeading({
  header,
  column,
  direction,
  onSort,
}: {
  header: string;
  column: number;
  direction?: Sort["direction"];
  onSort?: (sort: Sort) => void;
}) {
  const t = useT();
  const label =
    readInlineText(header) || t("rich.column", { column: column + 1 });
  const title = header ? renderInlineMarkup(header) : label;
  return (
    <th scope="col" aria-sort={direction}>
      {onSort ? (
        <Button
          size="sm"
          variant="ghost"
          className={styles.sort}
          aria-label={t("rich.sortColumn", { column: label })}
          onClick={() =>
            onSort({
              column,
              direction: direction === "ascending" ? "descending" : "ascending",
            })
          }
        >
          {title}
          <span aria-hidden="true">
            {direction === "ascending"
              ? "↑"
              : direction === "descending"
                ? "↓"
                : "↕"}
          </span>
        </Button>
      ) : (
        title
      )}
    </th>
  );
}

function TableRows({
  rows,
  columnCount,
  interactive,
}: {
  rows: TableRow[];
  columnCount: number;
  interactive: boolean;
}) {
  const t = useT();
  const newTabLabel = interactive ? t("rich.newTab") : undefined;
  return (
    <tbody>
      {rows.map(({ cells, index }) => (
        <tr key={index}>
          {cells.map((cell, column) => (
            <td key={column}>{renderInlineMarkup(cell, newTabLabel)}</td>
          ))}
        </tr>
      ))}
      {!rows.length && (
        <tr>
          <td colSpan={columnCount}>{t("rich.tableEmpty")}</td>
        </tr>
      )}
    </tbody>
  );
}

export function RichTable({
  block,
  interactive,
}: {
  block: TableBlock;
  interactive: boolean;
}) {
  const t = useT();
  const locale = i18n.locale;
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<Sort>();
  const { headers, rows } = useMemo(() => prepareTable(block), [block]);
  const collator = useMemo(
    () => new Intl.Collator(locale, { sensitivity: "base", numeric: true }),
    [locale],
  );
  const needle = normalizeFilter(filter.trim(), locale);
  const matching =
    interactive && needle
      ? rows.filter(({ displayed }) =>
          displayed.some((cell) =>
            normalizeFilter(cell, locale).includes(needle),
          ),
        )
      : rows;
  const visibleRows =
    interactive && sort ? sortRows(matching, sort, collator) : matching;
  return (
    <div className={styles.card}>
      {interactive && (
        <TableFilter
          filter={filter}
          onFilter={setFilter}
          visible={visibleRows.length}
          total={rows.length}
        />
      )}
      <div
        className={styles.scroll}
        role="region"
        aria-label={t("rich.table")}
        tabIndex={interactive ? 0 : undefined}
      >
        <table>
          <thead>
            <tr>
              {headers.map((header, column) => (
                <TableHeading
                  key={column}
                  header={header}
                  column={column}
                  direction={
                    interactive && sort?.column === column
                      ? sort.direction
                      : undefined
                  }
                  onSort={interactive ? setSort : undefined}
                />
              ))}
            </tr>
          </thead>
          <TableRows
            rows={visibleRows}
            columnCount={headers.length}
            interactive={interactive}
          />
        </table>
      </div>
      {interactive && headers.length === 2 && (
        <TableChart rows={visibleRows} heading={readInlineText(headers[1]!)} />
      )}
    </div>
  );
}
