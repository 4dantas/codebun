import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReadReviewGuide } from "../../ports/review-guide";

const maxGuide = 20_000;

export const readReviewGuide: ReadReviewGuide = async (...roots) => {
  for (const root of new Set(roots.filter(Boolean) as string[]))
    for (const name of ["REVIEW.md", join(".codebun", "REVIEW.md")]) {
      const content = await readFile(join(root, name), "utf8").catch(() => undefined);
      if (content?.trim()) return content.slice(0, maxGuide);
    }
};
