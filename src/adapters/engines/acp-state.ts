export class AcpSessionState {
  id = "";
  text = "";
  commands: any[] = [];
  configOptions: any[] = [];
  legacyModels: any[] = [];
  agents: any[] = [];
  mcpServers: any[] = [];
  currentModeId: string | undefined;
}
