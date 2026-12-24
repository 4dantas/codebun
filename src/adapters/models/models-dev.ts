import type { PublicModelSource } from "../../application/public-models";

const origin = "https://models.dev";
const downloadTimeoutMs = 60_000;

async function downloadJson(path: string): Promise<unknown> {
  const response = await fetch(`${origin}/${path}`, {
    signal: AbortSignal.timeout(downloadTimeoutMs),
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export const modelsDevSource: PublicModelSource = async () => {
  const [providers, models] = await Promise.all([
    downloadJson("api.json"),
    downloadJson("models.json"),
  ]);
  return { providers, models };
};
