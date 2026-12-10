import type { Coordinator } from "../../../../src/application/coordinator";
import type { Locale } from "../../../../src/i18n";
import { t } from "../../../../src/i18n/core";
import { analyzeSession, type SessionData } from "../../../../src/adapters/insights/analyze";
import {
  parseReading,
  readingInstructions,
  readingPrompt,
} from "../../../../src/adapters/insights/reading";
import type { SavedInsights } from "../../../../src/domain/insights";
import type { MetricsEvent } from "../../../../src/adapters/metrics";
import type { Store } from "../../../../src/adapters/storage/store";

const key = (id: string) => `insights:${id}`;

function sessionData(store: Store, id: string): SessionData {
  const conversation = store.conversation(id);
  if (!conversation) throw new Error(t("insights.unavailable"));
  const events = (
    store.db
      .query(
        "SELECT id,conversation_id AS conversationId,actor_id AS actorId,kind,payload_json AS data,recorded_at AS at FROM events WHERE conversation_id=? AND kind IN ('usage','session','permission') ORDER BY id",
      )
      .all(id) as (Omit<MetricsEvent, "data"> & { data: string })[]
  ).map((row) => ({ ...row, data: JSON.parse(row.data) }) as MetricsEvent);
  return { conversation, messages: store.messages(id, 100_000, undefined, undefined, true), tasks: store.tasks(id), events };
}

export function savedInsights(store: Store, id: string): SavedInsights | undefined {
  const raw = store.preference(key(id));
  if (!raw) return;
  try {
    const saved = JSON.parse(raw) as SavedInsights;
    return saved?.report?.version === 1 ? saved : undefined;
  } catch {
    return;
  }
}

export function analyze(store: Store, id: string): SavedInsights {
  const saved: SavedInsights = { report: analyzeSession(sessionData(store, id)), generatedAt: new Date().toISOString() };
  store.setPreference(key(id), JSON.stringify(saved));
  return saved;
}

export async function read(core: Pick<Coordinator, "readOnlyTurn"> & { store: Store }, id: string, locale: Locale): Promise<SavedInsights> {
  const saved = savedInsights(core.store, id) ?? analyze(core.store, id);
  const reading = parseReading(await core.readOnlyTurn(readingPrompt(saved.report, locale), readingInstructions), saved.report);
  if (!reading) throw new Error(t("insights.badReading"));
  const next: SavedInsights = { ...saved, reading: { ...reading, generatedAt: new Date().toISOString() } };
  core.store.setPreference(key(id), JSON.stringify(next));
  return next;
}
