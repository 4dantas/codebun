export type ContainerEngine = "docker" | "podman";
export interface ContainerInfo {
  id: string;
  engine: ContainerEngine;
  name: string;
  image: string;
  state: string;
  running: boolean;
  project?: string;
  rootId?: string;
  ports: string;
}
export interface ContainerInventory {
  containers: ContainerInfo[];
  engines: { engine: ContainerEngine; available: boolean; error?: string }[];
}

export interface ProjectContainer {
  engine: ContainerEngine;
  id: string;
  rootId: string;
}

export interface ProjectCommandStatus {
  id: string;
  name: string;
  source: string;
  description: string;
  running: boolean;
  terminalId?: string;
  exitCode?: number;
  pid?: number;
}

export interface ProjectPanel {
  listCommands(): Promise<
    {
      rootId: string;
      name: string;
      path: string;
      commands: ProjectCommandStatus[];
      error?: string;
    }[]
  >;
  runCommand(rootId: string, commandId: string): Promise<{ id: string }>;
  listContainers(): Promise<ContainerInventory>;
  startContainer(container: ProjectContainer): Promise<void>;
}
