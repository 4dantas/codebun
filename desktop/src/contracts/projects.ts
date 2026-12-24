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
export type { ContainerEngine, ContainerInfo, ContainerInventory } from "../../../src/ports/project-panel";
