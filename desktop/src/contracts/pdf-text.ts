import type { PDFDocumentProxy } from "pdfjs-dist";

export const maxDocumentText = 500_000;
export const maxDocumentPages = 500;

export async function extractPdfText(
  document: PDFDocumentProxy,
  signal?: AbortSignal,
) {
  const pageTexts: string[] = [];
  let collectedCharacters = 0;
  let truncated = document.numPages > maxDocumentPages;
  for (
    let pageNumber = 1;
    pageNumber <= Math.min(document.numPages, maxDocumentPages);
    pageNumber++
  ) {
    signal?.throwIfAborted();
    const page = await document.getPage(pageNumber);
    const separatorLength = pageTexts.length ? 2 : 0;
    const remainingCharacters =
      maxDocumentText - collectedCharacters - separatorLength;
    if (remainingCharacters <= 0) {
      truncated = true;
      break;
    }
    const { text, wasClipped } = await readPdfPageText(
      page,
      remainingCharacters,
      signal,
    );
    pageTexts.push(text);
    collectedCharacters += text.length + separatorLength;
    if (wasClipped) {
      truncated = true;
      break;
    }
  }
  return { text: pageTexts.join("\n\n"), pages: document.numPages, truncated };
}

function* pageFragments(items: readonly ({ str: string; hasEOL?: boolean } | { type: string })[]) {
  for (const fragment of items) {
    if ("str" in fragment) {
      yield fragment.str + (fragment.hasEOL ? "\n" : " ");
    }
  }
}

async function readPdfPageText(
  page: Awaited<ReturnType<PDFDocumentProxy["getPage"]>>,
  remainingCharacters: number,
  signal?: AbortSignal,
) {
  const reader = page.streamTextContent().getReader();
  let text = "";
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value: pageChunk, done: reachedEnd } = await reader.read();
      if (reachedEnd) break;
      for (const textWithSeparator of pageFragments(pageChunk.items)) {
        if (text.length + textWithSeparator.length > remainingCharacters) {
          text += textWithSeparator.slice(0, remainingCharacters - text.length);
          await reader.cancel();
          return { text: text.trim(), wasClipped: true };
        }
        text += textWithSeparator;
      }
    }
    return { text: text.trim(), wasClipped: false };
  } finally {
    reader.releaseLock();
  }
}
