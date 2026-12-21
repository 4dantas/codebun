import type { SkillCatalogQuery, SkillCatalogPage, SkillCatalogEntry } from "../../domain/skill-catalog";
export type { SkillCatalogQuery, SkillCatalogPage, SkillCatalogEntry } from "../../domain/skill-catalog";
import { z } from "zod";

const CATALOG_ORIGIN = "https://skills.sh";
const REQUEST_TIMEOUT_MS = 10_000;
const CACHE_FRESH_MS = 5 * 60_000;
const MAX_CACHED_RESPONSES = 50;
const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 200;
const MAX_SEARCH_RESULTS = 100;

const querySchema = z.object({
  view: z.enum(["all-time", "trending", "hot", "official"]),
  query: z.string().trim().max(MAX_QUERY_LENGTH).optional(),
  page: z.number().int().nonnegative().safe(),
  refresh: z.boolean().optional(),
});

const entrySchema = z.object({
  source: z.string().min(1),
  skillId: z.string().min(1),
  name: z.string().min(1),
  installs: z.number().int().nonnegative(),
  isOfficial: z.boolean().optional(),
  weeklyInstalls: z.array(z.number().int().nonnegative()).max(52).optional().catch(undefined),
});

const searchSchema = z.object({ skills: z.array(entrySchema) });
const listingSchema = searchSchema.extend({ hasMore: z.boolean() });

interface CatalogResponse {
  skills: SkillCatalogEntry[];
  hasMore: boolean;
}

let nextRequest = 0;
const cachedResponses = new Map<string, { response: CatalogResponse; fetchedAt: number; generation: number }>();

async function fetchCatalogResponse(url: string, isSearch: boolean): Promise<CatalogResponse> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { accept: "application/json" },
    credentials: "omit",
  });
  if (!response.ok) throw new Error(`skills.sh responded with HTTP ${response.status}`);
  const body = await response.json();
  if (isSearch) return { ...searchSchema.parse(body), hasMore: false };
  return listingSchema.parse(body);
}

function rememberResponse(url: string, response: CatalogResponse, generation: number) {
  if ((cachedResponses.get(url)?.generation ?? 0) > generation) return;
  cachedResponses.delete(url);
  cachedResponses.set(url, { response, fetchedAt: Date.now(), generation });
  if (cachedResponses.size > MAX_CACHED_RESPONSES) cachedResponses.delete(cachedResponses.keys().next().value!);
}

async function readCatalogResponse(url: string, isSearch: boolean, shouldRefresh: boolean) {
  const cached = cachedResponses.get(url);
  if (cached && !shouldRefresh && Date.now() - cached.fetchedAt < CACHE_FRESH_MS)
    return { ...cached.response, isStale: false };
  const generation = ++nextRequest;
  try {
    const response = await fetchCatalogResponse(url, isSearch);
    rememberResponse(url, response, generation);
    return { ...response, isStale: false };
  } catch (error) {
    const latest = cachedResponses.get(url);
    if (!latest) throw error;
    return { ...latest.response, isStale: true };
  }
}

function searchUrl(query: string) {
  const parameters = new URLSearchParams({
    q: query,
    limit: String(MAX_SEARCH_RESULTS),
  });
  return `${CATALOG_ORIGIN}/api/search?${parameters}`;
}

export async function listSkillCatalog(input: SkillCatalogQuery): Promise<SkillCatalogPage> {
  const { view, query, page, refresh = false } = querySchema.parse(input);
  if (query && query.length < MIN_QUERY_LENGTH)
    throw new Error(`Skill search needs at least ${MIN_QUERY_LENGTH} characters`);
  if (query && page > 0) return { skills: [], page, hasMore: false };

  const listedView = view === "official" ? "all-time" : view;
  const url = query ? searchUrl(query) : `${CATALOG_ORIGIN}/api/skills/${listedView}/${page}`;
  const { skills, hasMore, isStale } = await readCatalogResponse(url, Boolean(query), refresh);
  const shouldKeepOnlyOfficial = view === "official" && !query;
  const listedSkills = shouldKeepOnlyOfficial ? skills.filter((skill) => skill.isOfficial) : skills;
  return {
    skills: structuredClone(listedSkills),
    page,
    hasMore,
    ...(isStale && { stale: true }),
  };
}
