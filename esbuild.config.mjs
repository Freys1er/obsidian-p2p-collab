import esbuild from "esbuild";
import fs from "fs";
import path from "path";
import process from "process";
import builtins from "builtin-modules";

const prod = process.argv[2] === "production";
const yjsMjs = path.resolve("node_modules/yjs/dist/yjs.mjs");
const alias = fs.existsSync(yjsMjs) ? { yjs: yjsMjs } : {};

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  alias,
  mainFields: ["module", "browser", "main"],
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtins,
  ],
  format: "cjs",
  target: "es2020",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
});

if (prod) {
  await context.rebuild();
  process.exit(0);
} else {
  await context.watch();
}
