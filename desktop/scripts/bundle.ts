import { CODEBUN_VERSION } from "../../src/domain/version";
import { chmod, copyFile, cp, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const desktop = resolve(import.meta.dirname, "..");
export const nativeAssets = join(desktop, "native/assets");
export const defaultBuild = join(desktop, "build/CodeBun");

export const app = {
	name: "CodeBun",
	identifier: "dev.codebun.desktop",
	version: CODEBUN_VERSION,
	description:
		"Agentic IDE for native Codex, Claude Code and Antigravity agents",
};

export async function buildInterface(): Promise<string> {
	const build = Bun.spawn(
		[join(desktop, "native/scripts/build.sh"), "release"],
		{
			stdout: "inherit",
			stderr: "inherit",
		},
	);
	if (await build.exited)
		throw new Error("A compilação do codebun-ui (release) falhou.");
	return join(desktop, "native/.out/codebun-ui-release");
}

async function buildRemote(): Promise<string> {
	const build = Bun.spawn([process.execPath, "run", "remote:build"], {
		cwd: desktop,
		stdout: "inherit",
		stderr: "inherit",
	});
	if (await build.exited)
		throw new Error("O build da página remota (bun run remote:build) falhou.");
	return join(desktop, "dist");
}

export async function bundleHost(outdir: string) {
	const jsoncEntry = join(
		desktop,
		"../node_modules/jsonc-parser/lib/esm/main.js",
	);
	const result = await Bun.build({
		entrypoints: ["native.ts", "bridge.ts", "storage-worker.ts"].map((file) =>
			join(desktop, "src/host", file),
		),
		target: "bun",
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
	if (!result.success)
		throw new AggregateError(result.logs, "O bundle do host nativo falhou.");
}

export async function bundleApp(
	out: string,
	options: {
		ui: string;
		remote: string;
		assets?: string;
		host?: (outdir: string) => Promise<void>;
	},
) {
	const staged = `${out}.tmp`;
	await rm(staged, { recursive: true, force: true });
	try {
		const bun = join(staged, "Resources/app/bun");
		const native = join(staged, "Resources/app/native");
		const remote = join(staged, "Resources/app/remote");
		for (const folder of [join(staged, "bin"), bun, native, remote])
			await mkdir(folder, { recursive: true });
		await copyFile(process.execPath, join(staged, "bin/bun"));
		await chmod(join(staged, "bin/bun"), 0o755);
		await Bun.write(
			join(staged, "Resources/version.json"),
			JSON.stringify({ ...app, channel: "stable" }, null, 2),
		);
		await (options.host ?? bundleHost)(bun);
		const pdfjs = join(desktop, "node_modules/pdfjs-dist");
		for (const folder of ["cmaps", "standard_fonts"])
			await cp(join(pdfjs, folder), join(bun, "pdf-data", folder), {
				recursive: true,
			});
		await copyFile(options.ui, join(native, "codebun-ui"));
		await chmod(join(native, "codebun-ui"), 0o755);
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
		await rm(out, { recursive: true, force: true });
		await rename(staged, out);
	} finally {
		await rm(staged, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const option = (name: string) =>
		process.argv
			.find((argument) => argument.startsWith(`--${name}=`))
			?.slice(name.length + 3);
	const out = resolve(option("out") ?? defaultBuild);
	const ui = option("ui") ? resolve(option("ui")!) : await buildInterface();
	await bundleApp(out, { ui, remote: await buildRemote() });
	console.log(`${app.name} montado em ${out}`);
}
