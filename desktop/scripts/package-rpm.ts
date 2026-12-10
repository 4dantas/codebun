import { chmod, copyFile, cp, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { app, defaultBuild } from "./bundle";
import {
	cbunEntry,
	linuxEntry,
	windowClass,
	workspaceMime,
	workspaceMimeXml,
} from "./linux-entry";

export const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256, 512] as const;

export interface PackageRpmOptions {
	buildDir?: string;
	outDir?: string;
	brandDir?: string;
	arch?: "x64" | "arm64";
	releaseDate?: string;
	specOnly?: boolean;
	rpmbuild?: string | null;
}

export interface StagedRpm {
	topDir: string;
	stageRoot: string;
	specPath: string;
	rpmArch: "x86_64" | "aarch64";
	version: string;
}

const exists = (path: string) => Bun.file(path).exists();

export function buildLauncher(): string {
	return linuxEntry("/opt/codebun");
}

export function buildDesktopEntry(): string {
	return `[Desktop Entry]
Version=1.0
Type=Application
Name=${app.name}
Comment=${app.description}
Exec=/usr/bin/codebun %F
Icon=codebun
Terminal=false
StartupWMClass=${windowClass}
Categories=Development;IDE;
MimeType=${workspaceMime};
`;
}

export function buildMetainfo(
	version = app.version,
	releaseDate = "2026-01-01",
): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>${app.identifier}</id>
  <name>${app.name}</name>
  <summary>${app.description}</summary>
  <metadata_license>CC0-1.0</metadata_license>
  <project_license>Proprietary</project_license>
  <developer id="dev.codebun">
    <name>${app.name}</name>
  </developer>
  <description>
    <p>Coordinate native Codex, Claude Code and Antigravity agents in one fast desktop workspace with isolated Git worktrees, multi-agent orchestration, integrated files and terminals, and local voice.</p>
  </description>
  <launchable type="desktop-id">codebun.desktop</launchable>
  <provides>
    <binary>codebun</binary>
  </provides>
  <categories>
    <category>Development</category>
    <category>IDE</category>
  </categories>
  <content_rating type="oars-1.1" />
  <releases>
    <release version="${version}" date="${releaseDate}" />
  </releases>
</component>
`;
}

export function buildSpec({
	version = app.version,
	rpmArch = "x86_64",
	stageRoot,
}: {
	version?: string;
	rpmArch?: "x86_64" | "aarch64";
	stageRoot: string;
}): string {
	if (/["`$\n]/.test(stageRoot))
		throw new Error(
			`O caminho ${stageRoot} tem caracteres que o arquivo .spec não aceita.`,
		);
	return `%global debug_package %{nil}
%global _build_id_links none
%global __strip /bin/true

Name:           codebun
Version:        ${version}
Release:        1%{?dist}
Summary:        ${app.description}
License:        Proprietary
URL:            https://codebun.dev
BuildArch:      ${rpmArch}
AutoReqProv:    no
Requires:       libxcb, libxkbcommon-x11, fontconfig, freetype, vulkan-loader, libnotify

%description
Coordinate native Codex, Claude Code and Antigravity agents in one fast
desktop workspace with isolated Git worktrees, multi-agent orchestration,
integrated files and terminals, and local voice.

%prep

%build

%install
rm -rf "%{buildroot}"
mkdir -p "%{buildroot}"
cp -a "${stageRoot}/." "%{buildroot}/"

%files
/opt/codebun
%attr(0755, root, root) /usr/bin/codebun
%attr(0755, root, root) /usr/bin/cbun
/usr/share/applications/codebun.desktop
/usr/share/mime/packages/codebun.xml
/usr/share/icons/hicolor/*/apps/codebun.png
/usr/share/metainfo/${app.identifier}.metainfo.xml

%post
update-mime-database /usr/share/mime >/dev/null 2>&1 || :
update-desktop-database /usr/share/applications >/dev/null 2>&1 || :

%postun
update-mime-database /usr/share/mime >/dev/null 2>&1 || :
update-desktop-database /usr/share/applications >/dev/null 2>&1 || :
`;
}

function resolvePaths(options: PackageRpmOptions = {}) {
	const arch = options.arch ?? (process.arch === "arm64" ? "arm64" : "x64");
	const rpmArch: "x86_64" | "aarch64" = arch === "arm64" ? "aarch64" : "x86_64";
	const buildDirectory = resolve(options.buildDir || defaultBuild);
	const outDir = resolve(
		options.outDir || join(dirname(buildDirectory), "rpm"),
	);
	const brandDir = resolve(
		options.brandDir || join(import.meta.dirname, "../../assets/brand/png"),
	);
	return { rpmArch, outDir, brandDir, buildDirectory };
}

const hasApp = async (buildDirectory: string) =>
	(await exists(join(buildDirectory, "bin/bun"))) &&
	(await exists(join(buildDirectory, "Resources/app/bun/native.js")));

export async function stageRpm(
	options: PackageRpmOptions = {},
): Promise<StagedRpm> {
	const { rpmArch, outDir, brandDir, buildDirectory } = resolvePaths(options);
	if (!(await hasApp(buildDirectory)))
		throw new Error(
			`Nenhum build do ${app.name} em ${buildDirectory}. Rode bun run desktop:build antes de empacotar.`,
		);
	const iconSource = (size: number) =>
		join(brandDir, `codebun-icon-grafite-${size}.png`);
	for (const size of ICON_SIZES)
		if (!(await exists(iconSource(size))))
			throw new Error(
				`Falta ${iconSource(size)}. Execute bun scripts/brand.ts na raiz.`,
			);

	const stageRoot = join(outDir, "STAGE");
	const specPath = join(outDir, "SPECS/codebun.spec");
	await rm(outDir, { recursive: true, force: true });
	for (const folder of [
		"BUILD",
		"BUILDROOT",
		"RPMS",
		"SOURCES",
		"SPECS",
		"SRPMS",
		"STAGE/opt/codebun",
		"STAGE/usr/bin",
		"STAGE/usr/share/applications",
		"STAGE/usr/share/metainfo",
	])
		await mkdir(join(outDir, folder), { recursive: true });

	const targetApp = join(stageRoot, "opt/codebun");
	await cp(buildDirectory, targetApp, {
		recursive: true,
		verbatimSymlinks: true,
	});
	const mime = join(stageRoot, "usr/share/mime/packages/codebun.xml");
	await mkdir(join(mime, ".."), { recursive: true });
	await Bun.write(mime, workspaceMimeXml);

	const launcherPath = join(stageRoot, "usr/bin/codebun");
	await Bun.write(launcherPath, buildLauncher());
	await chmod(launcherPath, 0o755);
	const cbunPath = join(stageRoot, "usr/bin/cbun");
	await Bun.write(cbunPath, cbunEntry("/usr/bin/codebun"));
	await chmod(cbunPath, 0o755);

	await Bun.write(
		join(stageRoot, "usr/share/applications/codebun.desktop"),
		buildDesktopEntry(),
	);

	for (const size of ICON_SIZES) {
		const destination = join(
			stageRoot,
			`usr/share/icons/hicolor/${size}x${size}/apps/codebun.png`,
		);
		await mkdir(join(destination, ".."), { recursive: true });
		await copyFile(iconSource(size), destination);
	}

	await Bun.write(
		join(stageRoot, `usr/share/metainfo/${app.identifier}.metainfo.xml`),
		buildMetainfo(app.version, options.releaseDate),
	);

	await Bun.write(
		specPath,
		buildSpec({
			version: app.version,
			rpmArch,
			stageRoot,
		}),
	);

	return {
		topDir: outDir,
		stageRoot,
		specPath,
		rpmArch,
		version: app.version,
	};
}

export async function packageRpm(
	options: PackageRpmOptions = {},
): Promise<StagedRpm & { rpmPath?: string }> {
	const rpmbuild =
		options.rpmbuild !== undefined ? options.rpmbuild : Bun.which("rpmbuild");
	const { buildDirectory } = resolvePaths(options);
	const hasBuild = await hasApp(buildDirectory);

	if (!options.specOnly && !rpmbuild && !hasBuild) {
		throw new Error(
			"rpmbuild não encontrado. Instale o pacote rpm-build (sudo dnf install rpm-build) e rode bun run desktop:build antes de empacotar.",
		);
	}

	const staged = await stageRpm(options);
	if (options.specOnly) return staged;

	if (!rpmbuild) {
		throw new Error(
			`rpmbuild não encontrado (spec gerado em ${staged.specPath}). Instale o pacote rpm-build com: sudo dnf install rpm-build`,
		);
	}

	const rpmbuildProcess = Bun.spawn(
		[rpmbuild, "-bb", "--define", `_topdir ${staged.topDir}`, staged.specPath],
		{
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(rpmbuildProcess.stdout).text(),
		new Response(rpmbuildProcess.stderr).text(),
		rpmbuildProcess.exited,
	]);
	if (code !== 0) {
		throw new Error(
			`rpmbuild falhou (código ${code}): ${(stderr || stdout).trim()}`,
		);
	}

	const rpmsDir = join(staged.topDir, "RPMS", staged.rpmArch);
	const built = (await readdir(rpmsDir).catch(() => [])).find((name) =>
		name.endsWith(".rpm"),
	);
	return {
		...staged,
		rpmPath: built ? join(rpmsDir, built) : undefined,
	};
}

if (import.meta.main) {
	if (process.platform !== "linux")
		throw new Error("O empacotamento RPM é só para Linux.");
	const option = (name: string) =>
		process.argv
			.find((arg) => arg.startsWith(`--${name}=`))
			?.slice(name.length + 3);
	const specOnly = process.argv.includes("--spec-only");
	const packaged = await packageRpm({
		buildDir: option("build"),
		outDir: option("out"),
		specOnly,
	});
	if (specOnly) {
		console.log(`Spec RPM gerado em ${packaged.specPath}`);
	} else {
		console.log(`Pacote RPM gerado em ${packaged.rpmPath ?? packaged.topDir}`);
	}
}
