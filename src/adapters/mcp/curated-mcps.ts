import type { CuratedMcp } from "../../domain/mcp-registry";

export const CURATED_MCPS: CuratedMcp[] = [
  {
    id: "filesystem",
    name: "filesystem",
    description:
      "Read, search, and manipulate files safely within approved workspace directories.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  },
  {
    id: "context7",
    name: "context7",
    description:
      "Up-to-date library documentation and code examples for any framework or SDK.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
  },
  {
    id: "github",
    name: "github",
    description:
      "Repositories, issues, pull requests, branches, and GitHub API operations.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    envKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
  },
  {
    id: "fetch",
    name: "fetch",
    description:
      "Fetch web pages and convert HTML into clean Markdown for agent reading.",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
  },
  {
    id: "memory",
    name: "memory",
    description: "Persistent knowledge-graph memory shared across sessions.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
  },
  {
    id: "sequential-thinking",
    name: "sequential-thinking",
    description: "Structured step-by-step reasoning and hypothesis revision.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
  },
  {
    id: "playwright",
    name: "playwright",
    description:
      "Browser automation, DOM snapshots, and end-to-end verification.",
    transport: "stdio",
    command: "npx",
    args: ["@playwright/mcp@latest"],
  },
];
