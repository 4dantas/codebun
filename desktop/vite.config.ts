import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
	plugins: [react(), tailwindcss()],
	root: "src/remote-page",
	base: "./",
	build: {
		rollupOptions: { input: resolve(__dirname, "src/remote-page/remote.html") },
		outDir: "../../dist",
		emptyOutDir: false,
		target: "safari17",
	},
	server: { fs: { allow: [resolve(__dirname, "..")] } },
});
