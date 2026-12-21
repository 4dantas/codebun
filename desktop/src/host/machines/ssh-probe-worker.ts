import { sendReply } from "./worker-io";
import {
  inspectPodmanPlatform,
  preparePodmanPlatform,
} from "../execution/podman-platform";
import { availableRuntimes, queryPodman } from "../execution/podman-query";
import { findChrome } from "../live/chrome-installations";
import type { MachineRequest } from "./requests";
import { hostResources } from "./resources";

type ProbeRequest = Extract<MachineRequest, { action: "probe" | "prepare" }>;

async function doesExist(kind: "image" | "volume", name: string) {
  return !!(await queryPodman([kind, "exists", name]));
}

async function existingAmong(kind: "image" | "volume", names: string[]) {
  const found = await Promise.all(names.map((name) => doesExist(kind, name)));
  return names.filter((_, index) => found[index]);
}

export async function serveProbe(request: ProbeRequest) {
  const platform = await (request.action === "prepare"
    ? preparePodmanPlatform()
    : inspectPodmanPlatform());
  const available = platform.status === "available";
  const { image, volume, images = [], volumes = [] } = request;
  return {
    ...platform,
    ...hostResources(),
    browser: !!findChrome(),
    architecture: process.arch,
    hasAccount: !!(available && volume && (await doesExist("volume", volume))),
    runtimes: available ? await availableRuntimes(queryPodman) : [],
    hasImage: !!(available && image && (await doesExist("image", image))),
    images: available ? await existingAmong("image", images) : [],
    volumes: available ? await existingAmong("volume", volumes) : [],
  };
}

export async function serveMachine(lines: AsyncIterator<string>) {
  const line = await lines.next();
  if (line.done) return;
  try {
    const request = JSON.parse(line.value) as MachineRequest;
    if (request.action !== "probe" && request.action !== "prepare")
      throw new Error("Unsupported probe action");
    await sendReply(await serveProbe(request));
  } catch {
    await sendReply({ error: true });
  }
}
