import {
	chmod,
	copyFile,
	cp,
	mkdir,
	mkdtemp,
	rename,
	rm,
	stat,
} from "node:fs/promises";
import {
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { assertMatchingVersions } from "../../scripts/release-version";
import {
	app,
	bundleLayouts,
	resolveBundlePlatform,
	type BundlePlatform,
	writeBundleLauncher,
} from "./bundle-platform";

export { app } from "./bundle-platform";

const desktop = resolve(import.meta.dirname, "..");
export const nativeAssets = join(desktop, "native/assets");
export const defaultBuild = join(desktop, "build/CodeBun");

async function runBuild(
	command: string[],
	cwd: string,
	failureMessage: string,
) {
	const build = Bun.spawn(command, {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
	});
	if (await build.exited) throw new Error(failureMessage);
}

export async function buildInterface(
	platform = resolveBundlePlatform(process.platform),
): Promise<string> {
	const nativeDirectory = join(desktop, "native");
	const failureMessage = "A compilação do codebun-ui (release) falhou.";
	if (platform === "linux") {
		await runBuild(
			[join(nativeDirectory, "scripts/build.sh"), "release"],
			desktop,
			failureMessage,
		);
		return join(nativeDirectory, ".out/codebun-ui-release");
	}
	const targetDirectory = join(nativeDirectory, "target");
	const features = platform === "win32" ? ["--features", "windows-launcher"] : [];
	await runBuild(
		["cargo", "build", "--release", "--locked", ...features, "--target-dir", targetDirectory],
		nativeDirectory,
		failureMessage,
	);
	return join(
		targetDirectory,
		"release",
		bundleLayouts[platform].interfaceExecutable,
	);
}

async function buildRemote(): Promise<string> {
	await runBuild(
		[process.execPath, "run", "remote:build"],
		desktop,
		"O build da página remota (bun run remote:build) falhou.",
	);
	return join(desktop, "dist");
}

export async function bundleHost(outdir: string) {
	const jsoncEntry = join(
		desktop,
		"../node_modules/jsonc-parser/lib/esm/main.js",
	);
	const hostBuild = await Bun.build({
		entrypoints: ["native.ts", "bridge.ts", "storage-worker.ts", "machines/ssh-worker.ts", "machines/ssh-directory-worker.ts", "machines/ssh-probe-worker.ts", "machines/ssh-browser-worker.ts", "machines/ssh-receipt-worker.ts", "machines/ssh-agents-worker.ts"].map((file) =>
			join(desktop, "src/host", file),
		),
		target: "bun",
		define: {
			"process.env.CODEBUN_ANALYTICS_URL": JSON.stringify(process.env.CODEBUN_ANALYTICS_URL ?? ""),
		},
		outdir,
		naming: "[name].[ext]",
		plugins: [
			{
				name: "jsonc-parser-esm",
				setup(build) {
					build.onResolve({ filter: /^jsonc-parser$/ }, () => ({
						path: jsoncEntry,
					}));
				},
			},
		],
	});
	if (!hostBuild.success)
		throw new AggregateError(hostBuild.logs, "O bundle do host nativo falhou.");
}

interface BundleAppOptions {
	ui: string;
	remote: string;
	runtime?: string;
	assets?: string;
	host?: (outdir: string) => Promise<void>;
	platform?: BundlePlatform;
}

async function copyExecutable(source: string, destination: string) {
	await copyFile(source, destination);
	await chmod(destination, 0o755);
}

async function writeBundleResources(
	resourcesDirectory: string,
	interfaceExecutable: string,
	options: BundleAppOptions,
) {
	const bun = join(resourcesDirectory, "app/bun");
	const native = join(resourcesDirectory, "app/native");
	const remote = join(resourcesDirectory, "app/remote");
	for (const folder of [bun, native, remote])
		await mkdir(folder, { recursive: true });
	await Bun.write(
		join(resourcesDirectory, "version.json"),
		JSON.stringify({ ...app, channel: "stable" }, null, 2),
	);
	await (options.host ?? bundleHost)(bun);
	const pdfjs = join(desktop, "node_modules/pdfjs-dist");
	for (const folder of ["cmaps", "standard_fonts"])
		await cp(join(pdfjs, folder), join(bun, "pdf-data", folder), {
			recursive: true,
		});
	await copyExecutable(options.ui, join(native, interfaceExecutable));
	await cp(options.assets ?? nativeAssets, join(native, "assets"), {
		recursive: true,
	});
	await copyFile(
		join(options.remote, "remote.html"),
		join(remote, "remote.html"),
	);
	await cp(join(options.remote, "assets"), join(remote, "assets"), {
		recursive: true,
	});
}

async function publishBundle(stagedPackage: string, packageRoot: string) {
	const previousPackage = `${stagedPackage}.old`;
	const hadPreviousPackage = await rename(packageRoot, previousPackage).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return false;
		},
	);
	try {
		await rename(stagedPackage, packageRoot);
	} catch (publishError) {
		if (hadPreviousPackage)
			await rename(previousPackage, packageRoot).catch((restoreError) => {
				throw new AggregateError(
					[publishError, restoreError],
					`Não foi possível restaurar o pacote anterior, salvo em ${previousPackage}.`,
				);
			});
		throw publishError;
	}
	if (hadPreviousPackage)
		await rm(previousPackage, { recursive: true, force: true }).catch((error) =>
			console.warn(`Não foi possível remover o pacote anterior em ${previousPackage}:`, error),
		);
}

export async function bundleApp(
	packageRoot: string,
	options: BundleAppOptions,
) {
	const platform = options.platform ?? resolveBundlePlatform(process.platform);
	const layout = bundleLayouts[platform];
	if (platform === "win32" && process.platform !== "win32" && !options.runtime)
		throw new Error("Informe o bun.exe para empacotar o CodeBun para Windows.");
	await mkdir(dirname(packageRoot), { recursive: true });
	const stagedPackage = await mkdtemp(join(dirname(packageRoot), ".codebun-"));
	try {
		const runtime = join(stagedPackage, layout.runtime);
		await mkdir(dirname(runtime), { recursive: true });
		await copyExecutable(options.runtime ?? process.execPath, runtime);
		if (platform === "win32")
			await copyExecutable(
				join(dirname(options.ui), "codebun-launcher.exe"),
				join(stagedPackage, "CodeBun.exe"),
			);
		await writeBundleResources(
			join(stagedPackage, layout.resources),
			layout.interfaceExecutable,
			options,
		);
		await writeBundleLauncher(stagedPackage, platform);
		await chmod(stagedPackage, 0o755);
		await publishBundle(stagedPackage, packageRoot);
	} finally {
		await rm(stagedPackage, { recursive: true, force: true });
	}
}

function readPathOption(name: "out" | "ui") {
	const flag = `--${name}`;
	const argument = process.argv
		.slice(2)
		.find((argument) => argument === flag || argument.startsWith(`${flag}=`));
	if (argument === undefined) return undefined;
	const path = argument.slice(flag.length + 1);
	if (!path) throw new Error(`Informe um caminho com ${flag}=.`);
	return resolve(path);
}

function resolvePackageRoot(platform: BundlePlatform) {
	const packageRoot =
		readPathOption("out") ??
		(platform === "darwin" ? `${defaultBuild}.app` : defaultBuild);
	const pathToDesktop = relative(packageRoot, desktop);
	if (!isAbsolute(pathToDesktop) && pathToDesktop.split(sep)[0] !== "..")
		throw new Error(
			`A raiz do pacote contém o projeto desktop: ${packageRoot}.`,
		);
	if (platform === "darwin" && extname(packageRoot) !== ".app")
		throw new Error(
			`A raiz do pacote macOS deve terminar em .app: ${packageRoot}.`,
		);
	return packageRoot;
}

if (import.meta.main) {
	const platform = resolveBundlePlatform(process.platform);
	const packageRoot = resolvePackageRoot(platform);
	await assertMatchingVersions(app.version);
	const interfaceExecutable =
		readPathOption("ui") ?? (await buildInterface(platform));
	if (!(await stat(interfaceExecutable)).isFile())
		throw new Error(
			`O executável de release não é um arquivo: ${interfaceExecutable}.`,
		);
	await bundleApp(packageRoot, {
		ui: interfaceExecutable,
		remote: await buildRemote(),
		platform,
	});
	console.log(`${app.name} montado em ${packageRoot}`);
}
