import type { RepositoryInfo } from "../../domain/extension-metadata";
import { githubApiOrigin, githubSource, downloadBytes } from "./download";
import { z } from "zod";

const AVATAR_ORIGIN = "https://avatars.githubusercontent.com";
const AVATAR_PIXELS = 64;
const REQUEST_TIMEOUT_MS = 10_000;
const AVATAR_TIMEOUT_MS = 5_000;
const METADATA_LIMIT_BYTES = 256 * 1024;
const README_LIMIT_BYTES = 1024 * 1024;
const AVATAR_LIMIT_BYTES = 64 * 1024;
const AVATAR_SIGNATURES = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpeg: Buffer.from([0xff, 0xd8, 0xff]),
};
const UNRECOGNIZED_LICENSE_ID = "NOASSERTION";

const repositorySchema = z.object({
  description: z.string().nullish(),
  stargazers_count: z.number().int().nonnegative(),
  license: z.object({ spdx_id: z.string().nullish(), name: z.string().nullish() }).nullish(),
  pushed_at: z.string().nullish(),
  owner: z.object({ login: z.string().min(1), id: z.number().int().positive().safe() }),
});

function repositoryUrl(source: string) {
  if (!githubSource.test(source)) throw new Error(`Invalid GitHub repository: ${source}`);
  return `${githubApiOrigin}/repos/${source}`;
}

function download(url: string, accept: string, limitBytes: number, timeoutMs = REQUEST_TIMEOUT_MS) {
  return downloadBytes(url, limitBytes, AbortSignal.timeout(timeoutMs), accept);
}

export async function fetchUserAvatar(userId: number) {
  const url = `${AVATAR_ORIGIN}/u/${userId}?s=${AVATAR_PIXELS}`;
  try {
    const image = await download(url, "image/png, image/jpeg", AVATAR_LIMIT_BYTES, AVATAR_TIMEOUT_MS);
    const format = Object.entries(AVATAR_SIGNATURES)
      .find(([, signature]) => image.subarray(0, signature.length).equals(signature))?.[0];
    return format && `data:image/${format};base64,${image.toString("base64")}`;
  } catch {
    return undefined;
  }
}

export async function fetchRepositoryInfo(source: string): Promise<RepositoryInfo> {
  const body = await download(repositoryUrl(source), "application/vnd.github+json", METADATA_LIMIT_BYTES);
  const repository = repositorySchema.parse(JSON.parse(body.toString("utf8")));
  const { spdx_id: licenseId, name: licenseName } = repository.license ?? {};
  return {
    description: repository.description ?? undefined,
    stars: repository.stargazers_count,
    license: (licenseId === UNRECOGNIZED_LICENSE_ID ? licenseName : licenseId) ?? undefined,
    pushedAt: repository.pushed_at ?? undefined,
    owner: repository.owner.login,
    avatar: await fetchUserAvatar(repository.owner.id),
  };
}

export async function fetchRepositoryReadme(source: string): Promise<string> {
  const url = `${repositoryUrl(source)}/readme`;
  const body = await download(url, "application/vnd.github.raw+json", README_LIMIT_BYTES);
  return body.toString("utf8");
}
