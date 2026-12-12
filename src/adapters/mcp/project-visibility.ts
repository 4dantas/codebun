import { resolve } from "node:path";

interface ProjectVisibility {
  enabled: boolean;
  disabledProjects?: string[];
}

export function isEnabledInProject(entry: ProjectVisibility, projectPath?: string): boolean {
  return entry.enabled && (!projectPath || !entry.disabledProjects?.some(
    (disabledPath) => resolve(disabledPath) === resolve(projectPath),
  ));
}

export function setProjectVisibility(
  entry: ProjectVisibility,
  enabled: boolean,
  projectPath?: string,
): ProjectVisibility {
  if (!projectPath) return { enabled };
  const project = resolve(projectPath);
  const disabledProjects = new Set(entry.disabledProjects?.map((path) => resolve(path)));
  if (enabled) disabledProjects.delete(project);
  else disabledProjects.add(project);
  return { enabled: entry.enabled, disabledProjects: [...disabledProjects] };
}
