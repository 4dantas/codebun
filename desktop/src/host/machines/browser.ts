import { type SshDestination } from "./ssh-password";
import { RemoteBrowserActions } from "../live/remote-browser";
import { MachineChannel } from "./channel";

const BROWSER_START_TIMEOUT_MS = 35_000;

class SshBrowser extends RemoteBrowserActions {
  constructor(private readonly channel: MachineChannel) {
    super();
  }

  get ended() {
    return this.channel.ended;
  }

  get closed() {
    return this.ended.aborted;
  }

  close() {
    this.channel.close();
  }

  protected waitForReply(timeoutMs: number, request: object) {
    return this.channel.request(request, timeoutMs);
  }
}

export async function openSshBrowser(address: SshDestination) {
  const channel = await MachineChannel.open(address, undefined, "browser");
  try {
    const reply = await channel.request(
      { action: "browser" },
      BROWSER_START_TIMEOUT_MS,
    );
    if (
      !reply ||
      typeof reply !== "object" ||
      !("ready" in reply) ||
      reply.ready !== true
    )
      throw new Error("Remote browser unavailable");
    return new SshBrowser(channel);
  } catch (failure) {
    channel.close();
    throw failure;
  }
}
