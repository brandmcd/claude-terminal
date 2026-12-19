// app/build.ts — build the chat SPA with content-hashed asset filenames + a version
// stamp, then generate public/app/index.html pointing at the hashed files.
//
// Why: PWAs go stale because a fixed asset URL (main.js) sits in an HTTP/browser cache.
// Content-hashing means every deploy yields a NEW url (main-<hash>.js) that no cache has,
// while index.html is served no-store so it always points at the current hash. That alone
// makes "just rebuild" ship an update to any fresh load. For already-open tabs / installed
// PWAs, the client polls /app/api/version (this build id) and offers a reload. Structure
// copied from FTA-Buddy's version-poll + reload-toast, minus its cache-first service worker
// (we deliberately don't precache the shell, so there's nothing to go stale).
import { join, basename } from "path";
import { mkdirSync, readFileSync, writeFileSync } from "fs";

const APP = import.meta.dir; // app/
const OUT = join(APP, "..", "public", "app");
const ASSETS = join(OUT, "assets");

// Keep immutable bundles: open tabs and service-worker clients may still request
// the previous build while a new shell is being published.
mkdirSync(ASSETS, { recursive: true });

// KaTeX stylesheet + fonts for math rendering. Copied on every build to match
// the installed dependency; served static and referenced by index.html. The CSS points at fonts/
// with relative urls, so the fonts sit beside it under assets/katex/.
import { cpSync } from "fs";
const KATEX = join(APP, "..", "node_modules", "katex", "dist");
mkdirSync(join(ASSETS, "katex", "fonts"), { recursive: true });
cpSync(join(KATEX, "katex.min.css"), join(ASSETS, "katex", "katex.min.css"));
cpSync(join(KATEX, "fonts"), join(ASSETS, "katex", "fonts"), { recursive: true });

// The chat reader and Album share a versioned PDF.js module and worker.
const pdfDist = join(APP, "..", "node_modules", "pdfjs-dist");
const pdfAssets = join(ASSETS, "album-pdf-5.4.624");
mkdirSync(pdfAssets, { recursive: true });
cpSync(join(pdfDist, "build", "pdf.min.mjs"), join(pdfAssets, "pdf.js"));
cpSync(join(pdfDist, "build", "pdf.worker.min.mjs"), join(pdfAssets, "worker.js"));
cpSync(join(pdfDist, "LICENSE"), join(pdfAssets, "LICENSE"));

const res = await Bun.build({
  entrypoints: [join(APP, "main.tsx")],
  outdir: ASSETS,
  minify: true,
  target: "browser",
  external: ["/app/assets/album-pdf-5.4.624/pdf.js"],
  naming: "[name]-[hash].[ext]",
  splitting: true, // wrapped.tsx loads on demand, as its own chunk
});
if (!res.success) {
  for (const l of res.logs) console.error(l);
  process.exit(1);
}
const jsOut = res.outputs.find((o) => o.kind === "entry-point" && o.path.endsWith(".js"));
if (!jsOut) {
  console.error("build produced no .js output");
  process.exit(1);
}
const mainFile = basename(jsOut.path); // main-<hash>.js
const buildId = mainFile.replace(/^main-/, "").replace(/\.js$/, ""); // the content hash

// hash + emit the stylesheet the same way (it isn't part of the JS graph)
const css = readFileSync(join(APP, "styles.css"));
const cssHash = Bun.hash(css).toString(16).slice(0, 10);
const cssFile = `styles-${cssHash}.css`;
writeFileSync(join(ASSETS, cssFile), css);

// the version the running client polls; read fresh by /app/api/version, so a rebuild alone
// ships an update (no service restart needed)
writeFileSync(join(OUT, "version.txt"), buildId + "\n");

// generate the served index.html from the template, pointing at the hashed files
let html = readFileSync(join(APP, "index.html"), "utf8");
html = html.replaceAll("%MAIN%", `/app/assets/${mainFile}`).replaceAll("%STYLES%", `/app/assets/${cssFile}`);
writeFileSync(join(OUT, "index.html"), html);

console.log(`chat app built: ${mainFile} + ${cssFile}  (build=${buildId})`);
