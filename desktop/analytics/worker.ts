import { desktopOpenPath } from "../src/contracts/desktop-analytics";

interface AnalyticsConfig {
  ANALYTICS?: {
    prepare(sql: string): { run(): Promise<{ success: boolean }> };
  };
  VISIT_LIMIT?: {
    limit(input: { key: string }): Promise<{ success: boolean }>;
  };
}

const incrementOpenings = `
  INSERT INTO daily_openings (day, openings) VALUES (date('now'), 1)
  ON CONFLICT(day) DO UPDATE SET openings = openings + 1
`;

function emptyResponse(status: number) {
  return new Response(null, { status });
}

async function hasEmptyBody(request: Request) {
  if (Number(request.headers.get("content-length")) !== 0) return false;
  if (!request.body) return true;
  const reader = request.body.getReader();
  try {
    return (await reader.read()).done;
  } finally {
    reader.releaseLock();
  }
}

export async function countOpening(request: Request, config: AnalyticsConfig) {
  const url = new URL(request.url);
  if (url.pathname !== desktopOpenPath || url.search) return emptyResponse(404);
  if (request.method !== "POST") return emptyResponse(405);
  if (!(await hasEmptyBody(request))) return emptyResponse(400);

  const address = request.headers.get("CF-Connecting-IP");
  if (!address || !config.VISIT_LIMIT || !config.ANALYTICS) return emptyResponse(503);
  try {
    const allowance = await config.VISIT_LIMIT.limit({ key: address });
    if (!allowance.success) return emptyResponse(429);
    const update = await config.ANALYTICS.prepare(incrementOpenings).run();
    return emptyResponse(update.success ? 204 : 503);
  } catch {
    return emptyResponse(503);
  }
}

export default { fetch: countOpening };
