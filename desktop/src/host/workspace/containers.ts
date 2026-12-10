import { resolve, sep } from "node:path";
import type { RootFolder } from "../../contracts/protocol";
import { run } from "../../../../src/adapters/process/process";
import type {
  ContainerEngine,
  ContainerInfo,
  ContainerInventory,
} from "../../contracts/projects";

type ExecuteContainerCommand = (command: string[]) => Promise<string>;
async function executeContainerCommand(command: string[]) {
  const listing = await run(command, {
    timeoutMs: 15_000,
    maxOutput: 2_000_000,
  });
  if (listing.truncated) throw new Error("Container output too large");
  if (listing.code)
    throw new Error(listing.stderr.trim() || `Exit ${listing.code}`);
  return listing.stdout.toString();
}

export function parseContainers(
  text: string,
  engine: ContainerEngine,
  roots: RootFolder[],
): ContainerInfo[] {
  if (!text.trim()) return [];
  const containerRows: ContainerRow[] = text.trim().startsWith("[")
    ? JSON.parse(text)
    : text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
  return containerRows
    .map((containerRow) => describeContainer(containerRow, engine, roots))
    .filter((container) => /^[a-f0-9]{12,64}$/i.test(container.id));
}

interface ContainerRow {
  Labels?: string | Record<string, unknown> | null;
  State?: unknown;
  Status?: unknown;
  Ports?: string | ContainerPort[] | null;
  ID?: unknown;
  Id?: unknown;
  Names?: string[] | string;
  Name?: unknown;
  Image?: unknown;
}

interface ContainerPort {
  host_ip?: string;
  host_port?: number;
  container_port?: number;
  protocol?: string;
}

function describeContainer(
  containerRow: ContainerRow,
  engine: ContainerEngine,
  roots: RootFolder[],
): ContainerInfo {
  const labels = parseLabels(containerRow.Labels);
  const workingDirectory =
    labels["com.docker.compose.project.working_dir"] ??
    labels["io.podman.compose.project.working_dir"];
  const root = findComposeRoot(workingDirectory, roots);
  const state = String(containerRow.State ?? containerRow.Status ?? "unknown");
  return {
    id: String(containerRow.ID ?? containerRow.Id ?? ""),
    engine,
    name: Array.isArray(containerRow.Names)
      ? containerRow.Names.join(", ")
      : String(containerRow.Names ?? containerRow.Name ?? ""),
    image: String(containerRow.Image ?? ""),
    state,
    running: /^(running|up)(\b|$)/i.test(state),
    rootId: root?.id,
    project: (labels["com.docker.compose.project"] ??
      labels["io.podman.compose.project"]) as string | undefined,
    ports: formatPorts(containerRow.Ports),
  };
}

function parseLabels(labels: ContainerRow["Labels"]) {
  if (typeof labels !== "string") return labels ?? {};
  return Object.fromEntries(
    labels.split(",").map((label) => {
      const equalsIndex = label.indexOf("=");
      return [label.slice(0, equalsIndex), label.slice(equalsIndex + 1)];
    }),
  );
}

function findComposeRoot(workingDirectory: unknown, roots: RootFolder[]) {
  if (typeof workingDirectory !== "string") return undefined;
  const absoluteDirectory = resolve(workingDirectory);
  return [...roots]
    .sort((first, second) => second.path.length - first.path.length)
    .find((root) => {
      const absoluteRoot = resolve(root.path);
      return (
        absoluteDirectory === absoluteRoot ||
        absoluteDirectory.startsWith(absoluteRoot + sep)
      );
    });
}

function formatPorts(ports: ContainerRow["Ports"]) {
  return typeof ports === "string"
    ? ports
    : (ports ?? [])
        .map(
          (port) =>
            `${port.host_ip ?? ""}:${port.host_port ?? ""} → ${port.container_port ?? ""}/${port.protocol ?? "tcp"}`,
        )
        .join(", ");
}

export class Containers {
  constructor(
    private execute: ExecuteContainerCommand = executeContainerCommand,
    private which: (name: string) => unknown = Bun.which,
    private locale: () => string = () => "pt",
  ) {}
  async list(roots: RootFolder[]): Promise<ContainerInventory> {
    const containers: ContainerInfo[] = [];
    const engines = await Promise.all(
      (["docker", "podman"] as const).map(async (engine) => {
        if (!this.which(engine)) return { engine, available: false };
        try {
          const listingText = await this.execute([
            engine,
            "ps",
            "--all",
            "--no-trunc",
            "--format",
            engine === "docker" ? "{{json .}}" : "json",
          ]);
          containers.push(...parseContainers(listingText, engine, roots));
          return { engine, available: true };
        } catch (error) {
          return {
            engine,
            available: true,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    return {
      engines,
      containers: containers
        .filter((container) => container.rootId)
        .sort((first, second) => first.name.localeCompare(second.name)),
    };
  }
  async action(
    roots: RootFolder[],
    requestedAction: {
      engine: ContainerEngine;
      id: string;
      action: "start" | "stop";
      rootId?: string;
    },
  ) {
    if (
      !["docker", "podman"].includes(requestedAction.engine) ||
      !["start", "stop"].includes(requestedAction.action)
    )
      throw new Error(
        this.locale() === "pt"
          ? "Ação de container inválida."
          : "Invalid container action.",
      );
    const { containers } = await this.list(roots);
    const container = containers.find(
      (candidate) =>
        candidate.engine === requestedAction.engine &&
        candidate.id === requestedAction.id &&
        (!requestedAction.rootId ||
          candidate.rootId === requestedAction.rootId),
    );
    if (!container)
      throw new Error(
        this.locale() === "pt"
          ? "Container indisponível. Atualize a lista."
          : "Container unavailable. Refresh the list.",
      );
    await this.execute([
      requestedAction.engine,
      requestedAction.action,
      container.id,
    ]);
  }
}
