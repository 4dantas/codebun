import type { TextFormat } from "../../domain/workspace-files";
import { isLocale } from "../../i18n";
import { coreLocale, textIn } from "../../i18n/core";

const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);

export function decodeFileText(bytes: Buffer, truncated = false) {
  const bom = bytes.subarray(0, utf8Bom.length).equals(utf8Bom);
  const contents = bom ? bytes.subarray(utf8Bom.length) : bytes;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return { text: decoder.decode(contents, { stream: truncated }), format: { encoding: "utf8", bom } satisfies TextFormat };
  } catch {
    return { text: contents.toString("latin1"), format: { encoding: "latin1", bom } satisfies TextFormat };
  }
}

export function encodeFileText(text: string, format: TextFormat, locale: string = coreLocale()) {
  const language = isLocale(locale) ? locale : coreLocale();
  const { encoding, bom } = format;
  if (encoding !== "utf8" && encoding !== "latin1")
    throw new Error(textIn(language, "files.invalidEncoding"));
  const contents = Buffer.from(text, encoding);
  if (contents.toString(encoding) !== text)
    throw new Error(textIn(language, encoding === "latin1" ? "files.unrepresentableLatin1" : "files.invalidEncoding"));
  return bom ? Buffer.concat([utf8Bom, contents]) : contents;
}
