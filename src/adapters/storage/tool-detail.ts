export const TOOL_DETAIL_LIMIT = 1024;
export const TOOL_DETAIL_SUFFIX = "\n[… truncated]";

export function trimToolDetail(detail: string | undefined) {
  if (!detail || detail.length <= TOOL_DETAIL_LIMIT) return detail;
  const end = TOOL_DETAIL_LIMIT - TOOL_DETAIL_SUFFIX.length;
  const splitsSurrogate = /[\uD800-\uDBFF]/.test(detail[end - 1]!);
  return detail.slice(0, splitsSurrogate ? end - 1 : end) + TOOL_DETAIL_SUFFIX;
}
