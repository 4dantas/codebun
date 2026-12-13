import { Input } from "@heroui/react";
import { useMemo, useState } from "react";
import { Button } from "../design/Button";
import { useT } from "../i18n";
import type { CodeBlock } from "./text-blocks";
import { Diagram, Formula } from "./rich-visuals";
import styles from "./rich.module.css";

type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonContainer = JsonValue[] | { [key: string]: JsonValue };
type CopyStatus = { code: string; copied: boolean };

const JSON_PAGE_SIZE = 50;

function readJson(code: string): JsonValue | undefined {
  try {
    return JSON.parse(code) as JsonValue;
  } catch {
    return undefined;
  }
}

function isJsonContainer(entry: JsonValue): entry is JsonContainer {
  return entry !== null && typeof entry === "object";
}

function JsonEntry({ name, entry }: { name: string; entry: JsonValue }) {
  const label = <code>{name}</code>;
  if (isJsonContainer(entry)) return <JsonBranch entry={entry} label={label} />;
  return (
    <>
      {label} <code>{JSON.stringify(entry)}</code>
    </>
  );
}

function JsonBranch({
  entry,
  label,
}: {
  entry: JsonContainer;
  label: React.ReactNode;
}) {
  const t = useT();
  const [isOpen, setIsOpen] = useState(false);
  const [limit, setLimit] = useState(JSON_PAGE_SIZE);
  const keys = useMemo(() => Object.keys(entry), [entry]);
  const shownKeys = isOpen ? keys.slice(0, limit) : [];

  return (
    <details
      className={styles.details}
      onToggle={(event) => setIsOpen(event.currentTarget.open)}
    >
      <summary>
        {label}{" "}
        <span>
          {t(keys.length === 1 ? "rich.jsonEntry" : "rich.jsonEntries", {
            count: keys.length,
          })}
        </span>
      </summary>
      {isOpen && (
        <>
          <ul className={styles.jsonTree}>
            {shownKeys.map((key) => (
              <li key={key}>
                <JsonEntry
                  name={key}
                  entry={
                    Array.isArray(entry) ? entry[Number(key)]! : entry[key]!
                  }
                />
              </li>
            ))}
          </ul>
          {keys.length > limit && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setLimit(limit + JSON_PAGE_SIZE)}
            >
              {t("rich.showMoreJson")}
            </Button>
          )}
        </>
      )}
    </details>
  );
}

function copyWithSelection(code: string) {
  const previousFocus = document.activeElement;
  const selection = window.getSelection();
  const previousRanges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) =>
        selection.getRangeAt(index),
      )
    : [];
  const field = document.createElement("textarea");
  field.className = styles.clipboard!;
  field.value = code;
  field.readOnly = true;
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    if (previousFocus instanceof HTMLElement)
      previousFocus.focus({ preventScroll: true });
    if (selection && previousRanges.length) {
      selection.removeAllRanges();
      for (const range of previousRanges) selection.addRange(range);
    }
  }
}

async function copyCode(code: string) {
  if (!navigator.clipboard?.writeText) return copyWithSelection(code);
  try {
    await navigator.clipboard.writeText(code);
    return true;
  } catch {
    return copyWithSelection(code);
  }
}

function JsonExplorer({ entry }: { entry: JsonContainer }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!needle) return [];
    const pending = [{ path: "$", current: entry as JsonValue }];
    const matches: { path: string; current: JsonValue }[] = [];
    while (pending.length && matches.length < JSON_PAGE_SIZE) {
      const { path, current } = pending.pop()!;
      if (!isJsonContainer(current)) continue;
      for (const [key, child] of Object.entries(current)) {
        const childPath = Array.isArray(current) ? `${path}[${key}]` : `${path}[${JSON.stringify(key)}]`;
        if (key.toLowerCase().includes(needle) || (!isJsonContainer(child) && String(child).toLowerCase().includes(needle))) {
          matches.push({ path: childPath, current: child });
          if (matches.length >= JSON_PAGE_SIZE) break;
        }
        if (isJsonContainer(child)) pending.push({ path: childPath, current: child });
      }
    }
    return matches;
  }, [entry, needle]);
  return <details className={styles.details}>
    <summary>{t("rich.exploreJson")}</summary>
    <Input aria-label={t("rich.searchJson")} placeholder={t("rich.searchJson")}
      type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
    {needle ? <ul className={styles.jsonTree}>
      {matches.map(({ path, current }) => <li key={path}><JsonEntry name={path} entry={current} /></li>)}
      {!matches.length && <li role="status">{t("rich.noMatches")}</li>}
      {matches.length === JSON_PAGE_SIZE && <li>{t("rich.firstMatches", { count: JSON_PAGE_SIZE })}</li>}
    </ul> : <JsonBranch entry={entry} label="$" />}
  </details>;
}

function JsonViewer({ block }: { block: CodeBlock }) {
  const t = useT();
  const { code, language, closed } = block;
  const json = useMemo(
    () =>
      closed && /^json(?:\s|$)/i.test(language) ? readJson(code) : undefined,
    [closed, language, code],
  );
  if (json === undefined) return null;
  if (isJsonContainer(json))
    return <JsonExplorer entry={json} />;
  return (
    <details className={styles.details}>
      <summary>{t("rich.exploreJson")}</summary>
      <code>{JSON.stringify(json)}</code>
    </details>
  );
}

export function RichCode({
  block,
  interactive,
}: {
  block: CodeBlock;
  interactive: boolean;
}) {
  const t = useT();
  const { code, language } = block;
  const [status, setStatus] = useState<CopyStatus>();
  const codeLabel = language
    ? `${t("rich.code")} · ${language}`
    : t("rich.code");
  const currentStatus = status?.code === code ? status : undefined;

  return (
    <div className={styles.codeCard}>
      {interactive && (
        <div className={styles.codeToolbar}>
          {language && <span className={styles.language}>{language}</span>}
          <Button
            size="sm"
            variant="ghost"
            onClick={async () =>
              setStatus({ code, copied: await copyCode(code) })
            }
          >
            {t("rich.copyCode")}
          </Button>
        </div>
      )}
      {interactive && block.closed && /^mermaid$/i.test(language) && <Diagram source={code} />}
      {interactive && block.closed && /^(math|latex)$/i.test(language) && <Formula source={code} display />}
      <pre
        className={styles.codeBody}
        tabIndex={interactive ? 0 : undefined}
        aria-label={codeLabel}
      >
        <code>{code}</code>
      </pre>
      {interactive && (
        <div className={styles.copyStatus} role="status">
          {currentStatus &&
            t(currentStatus.copied ? "rich.copied" : "rich.copyFailed")}
        </div>
      )}
      {interactive && <JsonViewer block={block} />}
    </div>
  );
}
