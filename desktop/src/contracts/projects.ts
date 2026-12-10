export interface ProjectCommand {
  id: string;
  name: string;
  source: string;
  command: string[];
  description: string;
  pid?: number;
}
export interface ProjectCommands {
  rootId: string;
  name: string;
  path: string;
  commands: ProjectCommand[];
  error?: string;
}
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
