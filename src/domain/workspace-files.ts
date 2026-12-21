export interface FileEntry {
  name: string;
  path: string;
  directory: boolean;
}

export interface TextFormat {
  encoding: "utf8" | "latin1";
  bom: boolean;
}

export interface Preview {
  size: number;
  mtimeMs: number;
  binary: boolean;
  truncated: boolean;
  text: string;
  format: TextFormat;
}

export interface ReviewPatch {
  patch: string;
  latin1Paths: string[];
}
