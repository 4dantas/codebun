import { startBridge } from "../../../src/adapters/mcp/bridge";
import { nameProcess } from "../../../src/adapters/process/process-name";

await nameProcess("codebun-mcp");
await startBridge();
