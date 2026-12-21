import { join } from "node:path";
import { z } from "zod";
import type {
  ExtensionRepository,
  RepositoryDocument,
  RepositoryInfo,
  RepositorySkill,
} from "../../domain/extension-metadata";
import { registryRoot } from "../mcp/registry-files";
import { fetchSkillDescriptions } from "../mcp/skill-package";
import { githubSource } from "./download";
import { MetadataCache } from "./metadata-cache";
import { fetchRepositoryInfo, fetchRepositoryReadme } from "./repository";

const repositorySchema = z.object({
  description: z.string().optional(),
  stars: z.number().int().nonnegative(),
  license: z.string().optional(),
  pushedAt: z.string().optional(),
  owner: z.string().min(1),
  avatar: z.string().optional(),
});

const skillsSchema = z.array(
  z.object({
    skillId: z.string().min(1),
    description: z.string(),
    path: z.string(),
  }),
);

const publicResources = {
  repository: fetchRepositoryInfo,
  readme: fetchRepositoryReadme,
  skills: fetchSkillDescriptions,
};

function validateSource(source: string) {
  if (typeof source !== "string" || !githubSource.test(source)) throw new Error("Invalid GitHub repository");
}

export class ExtensionMetadata {
  private readonly repositories: MetadataCache<RepositoryInfo>;
  private readonly manifests: MetadataCache<RepositorySkill[]>;
  private readonly documents: MetadataCache<string>;

  constructor(directory = join(registryRoot(), "cache", "github"), resources = publicResources) {
    this.repositories = new MetadataCache(join(directory, "repositories"), repositorySchema, resources.repository);
    this.manifests = new MetadataCache(join(directory, "skills"), skillsSchema, resources.skills);
    this.documents = new MetadataCache(join(directory, "readmes"), z.string(), resources.readme);
  }

  async describe(source: string, includeSkills = false, retry = false): Promise<ExtensionRepository> {
    validateSource(source);
    const [repository, skills] = await Promise.all([
      this.repositories.read(source, retry).catch(() => undefined),
      includeSkills ? this.manifests.read(source, retry).catch(() => undefined) : undefined,
    ]);
    return {
      source,
      repository: repository?.content,
      skills: skills?.content,
      stale: Boolean(repository?.stale || skills?.stale),
    };
  }

  async readme(source: string): Promise<RepositoryDocument> {
    validateSource(source);
    const { content, stale } = await this.documents.read(source, true);
    return { markdown: content, stale };
  }
}
