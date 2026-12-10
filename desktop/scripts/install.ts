import {
	copyFile,
	chmod,
	cp,
	mkdir,
	readlink,
	readdir,
	rename,
	rm,
	rmdir,
	symlink,
	utimes,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { app as config, defaultBuild } from "./bundle";
import {
	cbunEntry,
	linuxEntry,
	windowClass,
	workspaceMime,
	workspaceMimeXml,
} from "./linux-entry";

const option = (name: string) =>
	process.argv
		.find((argument) => argument.startsWith(`--${name}=`))
		?.slice(name.length + 3);
const prefix = resolve(option("prefix") || join(homedir(), ".local"));
const share = join(prefix, "share");
const app = join(share, "codebun/desktop");
const launcher = join(app, "codebun");
const cbunLauncher = join(app, "cbun");
const cbun = join(prefix, "bin/cbun");
const entry = join(share, "applications/codebun.desktop");
const mime = join(share, "mime/packages/codebun.xml");
const hicolor = join(share, "icons/hicolor");
const sizes = [16, 24, 32, 48, 64, 128, 256, 512];
const icon = (size: number) =>
	join(hicolor, `${size}x${size}/apps/codebun.png`);
const exists = (path: string) => Bun.file(path).exists();
const ownsCbun = async () =>
	(await readlink(cbun).catch(() => undefined)) === cbunLauncher;

async function refreshAssociations() {
	for (const [command, args] of [
		["update-mime-database", [join(share, "mime")]],
		["update-desktop-database", [dirname(entry)]],
	] as const)
		if (Bun.which(command))
			await Bun.spawn([command, ...args], {
				stdout: "ignore",
				stderr: "ignore",
			}).exited;
}

if (process.platform !== "linux")
	throw new Error("Este instalador é só para Linux.");

if (process.argv.includes("--uninstall")) {
	const leftovers = (await readdir(dirname(app)).catch(() => []))
		.filter((name) => /^desktop\..+\.(tmp|old)$/.test(name))
		.map((name) => join(dirname(app), name));
	const installed = [app, ...leftovers, entry, mime, ...sizes.map(icon)];
	if (await ownsCbun()) installed.push(cbun);
	for (const path of installed)
		await rm(path, { recursive: true, force: true });
	await refreshAssociations();
	for (const path of installed)
		for (
			let folder = dirname(path);
			folder.startsWith(prefix + "/");
			folder = dirname(folder)
		)
			if (
				!(await rmdir(folder).then(
					() => true,
					() => false,
				))
			)
				break;
	console.log(`CodeBun Desktop removido de ${prefix}`);
	process.exit(0);
}

const buildDirectory = resolve(option("build") || defaultBuild);
for (const file of [
	"bin/bun",
	"Resources/app/bun/native.js",
	"Resources/app/native/codebun-ui",
])
	if (!(await exists(join(buildDirectory, file))))
		throw new Error(
			`Falta ${join(buildDirectory, file)}. Rode bun run desktop:build antes de instalar.`,
		);

const brand = join(import.meta.dirname, "../../assets/brand/png");
const source = (size: number) =>
	join(brand, `codebun-icon-grafite-${size}.png`);
for (const size of sizes)
	if (!(await exists(source(size))))
		throw new Error(
			`Falta ${source(size)}. Execute bun scripts/brand.ts na raiz.`,
		);

if (/["`$\\%\n]/.test(launcher))
	throw new Error(
		`O caminho ${launcher} tem caracteres que uma entrada .desktop não aceita.`,
	);

async function replaceFile(
	destination: string,
	write: (staged: string) => Promise<unknown>,
) {
	const staged = `${destination}.${randomUUID()}.tmp`;
	await mkdir(dirname(destination), { recursive: true });
	try {
		await write(staged);
		await rename(staged, destination);
	} finally {
		await rm(staged, { force: true });
	}
}

const staged = `${app}.${randomUUID()}.tmp`;
const old = `${app}.${randomUUID()}.old`;
await mkdir(dirname(app), { recursive: true });
try {
	await cp(buildDirectory, staged, { recursive: true, verbatimSymlinks: true });
	await Bun.write(join(staged, "codebun"), linuxEntry(app));
	await chmod(join(staged, "codebun"), 0o755);
	await Bun.write(join(staged, "cbun"), cbunEntry('"' + launcher + '"'));
	await chmod(join(staged, "cbun"), 0o755);
	const hadPreviousInstall = await rename(app, old).then(
		() => true,
		() => false,
	);
	await rename(staged, app).catch(async (error) => {
		if (hadPreviousInstall) await rename(old, app);
		throw error;
	});
} finally {
	await rm(staged, { recursive: true, force: true });
	await rm(old, { recursive: true, force: true });
}

for (const size of sizes)
	await replaceFile(icon(size), (stagedPath) =>
		copyFile(source(size), stagedPath),
	);
await utimes(hicolor, new Date(), new Date());

await replaceFile(entry, (stagedPath) =>
	Bun.write(
		stagedPath,
		`[Desktop Entry]
Version=1.0
Type=Application
Name=${config.name}
Comment=${config.description}
Exec="${launcher}" %F
Icon=codebun
Terminal=false
StartupWMClass=${windowClass}
Categories=Development;IDE;
MimeType=${workspaceMime};
`,
	),
);
await replaceFile(mime, (stagedPath) =>
	Bun.write(stagedPath, workspaceMimeXml),
);
await refreshAssociations();

await mkdir(dirname(cbun), { recursive: true });
try {
	await symlink(cbunLauncher, cbun);
} catch (error) {
	if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
}

console.log(`CodeBun Desktop instalado em ${app}`);
console.log(`Entrada de menu: ${entry}`);
if (await ownsCbun()) console.log(`Comando do terminal: ${cbun}`);
else console.warn(`O caminho ${cbun} já está em uso.`);
