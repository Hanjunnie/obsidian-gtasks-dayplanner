import esbuild from "esbuild";
import { readdirSync } from "fs";

const mode = process.argv[2];
if (mode === "test") {
	await esbuild.build({
		entryPoints: readdirSync("test").filter((f) => f.endsWith(".test.ts")).map((f) => "test/" + f),
		bundle: true,
		platform: "node",
		format: "esm",
		outdir: "test-dist",
		outExtension: { ".js": ".mjs" },
		target: "node20",
		logLevel: "warning",
	});
	process.exit(0);
}
const prod = mode === "production";
const ctx = await esbuild.context({
	entryPoints: ["src/main.ts"],
	bundle: true,
	external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
	format: "cjs",
	target: "es2020",
	logLevel: "info",
	sourcemap: prod ? false : "inline",
	treeShaking: true,
	outfile: "main.js",
});
if (prod) {
	await ctx.rebuild();
	process.exit(0);
} else {
	await ctx.watch();
}
