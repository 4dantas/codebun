import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CODEBUN_VERSION } from "../../src/domain/version";
import { linuxEntry } from "./linux-entry";

export const app = {
	name: "CodeBun",
	identifier: "dev.codebun.desktop",
	version: CODEBUN_VERSION,
	description:
		"Agentic IDE for native Codex, Claude Code and Antigravity agents",
};

export const bundleLayouts = {
	linux: {
		launcher: "codebun",
		runtime: "bin/bun",
		resources: "Resources",
		interfaceExecutable: "codebun-ui",
	},
	darwin: {
		launcher: "Contents/MacOS/CodeBun",
		runtime: "Contents/MacOS/bun",
		resources: "Contents/Resources",
		interfaceExecutable: "codebun-ui",
	},
	win32: {
		launcher: "CodeBun.cmd",
		runtime: "bin/bun.exe",
		resources: "Resources",
		interfaceExecutable: "codebun-ui.exe",
	},
};

export type BundlePlatform = keyof typeof bundleLayouts;

export function resolveBundlePlatform(
	platform: NodeJS.Platform,
): BundlePlatform {
	switch (platform) {
		case "linux":
		case "darwin":
		case "win32":
			return platform;
		default:
			throw new Error(`Sistema sem suporte para empacotamento: ${platform}.`);
	}
}

const macLauncher = `#!/bin/sh
launcher_dir=$(CDPATH= cd -P -- "$(/usr/bin/dirname "$0")" && pwd -P) || exit 1
exec "$launcher_dir/bun" "$launcher_dir/../Resources/app/bun/native.js" "$@"
`;

const windowsLauncher = [
	"@echo off",
	"setlocal EnableExtensions DisableDelayedExpansion",
	'if not defined CODEBUN_UI_BIN set "CODEBUN_UI_BIN=%~dp0Resources\\app\\native\\codebun-ui.exe"',
	'"%~dp0bin\\bun.exe" "%~dp0Resources\\app\\bun\\native.js" %*',
	"exit /b %errorlevel%",
	"",
].join("\r\n");

function buildMacInfoPlist() {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>${app.name}</string>
  <key>CFBundleIdentifier</key>
  <string>${app.identifier}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${app.name}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${app.version}</string>
  <key>CFBundleVersion</key>
  <string>${app.version}</string>
</dict>
</plist>
`;
}

export async function writeBundleLauncher(
	packageRoot: string,
	platform: BundlePlatform,
) {
	const launcher = {
		linux: linuxEntry(),
		darwin: macLauncher,
		win32: windowsLauncher,
	}[platform];
	await writeFile(
		join(packageRoot, bundleLayouts[platform].launcher),
		launcher,
		{
			mode: 0o755,
		},
	);
	if (platform === "darwin")
		await writeFile(
			join(packageRoot, "Contents/Info.plist"),
			buildMacInfoPlist(),
		);
}
