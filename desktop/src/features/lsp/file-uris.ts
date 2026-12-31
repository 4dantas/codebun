import { fileURLToPath, pathToFileURL } from "node:url";

export const extensionOf = (path: string) =>
  path.slice(path.lastIndexOf(".") + 1).toLowerCase();
export const toUri = (path: string) => pathToFileURL(path).href;
export const toPath = (uri: string) => {
  try {
    return fileURLToPath(uri);
  } catch {
    return decodeURIComponent(new URL(uri).pathname);
  }
};

export const isFileUri = (uri: unknown): uri is string =>
  typeof uri === "string" && uri.startsWith("file:");
