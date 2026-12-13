import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
	plugins: [react(), tailwindcss()],
	root: "src/remote-page",
	base: "./",
	build: {
		rolldownOptions: {
			input: resolve(import.meta.dirname, "src/remote-page/remote.html"),
			output: {
				codeSplitting: {
					groups: [
						{ name: "react", test: /node_modules\/(react|react-dom|scheduler)\// },
						{ name: "heroui", test: /node_modules\/(@heroui|@react-aria|@react-stately|react-aria|react-aria-components|react-stately)\// },
					],
				},
			},
		},
		outDir: "../../dist",
		emptyOutDir: false,
		target: "safari17",
	},
	server: { fs: { allow: [resolve(import.meta.dirname, "..")] } },
});
