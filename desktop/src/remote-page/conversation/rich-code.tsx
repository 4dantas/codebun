import { Input } from "@heroui/react";
import { useMemo, useState } from "react";
import { Button } from "../design/Button";
import { useT } from "../i18n";
import type { CodeBlock } from "./text-blocks";
import { Diagram, Formula } from "./rich-visuals";
import { copyText } from "./clipboard";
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

function matchesJsonSearch(key: string, child: JsonValue, needle: string) {
  return key.toLowerCase().includes(needle) || (!isJsonContainer(child) && String(child).toLowerCase().includes(needle));
}

function jsonChildPath(current: JsonContainer, path: string, key: string) {
  return path + "[" + (Array.isArray(current) ? key : JSON.stringify(key)) + "]";
}

type JsonSearchEntry = { path: string; current: JsonValue };

function collectJsonChildren(
  { path, current }: { path: string; current: JsonContainer },
  needle: string,
  matches: JsonSearchEntry[],
  pending: JsonSearchEntry[],
) {
  for (const [key, child] of Object.entries(current)) {
    const childPath = jsonChildPath(current, path, key);
    if (matchesJsonSearch(key, child, needle)) {
      matches.push({ path: childPath, current: child });
      if (matches.length >= JSON_PAGE_SIZE) break;
    }
    if (isJsonContainer(child)) pending.push({ path: childPath, current: child });
  }
}

function searchJson(entry: JsonContainer, needle: string) {
  if (!needle) return [];
  const pending = [{ path: "$", current: entry as JsonValue }];
  const matches: { path: string; current: JsonValue }[] = [];
  while (pending.length && matches.length < JSON_PAGE_SIZE) {
    const { path, current } = pending.pop()!;
    if (!isJsonContainer(current)) continue;
    collectJsonChildren({ path, current }, needle, matches, pending);
  }
  return matches;
}

function JsonExplorer({ entry }: { entry: JsonContainer }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => searchJson(entry, needle), [entry, needle]);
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
              setStatus({ code, copied: await copyText(code) })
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
