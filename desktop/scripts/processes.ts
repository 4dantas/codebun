import { processTreeUsage } from "../src/host/services/process-diagnostics";

if (process.argv.length !== 3 || !/^\d+$/.test(process.argv[2]!))
  throw new Error("usage: bun scripts/processes.ts <launcher-or-host-pid>");
console.log(JSON.stringify(await processTreeUsage(Number(process.argv[2])), null, 2));
