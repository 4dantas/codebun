import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { didCommandSucceed } from "../../../../src/adapters/process/process";
import { findInstalledExecutable } from "./server-catalog";

const withFakeRustup = (installedComponents: string[], check: (folder: string) => void) => {
  const folder = mkdtempSync(join(tmpdir(), "lsp-rustup-"));
  try {
    const rustup = join(folder, "rustup");
    const known = installedComponents.map((name) => `"${name}"`).join(" ");
    writeFileSync(rustup, `#!/bin/sh\nfor name in ${known}; do [ "$2" = "$name" ] && exit 0; done\nexit 1\n`);
    chmodSync(rustup, 0o755);
    symlinkSync(rustup, join(folder, "rust-analyzer"));
    check(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

test("a rustup proxy whose component is missing does not count as installed", () => {
  withFakeRustup([], (folder) => {
    const proxy = join(folder, "rust-analyzer");
    const previousHome = process.env.HOME;
    process.env.HOME = folder;
    try {
      expect(findInstalledExecutable("rust-analyzer", { which: () => proxy, didCommandSucceed })).toBeUndefined();
    } finally {
      process.env.HOME = previousHome;
    }
  });
});

test("a rustup proxy whose component is installed counts as installed", () => {
  withFakeRustup(["rust-analyzer"], (folder) => {
    const proxy = join(folder, "rust-analyzer");
    expect(findInstalledExecutable("rust-analyzer", { which: () => proxy, didCommandSucceed })).toBe(proxy);
  });
});
