export type BrowserState =
  "absent" | "installing" | "ready" | "error" | "unsupported";

export type BrowserErrorCode =
  | "unsupported"
  | "network"
  | "release"
  | "no-digest"
  | "checksum"
  | "version"
  | "cancelled"
  | "disk";

export interface BrowserStatus {
  state: BrowserState;
  enabled: boolean;
  source?: "managed" | "path";
  version?: string;
  path?: string;
  progress?: { received: number; total?: number };
  error?: { code: BrowserErrorCode; detail?: string };
}

export type CodegraphErrorCode =
  | "unsupported"
  | "network"
  | "release"
  | "no-digest"
  | "checksum"
  | "archive"
  | "version"
  | "cancelled"
  | "disk"
  | "root"
  | "not-installed"
  | "index";

export type Failure = { code: CodegraphErrorCode; detail?: string };

export interface CodegraphProjectStatus {
  root: string;
  state: "absent" | "indexing" | "ready" | "error";
  rebuild?: boolean;
  error?: Failure;
}

export interface CodegraphStatus {
  state: "absent" | "installing" | "ready" | "error" | "unsupported";
  enabled: boolean;
  source?: "managed" | "path";
  version?: string;
  path?: string;
  progress?: { received: number; total?: number };
  error?: Failure;
  project?: CodegraphProjectStatus;
}
