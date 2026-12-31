export interface CodegraphOptions {
  dir?: string;
  executable?: string | null;
  home?: string;
  fetch?: typeof fetch;
  releaseUrl?: string;
  downloadPrefix?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  installTimeoutMs?: number;
  versionTimeoutMs?: number;
  initializeTimeoutMs?: number;
  maxDownloadBytes?: number;
  maxExtractedBytes?: number;
  maxArchiveEntries?: number;
}
