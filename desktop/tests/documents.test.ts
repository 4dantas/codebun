import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cp,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  documentAttachment,
  documentBytes,
  maxDocumentBytes,
  readDocumentText,
  saveDocumentCopy,
} from "../src/host/documents";
import { en, pt } from "../src/contracts/document-i18n";
import { fixtureCjkPdf, fixturePdf } from "./documents.fixture";
import {
  extractPdfText,
  maxDocumentPages,
  maxDocumentText,
} from "../src/contracts/pdf-text";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { validDocumentName } from "../src/contracts/document-name";

describe("bounded document reader and recover-as-copy", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "codebun-documents-"));
    await writeFile(join(root, "read.pdf"), fixturePdf());
    await writeFile(join(root, "locked.pdf"), fixturePdf(true));
    await writeFile(join(root, "cjk.pdf"), fixtureCjkPdf());
    await writeFile(
      join(root, "read.md"),
      "# Documento\n\nTexto em português e English.\n",
    );
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });
  test("extracts actual text from both pages of a real PDF", async () => {
    const extracted = await readDocumentText(join(root, "read.pdf"));
    expect(extracted.pages).toBe(2);
    expect(extracted.text).toContain("CodeBun document fixture");
    expect(extracted.text).toContain("Second page selectable text");
    expect(extracted.truncated).toBe(false);
  });
  test("the packaged Bun reader extracts text outside node_modules without a native canvas binary", async () => {
    for (const directory of ["cmaps", "standard_fonts"])
      await cp(
        join(import.meta.dir, "../node_modules/pdfjs-dist", directory),
        join(root, "pdf-data", directory),
        { recursive: true },
      );
    const bundled = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/host/documents.ts")],
      target: "bun",
      outdir: root,
    });
    if (!bundled.success) throw new Error(bundled.logs.join("\n"));
    const script = `const {readDocumentText}=await import(${JSON.stringify(join(root, "documents.js"))}); console.log(JSON.stringify([await readDocumentText(${JSON.stringify(join(root, "read.pdf"))}),await readDocumentText(${JSON.stringify(join(root, "cjk.pdf"))})]));`;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code) throw new Error(stderr);
    expect(JSON.parse(output)).toEqual([
      {
        text: "CodeBun document fixture\n\nSecond page selectable text",
        pages: 2,
        truncated: false,
      },
      { text: "你好", pages: 1, truncated: false },
    ]);
  });
  test("Markdown and PDF become existing text attachments, not just file references", async () => {
    const md = await documentAttachment(join(root, "read.md"));
    expect(md.kind).toBe("text");
    expect(md.name).toBe("read.md");
    expect(md.kind === "text" && md.text).toContain("Texto em português");
    expect(md.kind === "text" && md.text).toContain('"read.md"');
    const pdf = await documentAttachment(join(root, "read.pdf"));
    expect(pdf.kind === "text" && pdf.text).toContain("Second page");
  });
  test("missing CMap resources fail extraction instead of attaching garbled or partial text", async () => {
    await expect(
      readDocumentText(join(root, "cjk.pdf"), {
        resourceDirectory: join(root, "no-resources"),
      }),
    ).rejects.toThrow(/documento|document/);
  });
  test("reports invalid and password-protected PDFs", async () => {
    const invalid = join(root, "invalid.pdf");
    await writeFile(invalid, "not a PDF");
    await expect(readDocumentText(invalid)).rejects.toThrow(/PDF/);
    await expect(readDocumentText(join(root, "locked.pdf"))).rejects.toThrow(
      /senha|password/,
    );
  });
  test("rejects oversized files, directories and binary Markdown", async () => {
    const huge = join(root, "huge.pdf");
    await writeFile(huge, "");
    await truncate(huge, maxDocumentBytes + 1);
    await expect(documentBytes(huge)).rejects.toThrow(/20 MB/);
    await expect(documentBytes(root)).rejects.toThrow();
    await writeFile(join(root, "binary.md"), Buffer.from([0, 1, 2]));
    await expect(readDocumentText(join(root, "binary.md"))).rejects.toThrow();
  });
  test("reports truncated Markdown and refuses a silently incomplete attachment", async () => {
    const path = join(root, "long.md");
    await writeFile(path, "a".repeat(maxDocumentText + 1));
    const extracted = await readDocumentText(path);
    expect(extracted.text.length).toBe(maxDocumentText);
    expect(extracted.truncated).toBe(true);
    await expect(documentAttachment(path)).rejects.toThrow(/limite|limit/);
  });
  test("saves a recovered buffer when its original is gone, refusing existing files and symlinks", async () => {
    const copy = join(root, "recovered.md");
    const saved = await saveDocumentCopy(copy, "recovered unsaved text");
    expect(saved.path).toBe(copy);
    expect(saved.mtimeMs).toBeGreaterThan(0);
    expect(await readFile(copy, "utf8")).toBe("recovered unsaved text");
    await expect(saveDocumentCopy(copy, "overwrite")).rejects.toThrow();
    const link = join(root, "link.md");
    await symlink(copy, link);
    await expect(
      saveDocumentCopy(link, "overwrite via symlink"),
    ).rejects.toThrow();
    expect(await readFile(copy, "utf8")).toBe("recovered unsaved text");
    await expect(saveDocumentCopy("relative.md", "x")).rejects.toThrow();
  });
  test("concurrent save-as requests never overwrite each other", async () => {
    const path = join(root, "race.md");
    const outcomes = await Promise.allSettled([
      saveDocumentCopy(path, "first"),
      saveDocumentCopy(path, "second"),
    ]);
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect(["first", "second"]).toContain(await readFile(path, "utf8"));
  });
});

test("every document/recovery string has PT and EN", () => {
  expect(Object.keys(en).sort()).toEqual(Object.keys(pt).sort());
  expect(Object.values(en).every(Boolean)).toBe(true);
});
test("Save as validates a single bounded filename for the native folder picker", () => {
  for (const invalid of [
    "",
    "  ",
    ".",
    "..",
    "../x.md",
    "nested/x.md",
    "nested\\x.md",
    "bad\0name",
    "bad\nname",
    "x".repeat(256),
    "á".repeat(128),
  ])
    expect(validDocumentName(invalid)).toBe(false);
  for (const valid of ["read.md", " recovered document.md ", "á".repeat(127)])
    expect(validDocumentName(valid)).toBe(true);
});

test("PDF text extraction streams and bounds page and character work", async () => {
  let pages = 0;
  const document = (count: number, text: string) =>
    ({
      numPages: count,
      async getPage() {
        pages++;
        return {
          streamTextContent: () =>
            new ReadableStream({
              start(controller) {
                controller.enqueue({ items: [{ str: text, hasEOL: true }] });
                controller.close();
              },
            }),
        };
      },
    }) as unknown as PDFDocumentProxy;
  const many = await extractPdfText(document(maxDocumentPages + 1, "short"));
  expect(pages).toBe(maxDocumentPages);
  expect(many.truncated).toBe(true);
  const huge = await extractPdfText(
    document(1, "a".repeat(maxDocumentText + 100)),
  );
  expect(huge.text.length).toBeLessThanOrEqual(maxDocumentText);
  expect(huge.truncated).toBe(true);
});
