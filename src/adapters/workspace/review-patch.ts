import type { ReviewPatch } from "../../domain/workspace-files";
import { decodeFileText } from "./text-format";

const MAX_DECODED_PATCH_BYTES = 2_000_000;

type PatchSide = "header" | "old" | "new";

const sidePath = (header: string) => header.replace(/^"+|"+$/g, "").replace(/^[ab]\//, "");

const sideOfHunkLine: Record<string, PatchSide> = { "-": "old", " ": "old", "+": "new" };

function splitSides(section: string) {
  const linesBySide: Record<PatchSide, string[]> = { header: [], old: [], new: [] };
  let isInsideHunk = false;
  const sides = section.split("\n").map((line) => {
    if (line.startsWith("@@ ")) isInsideHunk = true;
    const side = (isInsideHunk && sideOfHunkLine[line[0]!]) || "header";
    linesBySide[side].push(line);
    return side;
  });
  return { sides, linesBySide };
}

function decodeSection(section: string) {
  const { sides, linesBySide } = splitSides(section);
  const decode = (lines: string[]) => decodeFileText(Buffer.from(lines.join("\n"), "latin1"));
  const header = decode(linesBySide.header);
  const old = decode(linesBySide.old);
  const decodedLines: Record<PatchSide, string[]> = {
    header: header.text.split("\n"),
    old: old.text.split("\n"),
    new: decode(linesBySide.new).text.split("\n"),
  };
  const positions: Record<PatchSide, number> = { header: 0, old: 0, new: 0 };
  const path = decodedLines.header
    .filter((line) => /^(---|\+\+\+) /.test(line) && line.slice(4) !== "/dev/null")
    .map((line) => sidePath(line.slice(4)))
    .at(-1);
  return {
    text: sides.map((side) => decodedLines[side][positions[side]++]).join("\n"),
    latin1Path: old.format.encoding === "latin1" ? path : undefined,
  };
}

const wholeLinesWithinLimit = (bytes: Buffer) =>
  bytes.length > MAX_DECODED_PATCH_BYTES
    ? bytes.subarray(0, bytes.lastIndexOf("\n", MAX_DECODED_PATCH_BYTES) + 1)
    : bytes;

export function decodeReviewPatch(bytes: Buffer): ReviewPatch {
  const sections = wholeLinesWithinLimit(bytes)
    .toString("latin1")
    .split(/^(?=diff --git )/m)
    .map(decodeSection);
  return {
    patch: sections.map(({ text }) => text).join(""),
    latin1Paths: sections.flatMap(({ latin1Path }) => latin1Path ?? []),
  };
}
