import { startBridge } from "../../../src/adapters/mcp/bridge";
import { startMcpRelay } from "../../../src/adapters/mcp/oauth/relay";
import { nameProcess } from "../../../src/adapters/process/process-name";

const [subcommand, serverName] = process.argv.slice(2);
if (subcommand === "mcp-relay") {
  await nameProcess("codebun-mcp-relay");
  await startMcpRelay(serverName);
} else {
  await nameProcess("codebun-mcp");
  await startBridge();
}
