export interface RepositoryInfo {
  description?: string;
  stars: number;
  license?: string;
  pushedAt?: string;
  owner: string;
  avatar?: string;
}

export interface RepositorySkill {
  skillId: string;
  description: string;
  path: string;
}

export interface ExtensionRepository {
  source: string;
  repository?: RepositoryInfo;
  skills?: RepositorySkill[];
  stale: boolean;
}

export interface RepositoryDocument {
  markdown: string;
  stale: boolean;
}
