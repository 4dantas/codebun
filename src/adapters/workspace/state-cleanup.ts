import { lstat, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { isProcessAlive } from "../storage/store";
import { DAY_MS, listSubdirectories } from "./subdirectories";

export const CACHE_RETENTION_DAYS = 7;

async function isLocalDirectory(path: string) {
  const pathStat = await lstat(path).catch(() => undefined);
  return (
    pathStat?.isDirectory() &&
    (await realpath(path).catch(() => undefined)) === resolve(path)
  );
}

const withoutEscapes = (text: string) => text.replace(/\\+[nrt]/g, " ").replaceAll("\\", "");

const continuesFileName = /^(?:[\p{L}\p{N}_~-]|\.[\p{L}\p{N}])/u;
const precedesWholePath = /(?:^|:\/\/|[^\p{L}\p{N}_.~/-])$/u;
const URL_SCHEME_SEPARATOR_LENGTH = 3;

function isPathCited(citedText: string, path: string) {
  for (let at = citedText.indexOf(path); at >= 0; at = citedText.indexOf(path, at + 1))
    if (
      precedesWholePath.test(citedText.slice(Math.max(0, at - URL_SCHEME_SEPARATOR_LENGTH), at)) &&
      !continuesFileName.test(citedText.slice(at + path.length, at + path.length + 2))
    ) return true;
  return false;
}

type ExpiryCheck = (path: string) => Promise<boolean>;

async function removeExpiredFiles(
  directory: string,
  isExpired: ExpiryCheck,
  isKept: (name: string) => boolean = () => false,
) {
  if (!(await isLocalDirectory(directory))) return;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if ((entry.isFile() || entry.isSymbolicLink()) && !isKept(entry.name) && (await isExpired(path)))
      await rm(path, { force: true });
  }
}

async function removeExpiredProcessFiles(processes: string, isExpired: ExpiryCheck) {
  await removeExpiredFiles(processes, isExpired);
  if (!(await isLocalDirectory(processes))) return;
  for (const name of await listSubdirectories(processes)) {
    if (!/^[a-f0-9]{12}$/.test(name)) continue;
    const path = join(processes, name);
    await removeExpiredFiles(path, isExpired);
    await rmdir(path).catch(() => {});
  }
}

export async function cleanStateFiles(directory: string, now = Date.now(), citations: string[] = []) {
  directory = resolve(directory);
  if (!(await isLocalDirectory(directory))) return;
  const cutoff = now - CACHE_RETENTION_DAYS * DAY_MS;
  const isExpired = async (path: string) => {
    const stat = await lstat(path).catch(() => undefined);
    return !!stat && stat.mtimeMs < cutoff;
  };
  const citedText = withoutEscapes(citations.join("\n").replaceAll("~/", `${homedir()}/`));
  const attachments = join(directory, "clipboard");
  await removeExpiredFiles(attachments, isExpired, (name) =>
    isPathCited(citedText, withoutEscapes(join(attachments, name))),
  );
  await removeExpiredProcessFiles(join(directory, "processes"), isExpired);
  for (const category of ["codegraph", "lightpanda"])
    await removeExpiredToolBundles(join(directory, category), isExpired);
  await removeInterruptedInstallations(directory, isExpired);
}

const INSTALLATION_STAGING_PREFIXES = [".install-", ".staging-"];

async function removeInterruptedInstallations(
  directory: string,
  isExpired: (path: string) => Promise<boolean>,
) {
  const agents = join(directory, "agents");
  const agentDirectories = (await isLocalDirectory(agents)) ? await listSubdirectories(agents) : [];
  const installers = ["codegraph", "rtk"].map((tool) => join(directory, tool));
  for (const parent of [...installers, ...agentDirectories.map((agent) => join(agents, agent))]) {
    if (!(await isLocalDirectory(parent))) continue;
    for (const name of await listSubdirectories(parent)) {
      const staging = join(parent, name);
      if (INSTALLATION_STAGING_PREFIXES.some((prefix) => name.startsWith(prefix)) && (await isExpired(staging)))
        await rm(staging, { recursive: true, force: true });
    }
  }
}

const MAX_PROCESS_ID = 2_147_483_647;

function isLiveSessionMarker(marker: string) {
  const pid = Number(/^\.codebun-session-(\d+)$/.exec(marker)?.[1]);
  const isProcessId = Number.isInteger(pid) && pid > 0 && pid <= MAX_PROCESS_ID;
  return isProcessId && isProcessAlive(pid);
}

async function hasLiveSession(bundle: string) {
  return (await readdir(bundle)).some(isLiveSessionMarker);
}

async function removeExpiredToolBundles(
  root: string,
  isExpired: (path: string) => Promise<boolean>,
) {
  const versions = join(root, "versions");
  if (!(await isLocalDirectory(versions))) return;
  for (const name of await listSubdirectories(versions)) {
    const bundle = join(versions, name);
    if (!(await isExpired(bundle))) continue;
    if (await hasLiveSession(bundle)) continue;
    const current = await realpath(join(root, "current")).catch(
      () => undefined,
    );
    if (current === bundle || current?.startsWith(bundle + sep)) continue;
    await rm(bundle, { recursive: true, force: true });
  }
}
