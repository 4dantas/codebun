export type ReadReviewGuide = (
  ...roots: (string | undefined)[]
) => Promise<string | undefined>;
