export interface ReplacementFile {
  path: string;
  before: string;
  after: string;
  count: number;
}
export interface ReplacementReceipt {
  id: string;
  root: string;
  files: number;
  paths: string[];
  replaced: number;
}
export interface ReplacementPreview {
  id: string;
  root: string;
  query: string;
  replacement: string;
  files: ReplacementFile[];
  replaced: number;
}
