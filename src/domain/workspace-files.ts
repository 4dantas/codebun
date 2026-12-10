export interface FileEntry {
  name: string;
  path: string;
  directory: boolean;
}

export interface Preview {
  size: number;
  mtimeMs: number;
  binary: boolean;
  truncated: boolean;
  text: string;
}
