export interface SkillCatalogQuery {
  view: "all-time" | "trending" | "hot" | "official";
  query?: string;
  page: number;
  refresh?: boolean;
}

export interface SkillCatalogEntry {
  source: string;
  skillId: string;
  name: string;
  installs: number;
  isOfficial?: boolean;
  weeklyInstalls?: number[];
}

export interface SkillCatalogPage {
  skills: SkillCatalogEntry[];
  page: number;
  hasMore: boolean;
  stale?: boolean;
}

export interface SkillPackageRef {
  source: string;
  skillId: string;
}

export type SkillPreviewInput = SkillPackageRef | { name: string } | { directory: string };
export interface SkillPreview {
  name: string;
  description?: string;
  source: string;
  markdown: string;
  files: string[];
  token?: string;
  status: "installed" | "install" | "update" | "current" | "conflict";
}
