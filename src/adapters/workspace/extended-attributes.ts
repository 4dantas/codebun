const { dlopen, ptr } = require("bun:ffi");

const labelGivenToEveryNewFile = "security.selinux";
const maximumNameListBytes = 64 * 1024;

function openListxattr() {
  if (process.platform !== "linux") return;
  try {
    return dlopen("libc.so.6", { listxattr: { args: ["ptr", "ptr", "u64"], returns: "i64" } }).symbols.listxattr;
  } catch {
    return;
  }
}

const listxattr = openListxattr();

export function hasExtendedAttributes(path: string): boolean {
  if (!listxattr) return false;
  const names = Buffer.alloc(maximumNameListBytes);
  const length = Number(listxattr(ptr(Buffer.from(`${path}\0`)), ptr(names), names.length));
  return length > 0 && names.toString("utf8", 0, length).split("\0")
    .some((name) => name !== "" && name !== labelGivenToEveryNewFile);
}
