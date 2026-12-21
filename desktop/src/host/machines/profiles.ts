import { existsSync, lstatSync, readFileSync } from "node:fs";
import {
  sshVault,
  passwordReference,
  type SshDestination,
} from "./ssh-password";
import { basename, join } from "node:path";
import { z } from "zod";
import { parseSshAddress } from "./address";
import { workerAddress } from "../live/remote-browser";

export const machineName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{C}]+$/u);
const remoteProfile = z
  .object({
    kind: z.enum(["ssh", "tls"]),
    address: z.string(),
    authentication: z.literal("password").optional(),
    name: machineName,
  })
  .strict();
const virtualProfile = z
  .object({
    kind: z.literal("virtual"),
    name: machineName,
  })
  .strict();
const profile = z.union([remoteProfile, virtualProfile]);
export const PROFILE_FILE = "connection.json";
const MAX_PROFILE_BYTES = 4096;

export function readMachineProfile(directory: string) {
  const path = join(directory, PROFILE_FILE);
  if (!existsSync(path)) return;
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.size > MAX_PROFILE_BYTES)
    throw new Error("Invalid connection");
  const connection = profile.parse(JSON.parse(readFileSync(path, "utf8")));
  if (connection.kind === "ssh" && !parseSshAddress(connection.address))
    throw new Error("Invalid SSH address");
  if (connection.kind === "tls") workerAddress(connection.address);
  return connection;
}

export function isVirtualMachine(directory: string) {
  try {
    return readMachineProfile(directory)?.kind === "virtual";
  } catch {
    return false;
  }
}

export function sshAddress(directory: string): SshDestination | undefined {
  const connection = readMachineProfile(directory);
  if (connection?.kind !== "ssh") return;
  const { address } = connection;
  if (!connection.authentication) return address;
  const reference = passwordReference(basename(directory), address);
  return { address, readPassword: () => sshVault.read(reference) };
}

export function savedSshDestination(
  directory: string,
): SshDestination | undefined {
  const destination = sshAddress(directory);
  if (!destination) return;
  return typeof destination === "string"
    ? { address: destination, profile: directory }
    : { ...destination, profile: directory };
}
