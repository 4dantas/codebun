export class AcpSessionState {
  id = "";
  text = "";
  commands: any[] = [];
  configOptions: any[] = [];
  legacyModels: any[] = [];
  agents: any[] = [];
  mcpServers: any[] = [];
  toolCalls = new Map<string, Record<string, unknown>>();
  currentModeId: string | undefined;
}
