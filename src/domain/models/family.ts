const variantSuffixes =
  /(?:[-_.](?:extra[-_.](?:high|low)|none|minimal|xlow|low|medium|high|xhigh|max|fast|thinking))+$/;
const numericVersion = /^\d+(?:\.\d+)*$/;
export const isNumericVersion = (value: string): boolean =>
  numericVersion.test(value);

function parseModelIdentity(modelId: string) {
  const modelWithoutVariants = modelId.toLowerCase().replace(variantSuffixes, "");
  const versions: string[] = [];
  const family = modelWithoutVariants
    .split(/[-_\s]+/)
    .filter((token) => {
      if (/^\d+(?:\.\d+)?b$/.test(token) || /^\d{8}$/.test(token)) return false;
      if (
        versions.length &&
        /^(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(token)
      )
        return false;
      const prefixedVersion = token.match(/^[kv](\d+(?:\.\d+)*)$/);
      let version = prefixedVersion?.[1] ?? token.replace(/^(\d+)p(\d+)$/, "$1.$2");
      if (modelWithoutVariants.startsWith("deepseek-") && /^v\d{2}$/.test(token))
        version = version[0] + "." + version.slice(1);
      if (!isNumericVersion(version)) return true;
      versions.push(version);
      return false;
    })
    .join("-")
    .replace(/\.+/g, "-");
  return { family, version: versions.join(".") };
}

export const modelFamily = (id: string): string => parseModelIdentity(id).family;
export const modelVersion = (id: string): string => parseModelIdentity(id).version;

export function compareVersions(leftVersion: string, rightVersion: string): number {
  if ((leftVersion && !isNumericVersion(leftVersion)) || (rightVersion && !isNumericVersion(rightVersion))) return 0;
  const left = leftVersion.split(".").map(Number),
    right = rightVersion.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] || 0) - (right[i] || 0);
    if (delta) return delta;
  }
  return 0;
}
