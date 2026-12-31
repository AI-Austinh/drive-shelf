import esbuild from "esbuild";
import fs from "node:fs";
const notice = fs.readFileSync("THIRD-PARTY-NOTICES.md", "utf8").trim();
await esbuild.build({
  entryPoints: ["src/main.ts"], bundle: true, outfile: "main.js", format: "cjs", target: "es2021",
  platform: "browser", external: ["obsidian"], loader: { ".gs": "text" }, charset: "utf8", legalComments: "inline",
  banner: { js: `/* drive-shelf. Source: src/.\n${notice}\n*/` },
});
