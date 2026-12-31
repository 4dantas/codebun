import type { HostContext } from "../api/host";
import type { hostMessages } from "./host-i18n";
import { availableInstaller } from "./server-catalog";
import type { Notices, ServerConfig } from "./shared";

const installTimeoutMs = 10 * 60_000;
const installErrorLines = 3;
const installErrorLength = 400;

const summarizeErrorOutput = (output: string) =>
  output.trim().split("\n").slice(-installErrorLines).join("\n").slice(-installErrorLength);

interface InstallerHost {
  context: HostContext<Notices>;
  messages: () => (typeof hostMessages)[keyof typeof hostMessages];
  errors: Map<string, string>;
  isRunning: (serverId: string) => boolean;
}

export class ServerInstaller {
  private readonly installingIds = new Set<string>();

  constructor(private readonly host: InstallerHost) {}

  isInstalling(serverId: string) {
    return this.installingIds.has(serverId);
  }

  async install(config: ServerConfig) {
    const { context, messages, errors } = this.host;
    if (this.installingIds.has(config.id)) return;
    const installer = availableInstaller(config.id, context);
    if (!installer) throw new Error(messages().noInstaller(config.name));
    this.installingIds.add(config.id);
    errors.delete(config.id);
    const release = context.hold();
    try {
      await this.reportOutcome(config, installer.executableCommand);
    } finally {
      this.installingIds.delete(config.id);
      release();
    }
  }

  private async reportOutcome(config: ServerConfig, command: string[]) {
    const { context, messages, errors, isRunning } = this.host;
    const failure = await this.runInstaller(command);
    const error =
      failure === undefined ? undefined : messages().installFailed(config.name, failure);
    if (error) errors.set(config.id, error);
    context.emit("server", { id: config.id, running: isRunning(config.id), error });
  }

  private async runInstaller(command: string[]) {
    const { context, messages } = this.host;
    try {
      const { code, stderr } = await context.exec(command, { timeoutMs: installTimeoutMs });
      return code === 0 ? undefined : summarizeErrorOutput(stderr) || messages().exited(code);
    } catch (error) {
      return summarizeErrorOutput(error instanceof Error ? error.message : String(error));
    }
  }
}
