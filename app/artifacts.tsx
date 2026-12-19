import { mountPdf } from "./pdf-reader.js";
import { localPath, localMarkdown } from "./file-links";
// artifacts.tsx — a self-contained "artifacts" module for the /app chat surface, giving the
// assistant message the same treatment claude.ai does: plain markdown stays inline, fenced code
// gets a syntax-highlighted card with copy, and anything renderable (HTML, SVG, a React/JSX/TSX
// component, a DOM script, or a mermaid diagram) becomes an inline artifact card that opens a live
// preview in a SANDBOXED iframe.
//
// Self-contained on purpose: the only coupling to main.tsx is the small props contract on
// AssistantContent / ArtifactViewer at the bottom. All styles are injected from here (kept out of
// styles.css), matching the pattern used in voice.tsx. Nothing in this file edits or imports
// main.tsx internals — rewriteLocalRefs is re-implemented locally so the module owns its behaviour.
//
// SECURITY: preview iframes get sandbox="allow-scripts" and NEVER allow-same-origin, so artifact
// code cannot reach the parent origin, its cookies, or localStorage. The parent-side markdown path
// is unchanged from main.tsx (marked + the same local-ref rewrite), so it is no less safe than today.
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { marked, Marked } from "marked";
import { extractMath } from "./mathrender";
import hljs from "highlight.js/lib/common";

// Defensive: match main.tsx's marked config so the module renders identically if used on its own.
marked.setOptions({ gfm: true, breaks: true });

// #region types
export type ArtifactKind = "html" | "svg" | "react" | "js" | "mermaid" | "markdown" | "file";

export interface Artifact {
  id: string;          // stable-ish per message (index + content hash) so React keys/panels are stable
  kind: ArtifactKind;
  lang: string;        // the original fence info-string language token (lowercased)
  code: string;        // the raw fenced body
  title: string;       // detected title (html <title>/<h1>, component name) or a kind label
  // Set only for "markdown" artifacts, which come from a .md file opened out of the chat rather
  // than from a fence: the conversation whose download route serves the file, and the note's own
  // directory so refs inside it resolve next to the note instead of in the chat's cwd.
  convId?: string | null;
  baseDir?: string | null;
  // Set when the text lives in a file the Edit tab can save back to: the path as the server
  // resolved it, and the ETag it was read with, so a save can detect a change made in between.
  path?: string;
  etag?: string;
  edit?: boolean; // open straight into the Edit tab (a chat message sent to the editor)
  // Set only for "file" artifacts, a local file opened from a chat link: its download URL and how
  // the viewer shows it. "text" has the contents in code; "blob" is fetched by the viewer itself.
  url?: string;
  fileType?: "image" | "media" | "text" | "blob";
  fileError?: string;
  frag?: string; // URL fragment the link carried ("page=20"), passed on to the framed PDF
}

export type Segment =
  | { type: "markdown"; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "artifact"; artifact: Artifact };

export type ArtifactViewerMode = "panel" | "sheet";
// #endregion

// #region parsing
// A tiny content hash (djb2) for artifact ids — not cryptographic, just stable per body.
function shortHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const RE_JSX = /(?:return\s*\(?\s*<[A-Za-z]|=>\s*\(?\s*<[A-Za-z]|<[A-Za-z][^>]*>[\s\S]*<\/[A-Za-z])/;
const RE_REACT = /\bReactDOM\b|\bReact\b|from\s*['"]react|require\(\s*['"]react/;
const RE_COMPONENT = /export\s+default|function\s+[A-Z]\w*|const\s+[A-Z]\w*\s*=/;
const RE_DOM = /\bdocument\.|\bwindow\.|getContext\s*\(|requestAnimationFrame|new\s+Chart|\bd3\.|\bTHREE\.|<canvas/;

function looksReact(code: string): boolean {
  return RE_REACT.test(code) || (RE_JSX.test(code) && RE_COMPONENT.test(code));
}
function looksDom(code: string): boolean {
  return RE_DOM.test(code);
}

// Decide whether a fenced block is a previewable artifact and, if so, what kind. Returns null for a
// normal code block (bash, python, json, plain ts, etc.).
function classifyFence(info: string, code: string): ArtifactKind | null {
  const lang = (info.trim().split(/\s+/)[0] || "").toLowerCase();
  switch (lang) {
    case "html":
    case "htm":
      return "html";
    case "svg":
      return "svg";
    case "xml":
      return /<svg[\s>]/i.test(code) ? "svg" : null;
    case "jsx":
    case "tsx":
    case "react":
      return "react";
    case "js":
    case "javascript":
    case "mjs":
    case "ts":
    case "typescript":
      return looksReact(code) ? "react" : looksDom(code) && lang !== "ts" && lang !== "typescript" ? "js" : null;
    case "mermaid":
    case "mmd":
      return "mermaid";
    default:
      return null;
  }
}

function detectTitle(kind: ArtifactKind, code: string): string {
  if (kind === "html" || kind === "js") {
    const t = code.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (t?.[1]?.trim()) return t[1].trim();
    const h = code.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h?.[1]) return h[1].replace(/<[^>]+>/g, "").trim() || "HTML";
    return kind === "js" ? "Script" : "HTML";
  }
  if (kind === "svg") return "SVG";
  if (kind === "mermaid") return "Diagram";
  // react: name the default-exported / App component
  const m =
    code.match(/export\s+default\s+function\s+([A-Za-z_$][\w$]*)/) ||
    code.match(/function\s+([A-Z][\w$]*)\s*\(/) ||
    code.match(/(?:const|let|var)\s+([A-Z][\w$]*)\s*=/) ||
    code.match(/export\s+default\s+([A-Za-z_$][\w$]*)/);
  return m?.[1] ? `<${m[1]} />` : "React component";
}

// Split an assistant message into ordered segments. Line-based fence scanner (robust to blank lines
// and nested backticks inside a block, and tolerant of an unterminated fence while streaming).
export function parseAssistant(text: string): Segment[] {
  const src = text || "";
  const lines = src.split("\n");
  const segs: Segment[] = [];
  let md: string[] = [];
  const flushMd = () => {
    if (md.length) {
      const joined = md.join("\n");
      if (joined.trim() !== "") segs.push({ type: "markdown", text: joined });
    }
    md = [];
  };

  let i = 0;
  let artIndex = 0;
  const fenceOpen = /^(\s{0,3})(`{3,}|~{3,})(.*)$/;
  while (i < lines.length) {
    const m = lines[i].match(fenceOpen);
    if (m) {
      const marker = m[2];
      const info = m[3] || "";
      // collect until a matching closing fence (same char, >= length, nothing but whitespace after)
      const closeRe = new RegExp(`^\\s{0,3}${marker[0]}{${marker.length},}\\s*$`);
      const body: string[] = [];
      let j = i + 1;
      let closed = false;
      for (; j < lines.length; j++) {
        if (closeRe.test(lines[j])) { closed = true; break; }
        body.push(lines[j]);
      }
      const code = body.join("\n");
      flushMd();
      const kind = classifyFence(info, code);
      if (kind) {
        const lang = (info.trim().split(/\s+/)[0] || "").toLowerCase();
        segs.push({
          type: "artifact",
          artifact: { id: `a${artIndex++}-${shortHash(code)}`, kind, lang, code, title: detectTitle(kind, code) },
        });
      } else {
        segs.push({ type: "code", lang: (info.trim().split(/\s+/)[0] || "").toLowerCase(), code });
      }
      i = closed ? j + 1 : j; // skip past the closing fence, or to EOF if never closed
    } else {
      md.push(lines[i]);
      i++;
    }
  }
  flushMd();
  return segs;
}
// #endregion

// #region local-ref rewriting + file helpers
// Download URL for a local path Claude wrote, via the /app proxy route (mirrors main.tsx).
// `v` makes the URL unique per message. Chrome keeps every image a page has shown in an in-memory cache
// keyed by URL and reuses it without asking the server (Cache-Control/ETag never get a say), so a
// second message showing a file Claude overwrote at the same path displayed the old picture. The
// message's position in the thread is stable while it streams and differs from message to message.
export function downloadUrl(convId: string | null | undefined, path: string, v?: string | number): string {
  return `/app/api/download?id=${encodeURIComponent(convId || "")}&path=${encodeURIComponent(path)}${v != null && v !== "" ? `&v=${encodeURIComponent(String(v))}` : ""}`;
}

// Split a URL fragment off a local file link: "slides.pdf#page=20" names the file slides.pdf. Only a
// "#" that follows a file extension counts, so a "#" inside a file or folder name is left alone.
export function splitFrag(path: string): [string, string] {
  const m = /^(.*\.[A-Za-z0-9]+)#([^/]*)$/.exec(path);
  return m ? [m[1], m[2]] : [path, ""];
}

// True when an href points at a local file Claude produced (not a remote/anchor/data URL).
export function isLocalFileHref(href: string): boolean {
  return !/^(https?:|mailto:|tel:|#|data:|blob:|\/app\/api\/)/i.test(href);
}

// True when an href names a markdown file, which opens in the viewer instead of downloading.
export function isMarkdownHref(href: string): boolean {
  return /\.(md|markdown)(\?[^"]*)?$/i.test(href);
}

// Re-implemented locally (cannot import main.tsx). Same behaviour: local <img>/<a> point at the
// download route; remote/data/blob refs are left alone. Keeps the parent markdown path as safe as today.
// baseDir is set when rendering a .md file in the viewer: a relative ref inside a note means "next
// to the note", not "in the chat's cwd".
function rewriteLocalRefs(html: string, convId: string | null, v?: string | number, baseDir?: string | null): string {
  // marked percent-encodes a destination, and a note name is usually "Two Words.md"; the download
  // route wants the real path, so undo that before resolving.

  const abs = (p: string) => { const d = localPath(p); return baseDir && !/^[~/]/.test(d) ? baseDir.replace(/\/+$/, "") + "/" + d : d; };
  const dl = (p: string) => downloadUrl(convId, splitFrag(abs(p))[0], v);
  return html
    .replace(/<img([^>]*?)\ssrc="([^"]+)"([^>]*)>/g, (m, pre, src, post) =>
      /^(https?:|data:|blob:|\/app\/api\/)/i.test(src) ? `<img${pre} src="${src}"${post} loading="lazy">` : `<img${pre} src="${dl(src)}"${post} loading="lazy">`)
    .replace(/<a([^>]*?)\shref="([^"]+)"([^>]*)>/g, (m, pre, href, post) => {
      if (/^https?:/i.test(href)) return `<a${pre} href="${href}"${post} target="_blank" rel="noreferrer noopener">`; // external -> new tab, keep the chat open
      if (/^(mailto:|tel:|#|\/app\/api\/)/i.test(href)) return m; // mail/anchor/download handled elsewhere
      // A .md link opens in the in-app viewer (see Markdown's click handler). It keeps a real href
      // so a long-press still offers "download", but no `download`/`target` attribute: on iOS both
      // of those throw you out of the installed PWA into Files or Safari.
      if (isMarkdownHref(href)) return `<a${pre} href="${dl(href)}" data-md="${abs(href).replace(/"/g, "&quot;")}"${post}>`;
      // Any other local file opens in the viewer too, for the same reason: the download route is
      // inside the PWA's scope, so a new-tab link loads it in the app window with no way back.
      return `<a${pre} href="${dl(href)}" data-file="${abs(href).replace(/"/g, "&quot;")}"${post}>`;
    });
}

const EXT_ICON: Record<string, string> = {
  pdf: "📄", zip: "🗜", csv: "📊", xlsx: "📊", xls: "📊", json: "🧾", txt: "📄", md: "📝",
  png: "🖼", jpg: "🖼", jpeg: "🖼", gif: "🖼", svg: "🖼", mp4: "🎬", mov: "🎬", mp3: "🎵", wav: "🎵",
};
function extOf(name: string): string {
  const m = name.match(/\.([A-Za-z0-9]+)$/);
  return m ? m[1].toLowerCase() : "";
}
function fmtBytes(n?: number): string | null {
  if (n == null || !isFinite(n)) return null;
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

// A file card: a thumbnail (images) or type icon, the name and type, and a Download button. The
// body previews: images open in the full-screen viewer (onPreview), anything else opens in the
// artifact viewer when onOpen is given (a new tab inside the installed PWA has no way back), else in
// a new tab (the download route serves PDFs, text and images inline). href is the download URL.
const IMG_EXT = /^(png|jpe?g|gif|webp|svg|avif|bmp)$/;
export function FileCard({ href, name, size, onPreview, onOpen }: { href: string; name: string; size?: number; onPreview?: (src: string) => void; onOpen?: () => void }) {
  const ext = extOf(name);
  const isImg = IMG_EXT.test(ext);
  const icon = EXT_ICON[ext] || "📎";
  const sz = fmtBytes(size);
  return (
    <div className="ct-file-card">
      <a
        className="ct-file-open" href={href} target="_blank" rel="noreferrer" title={name}
        onClick={isImg && onPreview ? (e) => { e.preventDefault(); e.stopPropagation(); onPreview(href); } : !isImg && onOpen ? (e) => { e.preventDefault(); e.stopPropagation(); onOpen(); } : undefined}
      >
        {isImg ? <img className="ct-file-thumb" src={href} alt="" loading="lazy" /> : <span className="ct-file-ic" aria-hidden>{icon}</span>}
        <span className="ct-file-meta">
          <span className="ct-file-name">{name}</span>
          <span className="ct-file-sub">{ext ? ext.toUpperCase() : "FILE"}{sz ? ` · ${sz}` : ""}</span>
        </span>
      </a>
      <a className="ct-file-btn" href={href} download={name} title={`Download ${name}`}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12" /><path d="M7 11l5 5 5-5" /><path d="M5 21h14" /></svg>
        Download
      </a>
    </div>
  );
}

// Local files a reply links to ([name](path), not ![image](path) embeds and not web links), deduped
// in order. Each gets a FileCard under the message; the inline link stays in the prose.
const MD_LINK = /(^|[^!])\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^)\s>]+))(?:\s+"[^"]*")?\)/g;
function localFileLinks(md: string): string[] {
  const out: string[] = [];
  for (const m of localMarkdown(md).matchAll(MD_LINK)) {
    const href = m[3] || m[4];
    if (/^(https?:|mailto:|tel:|#|data:|blob:|\/app\/api\/|\/\/)/i.test(href)) continue;
    if (!/\.[A-Za-z0-9]{1,8}$/.test(splitFrag(localPath(href))[0])) continue; // a file has an extension; skips bare dirs and anchors
    if (!out.includes(href)) out.push(href);
  }
  return out;
}
// #endregion

// #region CodeBlock
function CopyButton({ text, className }: { text: string; className?: string }) {
  const [done, setDone] = useState(false);
  const onCopy = useCallback(async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
      }
      setDone(true); setTimeout(() => setDone(false), 1400);
    } catch { /* clipboard blocked — no-op */ }
  }, [text]);
  return (
    <button className={"ct-copy" + (className ? " " + className : "") + (done ? " done" : "")} onClick={onCopy} title="Copy">
      {done ? (
        <><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>Copied</>
      ) : (
        <><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>Copy</>
      )}
    </button>
  );
}

// Syntax-highlighted code card with a language header + copy. Highlighting via highlight.js common
// bundle; unknown languages fall back to auto-detect.
export function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const html = useMemo(() => {
    const language = (lang || "").toLowerCase();
    try {
      if (language && hljs.getLanguage(language)) return hljs.highlight(code, { language, ignoreIllegals: true }).value;
      return hljs.highlightAuto(code).value;
    } catch {
      // fall back to escaped plain text
      return code.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));
    }
  }, [code, lang]);
  return (
    <div className="ct-code">
      <div className="ct-code-head">
        <span className="ct-code-lang">{lang || "text"}</span>
        <CopyButton text={code} />
      </div>
      <pre className="hljs"><code dangerouslySetInnerHTML={{ __html: html }} /></pre>
    </div>
  );
}
// #endregion

// #region iframe document builders
// Escape a string that is being injected between <script>…</script> so a literal "</script>" in the
// content cannot terminate the tag early. (Only for injected JS/strings, not for full HTML docs.)
function escScriptClose(s: string): string {
  return s.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

const IFRAME_RESET = `*{box-sizing:border-box}html,body{margin:0}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#fff;color:#111;padding:0}#root{min-height:100vh}pre.__art_err{white-space:pre-wrap;word-break:break-word;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#b00020;background:#fff5f5;border:1px solid #ffd3d3;border-radius:8px;padding:12px;margin:14px}`;

const REACT_CDN = `<script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script><script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>`;

// Wrap a partial HTML fragment into a full document; pass full docs through untouched.
function htmlDoc(code: string): string {
  if (/^\s*<!doctype|^\s*<html[\s>]/i.test(code)) return code;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${IFRAME_RESET}</style></head><body>${code}</body></html>`;
}

function svgDoc(code: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${IFRAME_RESET}html,body{height:100%}body{display:flex;align-items:center;justify-content:center;padding:16px}svg{max-width:100%;max-height:100%;height:auto}</style></head><body>${code}</body></html>`;
}

// A DOM/canvas script: give it a #root + #app mount point and run it after load.
function jsDoc(code: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${IFRAME_RESET}</style></head><body><div id="root"></div><div id="app"></div><script>try{\n${escScriptClose(code)}\n}catch(e){document.body.innerHTML='<pre class="__art_err">'+String((e&&e.stack)||e).replace(/</g,'&lt;')+'</pre>';}<\/script></body></html>`;
}

function mermaidDoc(code: string): string {
  const json = escScriptClose(JSON.stringify(code));
  return `<!doctype html><html><head><meta charset="utf-8"><style>${IFRAME_RESET}html,body{height:100%}body{display:flex;align-items:center;justify-content:center;padding:16px}#root{max-width:100%}svg{max-width:100%;height:auto}</style></head><body><div id="root"></div><script type="module">import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';mermaid.initialize({startOnLoad:false});try{const {svg}=await mermaid.render('m',${json});document.getElementById('root').innerHTML=svg;}catch(e){document.body.innerHTML='<pre class="__art_err">'+String((e&&e.message)||e).replace(/</g,'&lt;')+'</pre>';}<\/script></body></html>`;
}

// @babel/standalone is loaded lazily from a CDN (script injection) rather than bundled: the app's
// build (app/build.ts) does not enable Bun code-splitting, so a bundled dynamic import would inline
// Babel (~2.3MB min) into the eager shell. The npm package stays installed for the pinned version +
// types; at runtime we fetch the matching build the first time a React artifact is opened, mirroring
// the way the preview iframe already pulls React from unpkg. Cached after the first load.
interface BabelStandalone {
  transform: (code: string, opts: Record<string, unknown>) => { code?: string | null };
}
const BABEL_CDN = "https://unpkg.com/@babel/standalone@8.0.4/babel.min.js";
let babelPromise: Promise<BabelStandalone> | null = null;
function loadBabel(): Promise<BabelStandalone> {
  if (babelPromise) return babelPromise;
  babelPromise = new Promise<BabelStandalone>((resolve, reject) => {
    const w = window as unknown as { Babel?: BabelStandalone };
    if (w.Babel) return resolve(w.Babel);
    const s = document.createElement("script");
    s.src = BABEL_CDN; s.async = true;
    s.onload = () => (w.Babel ? resolve(w.Babel) : reject(new Error("Babel failed to initialise")));
    s.onerror = () => { babelPromise = null; reject(new Error("Could not load the JSX transpiler (network blocked?)")); };
    document.head.appendChild(s);
  });
  return babelPromise;
}

// Transpile React/JSX/TSX to browser-runnable JS. Modules are converted to CommonJS so
// `import`/`export` are legal inside a classic <script>, and a tiny require() shim maps
// react/react-dom to the UMD globals.
async function reactDoc(code: string): Promise<string> {
  const Babel = await loadBabel();
  const out = Babel.transform(code, {
    filename: "artifact.tsx",
    // classic runtime => React.createElement against the UMD global (the React UMD build does not
    // expose the automatic jsx-runtime); commonjs => import/export are legal in a classic <script>.
    presets: [["react", { runtime: "classic" }], "typescript", ["env", { modules: "commonjs", targets: { chrome: "90" } }]],
  });
  const js = out.code || "";
  const body = escScriptClose(js);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${IFRAME_RESET}</style>${REACT_CDN}</head><body><div id="root"></div><script>
(function(){
  try{
    var module={exports:{}};var exports=module.exports;
    function require(m){
      if(m==='react')return window.React;
      if(m==='react-dom'||m==='react-dom/client')return window.ReactDOM;
      if(m==='react/jsx-runtime'||m==='react/jsx-dev-runtime')return window.React;
      throw new Error("Cannot import '"+m+"' in an artifact preview");
    }
${body}
    var Comp=(module.exports&&(module.exports.default||module.exports.App||module.exports.Main))||(typeof App!=='undefined'?App:null);
    if(!Comp)throw new Error('No default export or component named App was found to render.');
    var root=window.ReactDOM.createRoot(document.getElementById('root'));
    root.render(window.React.createElement(Comp));
  }catch(e){document.body.innerHTML='<pre class="__art_err">'+String((e&&e.stack)||e).replace(/</g,'&lt;')+'</pre>';}
})();
window.addEventListener('error',function(ev){var b=document.getElementById('root');if(b&&!b.hasChildNodes()){document.body.innerHTML='<pre class="__art_err">'+String(ev.message).replace(/</g,'&lt;')+'</pre>';}});
<\/script></body></html>`;
}

// #region note markdown (Obsidian flavour)
// A .md file opened in the viewer is a vault note, not a chat message, so it renders through its own
// marked instance and a small preprocessor. Four differences from the chat path:
//   breaks:false  notes are hard-wrapped at ~85 columns. breaks:true turned every wrapped line into
//                 a <br>, which on a phone shredded every paragraph into three-word ribbons.
//   frontmatter   the leading --- block is metadata. marked read the closing --- as a setext h2 and
//                 printed the YAML as a giant heading. It is stripped, not shown.
//   callouts      > [!note]- Title is Obsidian syntax. It came out as a blockquote starting with a
//                 literal "[!note]-"; it now becomes a <details> that opens and closes.
//   wikilinks     [[Note]] came out as literal brackets; it now becomes a link that opens the next
//                 note in the same viewer.
const noteMarked = new Marked({ gfm: true, breaks: false });

// Drop a leading YAML frontmatter block (type/updated/tags/...). Obsidian shows these as properties;
// here they are metadata the reader did not ask for, and rendering them is what broke the heading.
export function stripFrontmatter(src: string): string {
  const m = src.match(/^﻿?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  return m ? src.slice(m[0].length) : src;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
// A wikilink target without one of these is a note, and gets .md appended. An allowlist rather than
// "does it end in a dot and a few letters", because a note called "RB 2026-09-11 22.55.42" ends in
// exactly that shape and is still a note.
const FILE_EXT = /\.(md|markdown|png|jpe?g|gif|webp|svg|avif|bmp|pdf|mp4|mov|m4v|mp3|wav|m4a|csv|tsv|json|ya?ml|txt|zip|pptx?|docx?|xlsx?|canvas|base|excalidraw)$/i;

// [[Note]], [[Note|Alias]], [[Note#Heading]], ![[image.png]]. Emitted as ordinary markdown so the
// existing rewriteLocalRefs / data-md path handles the click. Angle-bracket destinations because a
// note name almost always contains spaces.
function wikiLinks(text: string): string {
  return text.replace(/(!?)\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]*))?\]\]/g, (_m, bang: string, target: string, alias?: string) => {
    const t = target.trim();
    const hash = t.indexOf("#");
    // A wikilink inside a table is written [[Note\|Alias]]; the escape belongs to the pipe, not the name.
    const pathPart = (hash >= 0 ? t.slice(0, hash) : t).trim().replace(/\\+$/, "");
    const heading = hash >= 0 ? t.slice(hash + 1).trim() : "";
    const label = (alias || "").trim() || (pathPart ? (heading ? pathPart + " › " + heading : pathPart) : heading);
    if (!pathPart) return label; // [[#Heading]] is a jump inside this note; no file to open
    const href = FILE_EXT.test(pathPart) ? pathPart : pathPart + ".md";
    if (bang && IMAGE_EXT.test(href)) return "![" + label + "](<" + href + ">)";
    return "[" + label + "](<" + href + ">)";
  });
}

// Inline code spans keep their brackets: `[[literal]]` in a note is usually being quoted, not linked.
function wikiLinksOutsideCode(line: string): string {
  return line.split(/(`[^`]*`)/).map((part) => (part.startsWith("`") ? part : wikiLinks(part))).join("");
}

// "ai-flag" -> "AI flag". Used when a callout has no title of its own.
function calloutLabel(type: string): string {
  return type.split("-").map((w) => (w.toLowerCase() === "ai" ? "AI" : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
}

const CALLOUT_HEAD = /^>[ \t]*\[!([A-Za-z0-9_-]+)\]([+-]?)[ \t]*(.*)$/;
const FENCE_OPEN = /^(\s{0,3})(`{3,}|~{3,})(.*)$/;

// One line-based pass over a note: fenced code is copied through untouched, callouts become
// <details> blocks (recursively, so a callout inside a callout still works) and everything else gets
// its wikilinks rewritten. Runs on the markdown source, not on marked's output, because with
// breaks:false the callout title and its first body line merge into one paragraph.
function transformNote(src: string): string {
  const lines = src.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const f = line.match(FENCE_OPEN);
    if (f) {
      const marker = f[2];
      const closeRe = new RegExp("^\\s{0,3}" + marker[0] + "{" + marker.length + ",}\\s*$");
      out.push(line);
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) { out.push(lines[i]); i++; }
      if (i < lines.length) { out.push(lines[i]); i++; }
      continue;
    }
    const c = line.match(CALLOUT_HEAD);
    if (c) {
      const body: string[] = [];
      let j = i + 1;
      for (; j < lines.length && /^>/.test(lines[j]); j++) body.push(lines[j].replace(/^>[ \t]?/, ""));
      const type = c[1].toLowerCase();
      const collapsed = c[2] === "-";
      const title = c[3].trim() || calloutLabel(c[1]);
      // A blank line after the opening tag ends the raw-HTML block, so the body is parsed as
      // markdown rather than passed through as HTML.
      out.push("<details class=\"cal cal-" + type + "\"" + (collapsed ? "" : " open") + ">");
      out.push("<summary>" + (noteMarked.parseInline(wikiLinks(title)) as string) + "</summary>");
      out.push("");
      out.push(transformNote(body.join("\n")));
      out.push("");
      out.push("</details>");
      out.push("");
      i = j;
      continue;
    }
    out.push(wikiLinksOutsideCode(line));
    i++;
  }
  return out.join("\n");
}

// Full note -> HTML. Shared by the in-app viewer and the standalone document.
export function renderNote(src: string): string {
  return noteMarked.parse(transformNote(stripFrontmatter(src || ""))) as string;
}
// #endregion

// Standalone document for a viewed .md file. The in-app preview renders markdown with the app's
// own styles; this is only what "open in a new tab" and a saved copy get.
function mdDoc(code: string): string {
  const body = renderNote(code);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${IFRAME_RESET}body{max-width:44rem;margin:0 auto;padding:24px 20px 60px;line-height:1.6}img{max-width:100%}pre{overflow-x:auto;background:#f6f6f4;padding:12px;border-radius:8px}code{font-family:ui-monospace,Menlo,Consolas,monospace}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:6px 9px}details.cal{border:1px solid #e2ded8;border-left:3px solid #9aa;border-radius:8px;padding:8px 12px;margin:0 0 14px;background:#fafaf8}details.cal>summary{font-weight:600;cursor:pointer}</style></head><body>${body}</body></html>`;
}

async function buildArtifactDoc(a: Artifact): Promise<string> {
  switch (a.kind) {
    case "html": return htmlDoc(a.code);
    case "svg": return svgDoc(a.code);
    case "js": return jsDoc(a.code);
    case "mermaid": return mermaidDoc(a.code);
    case "react": return reactDoc(a.code);
    case "markdown": return mdDoc(a.code);
    case "file": return "";
  }
}

const DOWNLOAD_EXT: Record<ArtifactKind, string> = { html: "html", svg: "svg", js: "js", mermaid: "mmd", react: "jsx", markdown: "md", file: "" };
// #endregion

// #region ArtifactCard
function KindIcon({ kind }: { kind: ArtifactKind }) {
  const common = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (kind === "svg") return (<svg {...common}><path d="M3 3h18v18H3z" /><path d="M8 12l2.5 3L16 8" /></svg>);
  if (kind === "react") return (<svg {...common}><circle cx="12" cy="12" r="1.6" /><ellipse cx="12" cy="12" rx="10" ry="4" /><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(60 12 12)" /><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(120 12 12)" /></svg>);
  if (kind === "mermaid") return (<svg {...common}><rect x="3" y="4" width="7" height="5" rx="1" /><rect x="14" y="15" width="7" height="5" rx="1" /><path d="M6.5 9v3.5A2.5 2.5 0 0 0 9 15h5.5" /></svg>);
  if (kind === "markdown") return (<svg {...common}><path d="M6 3h8l5 5v13H6z" /><path d="M14 3v5h5" /><path d="M9 13h6" /><path d="M9 17h4" /></svg>);
  // html / js
  return (<svg {...common}><path d="M8 3L3 12l5 9" /><path d="M16 3l5 9-5 9" /></svg>);
}

const KIND_LABEL: Record<ArtifactKind, string> = { html: "HTML", svg: "SVG", react: "React", js: "Script", mermaid: "Diagram", markdown: "Markdown", file: "File" };

// Compact inline card. Tap "Open" (or the card) to launch the viewer.
export function ArtifactCard({ artifact, onOpen }: { artifact: Artifact; onOpen: (a: Artifact) => void }) {
  return (
    <button className="ct-art-card" onClick={() => onOpen(artifact)} title={`Open ${artifact.title}`}>
      <span className="ct-art-thumb" aria-hidden><KindIcon kind={artifact.kind} /></span>
      <span className="ct-art-meta">
        <span className="ct-art-title">{artifact.title}</span>
        <span className="ct-art-kind">{KIND_LABEL[artifact.kind]} · click to open</span>
      </span>
      <span className="ct-art-open">Open<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M7 17L17 7" /><path d="M8 7h9v9" /></svg></span>
    </button>
  );
}
// #endregion

// #region ArtifactViewer
type Tab = "preview" | "source" | "edit";

// A chat message opened in the editor. The id hashes the text, so reopening the same message brings
// back the draft kept in localStorage.
export function noteFromText(text: string, convId: string | null): Artifact {
  return { id: `note-${shortHash(text)}`, kind: "markdown", lang: "markdown", code: text, title: "Note", convId, baseDir: null, edit: true };
}

// The live renderer. Works as an embedded right-hand panel (mode="panel", fills its container) or as
// a full-screen sheet (mode="sheet"). main.tsx chooses which based on viewport width.
export function ArtifactViewer({ artifact, mode, onClose, onBack, onOpen }: { artifact: Artifact; mode: ArtifactViewerMode; onClose: () => void; onBack?: () => void; onOpen?: (a: Artifact) => void }) {
  const [tab, setTab] = useState<Tab>(artifact.edit ? "edit" : "preview");
  // The Edit tab's text; Preview, Source, Copy and Download all read it, so they show the edits.
  // A file-backed note saves to disk. Anything else keeps its draft in localStorage until it
  // matches the original again. main.tsx keys the viewer by artifact id, so this resets per artifact.
  const draftKey = artifact.path ? null : `ct-note-${artifact.id}`;
  const [draft, setDraft] = useState<string>(() => (draftKey && localStorage.getItem(draftKey)) ?? artifact.code);
  const [savedText, setSavedText] = useState(artifact.code);
  const [etag, setEtag] = useState(artifact.etag || "");
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const dirty = !!artifact.path && draft !== savedText;
  const shown = useMemo<Artifact>(() => (draft === artifact.code ? artifact : { ...artifact, code: draft }), [artifact, draft]);
  useEffect(() => {
    if (!draftKey) return;
    try { if (draft === artifact.code) localStorage.removeItem(draftKey); else localStorage.setItem(draftKey, draft); } catch { /* storage full or blocked */ }
  }, [draftKey, draft, artifact.code]);
  const [doc, setDoc] = useState<string>("");
  const [err, setErr] = useState<string | null>(null);
  const [building, setBuilding] = useState(true);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (tab === "edit" || shown.kind === "file") return; // no rebuild per keystroke; a file has its own body
    let live = true;
    setBuilding(true); setErr(null);
    buildArtifactDoc(shown)
      .then((d) => { if (live) { setDoc(d); setBuilding(false); } })
      .catch((e: unknown) => { if (live) { setErr(e instanceof Error ? e.message : String(e)); setBuilding(false); } });
    return () => { live = false; };
  }, [shown.id, shown.code, shown.kind, tab === "edit"]);
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; }, [artifact.id]); // a note opened from a link starts at its top

  const save = useCallback(async (force = false): Promise<void> => {
    if (!artifact.path) return;
    setSaving(true); setSaveMsg(null);
    try {
      const r = await fetch("/app/api/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: artifact.convId || "", path: artifact.path, content: draft, etag, force }) });
      const j = (await r.json().catch(() => ({}))) as { etag?: string; error?: string };
      if (r.status === 409 && !force) {
        if (window.confirm("This file changed on disk after you opened it. Overwrite it with your version?")) return save(true);
        setSaveMsg("Not saved: changed on disk");
        return;
      }
      if (!r.ok) { setSaveMsg("Not saved: " + (j.error || `HTTP ${r.status}`)); return; }
      setEtag(j.etag || ""); setSavedText(draft); setSaveMsg("Saved");
    } catch (e: unknown) {
      setSaveMsg("Not saved: " + (e instanceof Error ? e.message : String(e)));
    } finally { setSaving(false); }
  }, [artifact.path, artifact.convId, draft, etag]);

  // Leaving a file with unsaved edits asks first; the draft is not kept anywhere else.
  const guard = useCallback((fn: () => void) => () => { if (!dirty || window.confirm("Discard unsaved changes?")) fn(); }, [dirty]);

  // Esc closes the full-screen sheet.
  useEffect(() => {
    if (mode !== "sheet") return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") guard(onBack || onClose)(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, onClose, onBack, guard]);

  const download = useCallback(() => {
    const blob = new Blob([draft], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `${(artifact.title || "artifact").replace(/[^\w.-]+/g, "_").slice(0, 40) || "artifact"}.${DOWNLOAD_EXT[artifact.kind]}`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }, [artifact, draft]);

  const onEditKey = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (artifact.path) void save(); else download(); }
  }, [artifact.path, save, download]);

  const openInTab = useCallback(() => {
    if (artifact.url) { window.open(artifact.url, "_blank", "noopener"); return; }
    if (!doc) return;
    const blob = new Blob([doc], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }, [doc, artifact.url]);
  const isFile = artifact.kind === "file";
  // On a phone the viewer covers the chat, and an installed PWA draws no browser chrome, so the
  // sheet always gets a back arrow. With no earlier note in the trail it returns to the chat.
  const back = onBack || (mode === "sheet" ? onClose : undefined);

  return (
    <div className={"ct-av ct-av-" + mode}>
      <div className={"ct-av-head" + (isFile ? " ct-av-head-file" : "")}>
        {/* A note that links to another note replaces what is on screen, and an installed PWA draws
            no browser chrome, so without this there is no way back to the note or chat you came from. */}
        {back && (
          <button className="ct-av-back" onClick={guard(back)} title="Back" aria-label="Back">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M15 5l-7 7 7 7" /></svg>
          </button>
        )}
        {!isFile && <div className="ct-av-tabs">
          <button className={"ct-av-tab" + (tab === "preview" ? " on" : "")} onClick={() => setTab("preview")}>Preview</button>
          <button className={"ct-av-tab" + (tab === "source" ? " on" : "")} onClick={() => setTab("source")}>Source</button>
          <button className={"ct-av-tab" + (tab === "edit" ? " on" : "")} onClick={() => setTab("edit")}>Edit</button>
        </div>}
        <div className="ct-av-title" title={artifact.path || artifact.title}>{dirty ? "• " : ""}{artifact.title}</div>
        <div className="ct-av-actions">
          {saveMsg && <span className={"ct-av-savemsg" + (saveMsg === "Saved" ? "" : " err")}>{saveMsg}</span>}
          {artifact.path && (
            <button className="ct-av-btn ct-av-save" onClick={() => void save()} disabled={!dirty || saving} title={`Write to ${artifact.path} (Ctrl+S)`}>{saving ? "Saving…" : "Save"}</button>
          )}
          {!isFile && <CopyButton text={draft} className="ct-av-btn" />}
          {!isFile && <button className="ct-av-btn" onClick={download} title="Download a copy"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12" /><path d="M7 11l5 5 5-5" /><path d="M5 21h14" /></svg>{artifact.path ? null : "Save"}</button>}
          {isFile ? (
            <button className="ct-av-btn" onClick={openInTab} title="Download or open outside the app"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12" /><path d="M7 11l5 5 5-5" /><path d="M5 21h14" /></svg></button>
          ) : <button className="ct-av-btn" onClick={openInTab} disabled={!doc} title="Open preview in a new tab"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg></button>}
          <button className="ct-av-close" onClick={guard(onClose)} title="Close">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
      </div>
      <div ref={bodyRef} className={"ct-av-body" + (artifact.kind === "markdown" && tab === "preview" ? " ct-av-mdbody" : "")}>
        {isFile ? (
          <FileBody artifact={artifact} />
        ) : tab === "edit" ? (
          <textarea className="ct-av-edit" value={draft} onChange={(e) => { setDraft(e.target.value); setSaveMsg(null); }} onKeyDown={onEditKey} spellCheck autoFocus={!!artifact.edit} aria-label="Edit text" />
        ) : tab === "preview" && artifact.kind === "markdown" ? (
          // Rendered with the app's own markdown styles: dark theme, KaTeX, and .md links inside the
          // note open the next note in this same viewer.
          <div className="ct-av-md md-root"><Markdown text={draft} convId={artifact.convId ?? null} baseDir={artifact.baseDir} variant="note" onOpenArtifact={onOpen} /></div>
        ) : tab === "preview" ? (
          err ? (
            <div className="ct-av-error"><b>Could not render this artifact</b><pre>{err}</pre></div>
          ) : building ? (
            <div className="ct-av-loading"><span className="ct-av-spin" />Rendering…</div>
          ) : (
            <iframe
              className="ct-av-frame"
              title={artifact.title}
              sandbox="allow-scripts allow-popups allow-forms allow-modals"
              srcDoc={doc}
            />
          )
        ) : (
          <div className="ct-av-source"><CodeBlock code={draft} lang={artifact.lang || artifact.kind} /></div>
        )}
      </div>
    </div>
  );
}
// #endregion

// Read a .md file and hand it to the viewer. A link inside a note is written the Obsidian way — by
// name, resolved anywhere in the vault — so when the path next to the note misses, the server is
// asked to find the file by basename. A miss renders as a callout in the viewer rather than falling
// back to the download: on iOS a download throws you out of the installed app.
async function openNote(path: string, convId: string | null, open: (a: Artifact) => void): Promise<void> {
  const name = path.split("/").pop() || "note.md";
  let etag = "";
  const read = async (p: string): Promise<string> => {
    const r = await fetch(downloadUrl(convId, p), { cache: "no-cache" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    etag = r.headers.get("etag") || "";
    return r.text();
  };
  let code: string | null = null;
  let resolved = path;
  try { code = await read(path); } catch {
    try {
      const r = await fetch(`/app/api/mdresolve?id=${encodeURIComponent(convId || "")}&from=${encodeURIComponent(path)}`);
      const j = r.ok ? ((await r.json()) as { path?: string }) : null;
      if (j?.path) { resolved = j.path; code = await read(j.path); }
    } catch { /* not found, or an older server with no resolve route: show the card below */ }
  }
  if (code == null) {
    open({
      id: `md-missing-${shortHash(path)}`, kind: "markdown", lang: "markdown", title: name, convId, baseDir: null,
      code: `> [!warning] Note not found\n> Nothing readable at \`${path}\`. The link may point outside this box, or the note has been renamed.`,
    });
    return;
  }
  open({
    id: `md-${shortHash(resolved)}`, kind: "markdown", lang: "markdown", code,
    title: resolved.split("/").pop() || name, convId, path: resolved, etag,
    baseDir: resolved.includes("/") ? resolved.replace(/\/[^/]*$/, "") : null,
  });
}

// Open a non-markdown local file in the viewer. The extension picks the display, since Bun's mime
// guess is wrong for some source files (.ts comes back as video). HTML and SVG reuse the artifact
// kinds, so they render sandboxed and get a Source tab. Text over MAX_TEXT is cut so highlighting
// cannot freeze the page.
const FILE_IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|heic)$/i;
const MEDIA_EXT = /\.(mp4|mov|m4v|webm|mp3|m4a|wav|ogg|flac|aac)$/i;
const TEXT_EXT = /\.(txt|log|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|env|xml|tex|bib|rst|py|ts|tsx|js|jsx|mjs|cjs|sh|bash|zsh|c|h|cc|cpp|hpp|rs|go|java|kt|swift|rb|lua|sql|css|scss|diff|patch|urdf|xacro|launch|srt|vtt)$/i;
const MAX_TEXT = 1_000_000;
async function openFile(full: string, convId: string | null, open: (a: Artifact) => void): Promise<void> {
  const [path, frag] = splitFrag(full);
  if (isMarkdownHref(path)) return openNote(path, convId, open);
  const name = path.split("/").pop() || "file";
  const url = downloadUrl(convId, path);
  const base: Artifact = { id: `file-${shortHash(full)}`, kind: "file", lang: "", code: "", title: name, convId, url, frag };
  if (FILE_IMAGE_EXT.test(name)) return open({ ...base, fileType: "image" });
  if (MEDIA_EXT.test(name)) return open({ ...base, fileType: "media" });
  const ext = (name.match(/\.([A-Za-z0-9]+)$/)?.[1] || "").toLowerCase();
  const asText = /\.(html?|svg)$/i.test(name) ? (ext === "svg" ? "svg" : "html") : TEXT_EXT.test(name) ? "text" : null;
  if (!asText) return open({ ...base, fileType: "blob" });
  let code: string;
  try {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error(r.status === 404 ? "File not found" : `HTTP ${r.status}`);
    code = await r.text();
  } catch (e: unknown) {
    return open({ ...base, fileType: "text", fileError: e instanceof Error ? e.message : String(e) });
  }
  if (asText !== "text") return open({ ...base, kind: asText, lang: asText, code });
  if (code.length > MAX_TEXT) code = code.slice(0, MAX_TEXT) + `\n\n[cut at ${MAX_TEXT.toLocaleString()} characters; download for the full file]`;
  open({ ...base, fileType: "text", code, lang: ext });
}

// Open a local path in the viewer: a .md file as a note, anything else as a file.
export function openLocalPath(path: string, convId: string | null, open: (a: Artifact) => void): void {
  path = path.replace(/:(\d+)(?::\d+)?$/, "");
  void (isMarkdownHref(path) ? openNote(path, convId, open) : openFile(path, convId, open));
}

// The body of a "file" artifact. PDFs and unknown types are fetched as a blob and framed from a
// blob URL, because the download route sends them as attachments and a framed attachment would
// download instead of display.
function FileProblem({name,error}:{name:string;error:string}) {
  const [matches,setMatches]=useState<string[]>([]);
  useEffect(()=>{
    let live=true;
    fetch(downloadUrl(null,"~/.local/state/file-album/files.json"),{cache:"no-cache"})
      .then(r=>r.ok?r.json():[]).then((rows:string[][])=>{
        if(live)setMatches(rows.map(row=>row[0]).filter(path=>path.split("/").pop()?.toLowerCase()===name.toLowerCase()).slice(0,6));
      }).catch(()=>{});
    return ()=>{live=false};
  },[name]);
  return <div className="ct-av-error"><b>{name}</b><pre>{error}</pre>
    {matches.length>0&&<><p>Same name in the File Album</p>{matches.map(path=><button key={path} className="ct-file-match" onClick={()=>window.dispatchEvent(new CustomEvent("ct-find-file",{detail:path}))}>{path}</button>)}</>}
    <button className="ct-av-btn" onClick={()=>window.dispatchEvent(new CustomEvent("ct-find-file",{detail:name}))}>Find in File Album</button></div>;
}
function PdfPreview({src,frag,name}:{src:Blob|string;frag?:string;name:string}) {
  const ref=useRef<HTMLDivElement>(null);
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    const el=ref.current!;
    const fail=()=>setFailed(true);
    el.addEventListener("pdf-error",fail);
    const stop=mountPdf(el,src,frag);
    return ()=>{el.removeEventListener("pdf-error",fail);stop()};
  },[src,frag]);
  return failed ? <FileProblem name={name} error="Cannot display this PDF. Check the file or download a copy."/> : <div ref={ref}/>;
}
function FileBody({ artifact }: { artifact: Artifact }) {
  const [blob, setBlob] = useState<{ url: string; type: string; data: Blob } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setBlob(null); setErr(null);
    if (artifact.fileType !== "blob" || !artifact.url) return;
    let live = true, made = "";
    const controller=new AbortController();
    fetch(artifact.url, { cache: "no-cache", signal:controller.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(r.status === 404 ? "File not found" : `HTTP ${r.status}`);
        const b = await r.blob();
        if (!live) return;
        made = URL.createObjectURL(b);
        setBlob({ url: made, data: b, type: b.type || "" });
      })
      .catch((e: unknown) => { if (live) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; controller.abort(); if (made) URL.revokeObjectURL(made); };
  }, [artifact.url, artifact.fileType]);

  if (err || artifact.fileError) return <FileProblem name={artifact.title} error={err || artifact.fileError!} />;
  if (artifact.fileType === "image") return <div className="ct-av-file ct-av-file-img"><img onError={()=>setErr("Image unavailable")} src={artifact.url} alt={artifact.title} /></div>;
  if (artifact.fileType === "media") {
    return <div className="ct-av-file ct-av-file-img">{/\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(artifact.title) ? <audio controls src={artifact.url} /> : <video controls playsInline src={artifact.url} />}</div>;
  }
  if (artifact.fileType === "text") return <div className="ct-av-source"><CodeBlock code={artifact.code} lang={artifact.lang || undefined} /></div>;

  if (!blob) return <div className="ct-av-loading"><span className="ct-av-spin" />Loading…</div>;
  if (blob.type === "application/pdf" || /\.pdf$/i.test(artifact.title)) return <PdfPreview src={blob.data} frag={artifact.frag} name={artifact.title}/>;
  if (/^(text\/|image\/)/.test(blob.type)) return <iframe className="ct-av-frame ct-av-file-frame" title={artifact.title} src={artifact.frag ? `${blob.url}#${artifact.frag}` : blob.url} />;
  return <div className="ct-av-error"><b>No preview for this file type</b><pre>Use the download button above to save {artifact.title}.</pre></div>;
}

// #region AssistantContent (drop-in replacement for main.tsx's <Assistant>)
function Markdown({ text, convId, v, baseDir, variant, onOpenArtifact, segment }: { segment?:number; text: string; convId: string | null; v?: string | number; baseDir?: string | null; variant?: "chat" | "note"; onOpenArtifact?: (a: Artifact) => void }) {
  const html = useMemo(() => {
    const { text: pre, restore } = extractMath(text || "");
    const raw = variant === "note" ? renderNote(pre) : (marked.parse(localMarkdown(pre)) as string);
    return rewriteLocalRefs(restore(raw), convId, v, baseDir);
  }, [text, convId, v, baseDir, variant]);
  // Tapping a .md link fetches the file and opens it in the artifact viewer (split panel on a wide
  // screen, full-screen sheet on a phone). Without this the link is a download, which on iOS leaves
  // the PWA. fetch() ignores the route's Content-Disposition, so no server change is needed to read.
  const onClick = useCallback((e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest?.('a[data-md], a[data-file], a[href^="/app/api/download?"]') as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault(); // never navigate the PWA itself to the attachment response
    // No viewer to open into (the spawned-work transcript renderer mounts this without one): a new
    // tab is the old behaviour and keeps the chat where it is.
    if (!onOpenArtifact) { window.open(a.href, "_blank", "noopener"); return; }
    if (a.hasAttribute("data-md")) void openNote(a.getAttribute("data-md") || "", convId, onOpenArtifact);
    else if(a.hasAttribute("data-file")) void openFile(a.getAttribute("data-file") || "", convId, onOpenArtifact);
    else {
      const url=new URL(a.href);
      const path=url.searchParams.get("path");
      if(path)openLocalPath(path+url.hash,url.searchParams.get("id")||convId,onOpenArtifact);
    }
  }, [onOpenArtifact, convId]);
  const block=useRef<HTMLDivElement>(null);
  React.useLayoutEffect(()=>{
    if(variant==="note"||!html.includes("checkbox"))return;
    const boxes=block.current?.querySelectorAll<HTMLInputElement>('li input[type="checkbox"][disabled]');
    if(!boxes)return;
    const cleanups:Array<()=>void>=[];
    boxes.forEach((box,i)=>{
      const label=box.closest("li")?.textContent?.trim()||"Checklist item";
      const key="ct-check:"+shortHash(JSON.stringify([convId,v,segment,i,label]));
      box.dataset.check=key;box.disabled=false;box.setAttribute("aria-label",label.slice(0,150));
      box.title="Saved on this device";
      try{const saved=localStorage.getItem(key);if(saved!==null)box.checked=saved==="1"}catch{}
      const change=()=>{try{localStorage.setItem(key,box.checked?"1":"0")}catch{}};
      box.addEventListener("change",change);
      cleanups.push(()=>{box.removeEventListener("change",change);box.disabled=true});
    });
    return ()=>cleanups.forEach(fn=>fn());
  });
  return <div ref={block} className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

// Renders a whole assistant message: markdown runs, code cards, artifact cards, and an image
// lightbox. onOpenArtifact is called when a card is opened — main.tsx owns where <ArtifactViewer>
// goes (split-screen panel on desktop, full-screen sheet on mobile).
export function AssistantContent({ text, convId, onOpenArtifact, v }: { text: string; convId?: string | null; onOpenArtifact?: (a: Artifact) => void; v?: string | number }) {
  const segs = useMemo(() => parseAssistant(text), [text]);
  const cid = convId ?? null;
  const files = useMemo(() => localFileLinks(segs.filter((x) => x.type === "markdown").map((x: any) => x.text).join("\n")), [segs]);

  // Tap an inline image to open a lightbox (images already resolve via rewriteLocalRefs).
  const onImgClick = useCallback((e: React.MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.tagName === "IMG") { const src = (t as HTMLImageElement).currentSrc || (t as HTMLImageElement).src; if (src) { e.preventDefault(); openLightbox(src); } }
  }, []);

  return (
    <div className="md-root" onClick={onImgClick}>
      {segs.map((s, i) => {
        if (s.type === "markdown") return <Markdown key={i} segment={i} text={s.text} convId={cid} v={v} onOpenArtifact={onOpenArtifact} />;
        if (s.type === "code") return <CodeBlock key={i} code={s.code} lang={s.lang} />;
        return <ArtifactCard key={s.artifact.id} artifact={s.artifact} onOpen={(a) => onOpenArtifact?.(a)} />;
      })}
      {files.length > 0 && (
        <div className="ct-file-row">
          {files.map((f) => {
            const whole = localPath(f);
            const p = splitFrag(whole)[0];
            const open = onOpenArtifact ? () => openLocalPath(whole, cid, onOpenArtifact) : undefined;
            return <FileCard key={f} href={downloadUrl(cid, p, v)} name={p.split("/").pop() || p} onPreview={openLightbox} onOpen={open} />;
          })}
        </div>
      )}
    </div>
  );
}

// The open image lives in a module store and renders once at the app root (LightboxHost), not inside
// the message that owns the image: a message block re-renders or leaves the mounted window when new
// chat or tool events arrive, and the viewer must stay open through that.
let lightSrc: string | null = null;
const lightSubs = new Set<() => void>();
const setLightSrc = (src: string | null) => { lightSrc = src; lightSubs.forEach((f) => f()); };
export const openLightbox = (src: string) => setLightSrc(src);
const closeLightbox = () => setLightSrc(null);
const subLight = (f: () => void) => { lightSubs.add(f); return () => { lightSubs.delete(f); }; };
export function LightboxHost() {
  const src = useSyncExternalStore(subLight, () => lightSrc);
  return src ? <Lightbox key={src} src={src} onClose={closeLightbox} /> : null;
}

// Full-screen image viewer with its own pinch-zoom + pan (never the page's), and Android-back-to-close.
// touch-action:none stops the browser from turning a pinch on the image into a page zoom; the gesture
// math drives a CSS transform on the image instead. On open it pushes a history entry so the phone's
// back button (a popstate) closes the viewer rather than navigating the SPA away.
function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const st = useRef({ s: 1, tx: 0, ty: 0 });
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; s: number; mx: number; my: number } | null>(null);
  const tap = useRef<{ x: number; y: number; img: boolean; moved: boolean } | null>(null);
  const lastTap = useRef(0);
  const [zoomed, setZoomed] = useState(false);

  // Back button / history: closing via UI pops our pushed entry; a real back-press pops it for us.
  // onClose is read through a ref and both effects run once per mount: the owner passes a new
  // closure on every render (a streaming message re-renders often), and re-running the history
  // effect would call history.back(), whose popstate then closes the viewer.
  const popped = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    history.pushState({ ctLightbox: true }, "");
    const onPop = () => { popped.current = true; closeRef.current(); };
    window.addEventListener("popstate", onPop);
    return () => { window.removeEventListener("popstate", onPop); if (!popped.current) history.back(); };
  }, []);
  // Escape to close on desktop.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeRef.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const apply = () => { const el = imgRef.current; if (el) el.style.transform = `translate(${st.current.tx}px,${st.current.ty}px) scale(${st.current.s})`; };
  const clampT = () => {
    const r = wrapRef.current?.getBoundingClientRect(); if (!r) return;
    const mx = (r.width * (st.current.s - 1)) / 2, my = (r.height * (st.current.s - 1)) / 2;
    st.current.tx = Math.max(-mx, Math.min(mx, st.current.tx));
    st.current.ty = Math.max(-my, Math.min(my, st.current.ty));
  };
  // Zoom to `s2` keeping the focal screen point (fx,fy) fixed. transform-origin is the element center.
  const zoomAt = (fx: number, fy: number, s2: number) => {
    const r = wrapRef.current?.getBoundingClientRect(); if (!r) return;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const s1 = st.current.s; s2 = Math.max(1, Math.min(6, s2));
    st.current.tx = st.current.tx * (s2 / s1) + (fx - cx) * (1 - s2 / s1);
    st.current.ty = st.current.ty * (s2 / s1) + (fy - cy) * (1 - s2 / s1);
    st.current.s = s2;
    if (s2 === 1) { st.current.tx = 0; st.current.ty = 0; }
    clampT(); apply(); setZoomed(s2 > 1);
  };

  const onDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture?.(e.pointerId);
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.current.size === 1) tap.current = { x: e.clientX, y: e.clientY, img: e.target === imgRef.current, moved: false };
    if (pts.current.size === 2) pinch.current = null; // re-seed on the next move
  };
  const onMove = (e: React.PointerEvent) => {
    const p = pts.current.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pts.current.size >= 2) {
      const [a, b] = [...pts.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if (!pinch.current) { pinch.current = { dist, s: st.current.s, mx, my }; return; }
      st.current.tx += mx - pinch.current.mx; st.current.ty += my - pinch.current.my; // follow the fingers
      pinch.current.mx = mx; pinch.current.my = my;
      if (tap.current) tap.current.moved = true;
      zoomAt(mx, my, pinch.current.s * (dist / pinch.current.dist));
    } else if (st.current.s > 1) {
      st.current.tx += dx; st.current.ty += dy; clampT(); apply();
      if (tap.current && Math.hypot(e.clientX - tap.current.x, e.clientY - tap.current.y) > 8) tap.current.moved = true;
    } else if (tap.current && Math.hypot(e.clientX - tap.current.x, e.clientY - tap.current.y) > 8) {
      tap.current.moved = true;
    }
  };
  const onUp = (e: React.PointerEvent) => {
    pts.current.delete(e.pointerId);
    if (pts.current.size < 2) pinch.current = null;
    const t = tap.current;
    if (t && !t.moved && pts.current.size === 0) {
      const now = performance.now(), dbl = now - lastTap.current < 300;
      lastTap.current = dbl ? 0 : now;
      if (dbl && t.img) zoomAt(t.x, t.y, st.current.s > 1 ? 1 : 2.5);
      else if (!t.img && st.current.s === 1) onClose();          // tap the backdrop -> close
      else if (!t.img && st.current.s > 1) zoomAt(t.x, t.y, 1);  // backdrop while zoomed -> reset
    }
    tap.current = null;
  };
  const onWheel = (e: React.WheelEvent) => { e.preventDefault(); zoomAt(e.clientX, e.clientY, st.current.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); };

  return (
    <div
      ref={wrapRef}
      className={"ct-lightbox" + (zoomed ? " zoomed" : "")}
      role="dialog"
      aria-modal
      onPointerDown={(e) => { e.stopPropagation(); onDown(e); }}
      onPointerMove={(e) => { e.stopPropagation(); onMove(e); }}
      onPointerUp={(e) => { e.stopPropagation(); onUp(e); }}
      onPointerCancel={(e) => { e.stopPropagation(); onUp(e); }}
      // The viewer can sit inside a message bubble (a user's photo); keep taps, long-presses and the
      // context menu from reaching the bubble's own handlers underneath it.
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchMove={(e) => e.stopPropagation()}
      onTouchEnd={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      onWheel={onWheel}
    >
      <img ref={imgRef} src={src} alt="" draggable={false} />
      <button className="ct-lightbox-x" onClick={onClose} aria-label="Close">×</button>
    </div>
  );
}
// #endregion

// #region styles (injected once, mirrors voice.tsx's approach; reuses styles.css CSS vars)
function injectArtifactCss() {
  if (typeof document === "undefined" || document.getElementById("artifacts-css")) return;
  const css = `
  .md-root > .md + .md{margin-top:0}
  /* code card */
  .ct-code{border:1px solid var(--line-2);border-radius:11px;margin:0 0 12px;overflow:hidden;background:var(--code-bg,#120f0c)}
  .ct-code-head{display:flex;align-items:center;gap:8px;padding:7px 10px 7px 13px;background:var(--bg-2);border-bottom:1px solid var(--line-2)}
  .ct-code-lang{font-family:var(--mono);font-size:11.5px;color:var(--text-3);text-transform:uppercase;letter-spacing:.05em;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ct-copy{display:inline-flex;align-items:center;gap:5px;background:transparent;border:1px solid var(--line);color:var(--text-2);border-radius:7px;padding:4px 9px;font-size:12px;font-family:inherit;transition:background .12s,color .12s,border-color .12s}
  .ct-copy:hover{background:var(--bg-3);color:var(--text)}
  .ct-copy.done{color:var(--success,#10B981);border-color:color-mix(in srgb,var(--success,#10B981) 45%,transparent)}
  .ct-code pre{margin:0;padding:12px 14px;overflow-x:auto;background:var(--code-bg,#120f0c)}
  .ct-code pre code{font-family:var(--mono);font-size:12.5px;line-height:1.55;background:none;padding:0}
  /* file card */
  .ct-file-row{display:flex;flex-direction:column;gap:8px;margin:6px 0 12px}
  .ct-file-card{display:flex;align-items:center;gap:10px;max-width:520px;padding:8px 8px 8px 10px;background:var(--bg-2);border:1px solid var(--line);border-radius:12px;transition:border-color .12s}
  .ct-file-card:hover{border-color:color-mix(in srgb,var(--accent) 55%,var(--line))}
  .ct-file-open{display:flex;align-items:center;gap:11px;flex:1 1 auto;min-width:0;color:var(--text);text-decoration:none;cursor:pointer}
  .ct-file-thumb{width:44px;height:44px;object-fit:cover;border-radius:8px;flex:0 0 auto;background:var(--bg-3)}
  .ct-file-ic{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:8px;background:var(--bg-3);font-size:21px;line-height:1;flex:0 0 auto}
  .ct-file-meta{display:flex;flex-direction:column;min-width:0;gap:2px}
  .ct-file-name{font-size:13.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ct-file-sub{font-size:11px;color:var(--text-3);letter-spacing:.03em}
  .ct-file-btn{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;padding:7px 12px;border-radius:9px;background:var(--accent);color:#fff;font-size:12.5px;font-weight:600;text-decoration:none;transition:filter .12s}
  .ct-file-btn:hover{filter:brightness(1.08)}
  /* artifact card */
  .ct-art-card{display:flex;align-items:center;gap:12px;width:100%;text-align:left;margin:2px 0 12px;padding:12px 14px;background:var(--bg-2);border:1px solid var(--line);border-radius:12px;color:var(--text);transition:border-color .12s,background .12s}
  .ct-art-card:hover{border-color:var(--accent);background:var(--bg-3)}
  .ct-art-thumb{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:9px;background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--accent)}
  .ct-art-meta{display:flex;flex-direction:column;min-width:0;flex:1;gap:2px}
  .ct-art-title{font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ct-art-kind{font-size:11.5px;color:var(--text-3)}
  .ct-art-open{flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;font-size:12.5px;font-weight:600;color:var(--accent);border:1px solid color-mix(in srgb,var(--accent) 40%,transparent);border-radius:8px;padding:6px 11px}
  .ct-art-card:hover .ct-art-open{background:color-mix(in srgb,var(--accent) 16%,transparent)}
  /* viewer — shared */
  .ct-av{display:flex;flex-direction:column;background:var(--panel);border:1px solid var(--line);min-height:0;overflow:hidden}
  .ct-av-panel{height:100%;width:100%;border-radius:0;border-top:none;border-bottom:none;border-right:none}
  .ct-av-sheet{position:fixed;inset:0;z-index:80;border:none;border-radius:0}
  .ct-av-head{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:9px 12px;border-bottom:1px solid var(--line-2);background:var(--bg-2)}
  .ct-av-tabs{flex:0 0 auto;display:inline-flex;background:var(--bg);border:1px solid var(--line);border-radius:9px;padding:2px}
  .ct-av-tab{background:transparent;border:none;color:var(--text-3);font:inherit;font-size:12.5px;font-weight:500;padding:5px 12px;border-radius:7px}
  .ct-av-tab.on{background:var(--bg-3);color:var(--text)}
  .ct-av-title{flex:1;min-width:0;font-size:13px;font-weight:500;color:var(--text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center}
  .ct-av-actions{flex:0 0 auto;display:inline-flex;align-items:center;gap:6px}
  .ct-av-btn{display:inline-flex;align-items:center;gap:5px;background:transparent;border:1px solid var(--line);color:var(--text-2);border-radius:8px;padding:5px 9px;font:inherit;font-size:12px;transition:background .12s,color .12s}
  .ct-av-btn:hover:not(:disabled){background:var(--bg-3);color:var(--text)}
  .ct-av-btn:disabled{opacity:.45;cursor:default}
  .ct-av-back{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;background:transparent;border:1px solid var(--line);color:var(--text-2);border-radius:8px}
  .ct-av-back:hover{background:var(--bg-3);color:var(--text)}
  .ct-av-file{flex:1;min-width:0;overflow:auto}
  .ct-av-file-img{display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box}
  .ct-av-file-img img,.ct-av-file-img video{max-width:100%;max-height:100%;object-fit:contain}
  .ct-av-file-img audio{width:100%;max-width:480px}
  .ct-av-file-frame{background:#fff}
  .ct-av-close{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;background:transparent;border:1px solid var(--line);color:var(--text-2);border-radius:8px}
  .ct-av-close:hover{background:var(--bg-3);color:var(--text)}
  .ct-av-body{flex:1;min-height:0;position:relative;display:flex;background:#fff}
  .ct-av-frame{flex:1;width:100%;height:100%;border:none;background:#fff}
  .ct-av-source{flex:1;min-height:0;overflow:auto;background:var(--panel);padding:12px}
  /* viewer — markdown file preview (app theme, not the white iframe) */
  .ct-av-edit{flex:1;min-height:0;width:100%;resize:none;border:none;outline:none;background:var(--panel);color:var(--text);font:14px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:14px 16px 40px;tab-size:4}
  .ct-av-savemsg{font-size:12px;color:var(--text-3);white-space:nowrap}
  .ct-av-savemsg.err{color:var(--danger,#e0685f)}
  .ct-av-save:not(:disabled){color:var(--text);border-color:var(--accent,var(--line))}
  .ct-av-mdbody{background:var(--panel);display:block;overflow:auto;-webkit-overflow-scrolling:touch}
  .ct-av-md{max-width:46rem;margin:0 auto;padding:16px 18px 40px}
  /* Obsidian callouts — > [!note]- Title becomes a <details>. The colour on the left edge is the
     callout type; collapsed ones open on a tap of the title. */
  .md details.cal{margin:0 0 14px;padding:9px 13px;border:1px solid var(--line-2);border-left:3px solid var(--text-3);border-radius:10px;background:var(--bg-2)}
  .md details.cal>summary{display:flex;gap:7px;align-items:baseline;font-weight:600;font-size:13.5px;color:var(--text);cursor:pointer;list-style:none}
  .md details.cal>summary::-webkit-details-marker{display:none}
  .md details.cal>summary::before{content:"›";display:inline-block;color:var(--text-3);font-size:15px;line-height:1;transition:transform .15s}
  .md details.cal[open]>summary::before{transform:rotate(90deg)}
  .md details.cal>summary+*{margin-top:9px}
  .md details.cal>*:last-child{margin-bottom:0}
  .md details.cal-warning,.md details.cal-caution,.md details.cal-attention{border-left-color:var(--warning,#F59E0B)}
  .md details.cal-danger,.md details.cal-error,.md details.cal-bug,.md details.cal-ai-flag{border-left-color:var(--danger,#e0685f)}
  .md details.cal-success,.md details.cal-tip,.md details.cal-done,.md details.cal-check{border-left-color:var(--success,#10B981)}
  .md details.cal-info,.md details.cal-note,.md details.cal-abstract,.md details.cal-summary{border-left-color:var(--accent-2)}
  .md details.cal-ai,.md details.cal-ai-summary{border-left-color:var(--accent)}
  /* viewer — full-screen sheet on a phone. inset:0 puts the header, and the only way out of it,
     under the front camera / Dynamic Island. The inset goes on the header rather than the sheet so
     its background still runs to the top edge of the screen. */
  .ct-av-sheet .ct-av-head{padding:calc(9px + env(safe-area-inset-top,0px)) calc(12px + env(safe-area-inset-right,0px)) 9px calc(12px + env(safe-area-inset-left,0px))}
  .ct-av-sheet .ct-av-body{padding-bottom:env(safe-area-inset-bottom,0px)}
  .ct-av-sheet .ct-av-md{padding-left:calc(18px + env(safe-area-inset-left,0px));padding-right:calc(18px + env(safe-area-inset-right,0px))}
  .ct-av-source .ct-code{margin:0}
  .ct-av-loading{flex:1;display:flex;align-items:center;justify-content:center;gap:9px;color:var(--text-3);font-size:13px;background:var(--panel)}
  .ct-av-spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--line);border-top-color:var(--accent);animation:spin .8s linear infinite}
  .ct-av-error{flex:1;overflow:auto;padding:18px;background:var(--panel);color:var(--text-2);font-size:13px}
  .ct-file-match{display:block;text-align:left;background:var(--bg-3);color:var(--text);border-radius:8px;padding:12px;margin:6px 0;overflow-wrap:anywhere;max-width:100%}
  .ct-av-error b{display:block;margin-bottom:8px;color:var(--danger,#e0685f)}
  .ct-av-error pre{white-space:pre-wrap;word-break:break-word;font-family:var(--mono);font-size:12px;background:var(--bg-2);border:1px solid var(--line-2);border-radius:8px;padding:12px}
  /* image lightbox */
  .ct-lightbox{position:fixed;inset:0;z-index:90;background:rgba(0,0,0,.86);display:flex;align-items:center;justify-content:center;padding:calc(24px + env(safe-area-inset-top,0px)) calc(24px + env(safe-area-inset-right,0px)) calc(24px + env(safe-area-inset-bottom,0px)) calc(24px + env(safe-area-inset-left,0px));cursor:zoom-out;touch-action:none;overscroll-behavior:contain;overflow:hidden}
  .ct-lightbox.zoomed{cursor:grab}
  .ct-lightbox img{max-width:100%;max-height:100%;border-radius:8px;box-shadow:0 20px 60px rgba(0,0,0,.6);transform-origin:center center;will-change:transform;user-select:none;-webkit-user-select:none;-webkit-user-drag:none;touch-action:none}
  .ct-lightbox-x{position:fixed;top:calc(14px + env(safe-area-inset-top,0px));right:calc(16px + env(safe-area-inset-right,0px));width:40px;height:40px;border-radius:50%;background:rgba(255,255,255,.12);border:none;color:#fff;font-size:26px;line-height:1}
  .ct-lightbox-x:hover{background:rgba(255,255,255,.22)}
  /* highlight.js — warm dark theme tuned to the app palette */
  .hljs{color:#ece7e1;background:transparent}
  .hljs-comment,.hljs-quote{color:#8a8078;font-style:italic}
  .hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-doctag,.hljs-formula{color:#d98b6c}
  .hljs-string,.hljs-regexp,.hljs-addition,.hljs-attribute,.hljs-meta .hljs-string{color:#9fce8a}
  .hljs-number,.hljs-symbol,.hljs-bullet,.hljs-link,.hljs-selector-attr,.hljs-template-variable,.hljs-variable{color:#e0b872}
  .hljs-title,.hljs-section,.hljs-name,.hljs-selector-id,.hljs-selector-class{color:#7fb0e0;font-weight:600}
  .hljs-type,.hljs-class .hljs-title,.hljs-built_in,.hljs-builtin-name{color:#6fc2c2}
  .hljs-attr,.hljs-property,.hljs-params{color:#c9a7e6}
  .hljs-tag,.hljs-punctuation{color:#b8afa5}
  .hljs-emphasis{font-style:italic}.hljs-strong{font-weight:700}
  /* light theme: a light syntax palette with enough contrast on the pale bg (the card itself
     already re-themes via --code-bg) */
  :is(body.theme-light,body.theme-retro) .hljs{color:#2a2420}
  :is(body.theme-light,body.theme-retro) .hljs-comment,:is(body.theme-light,body.theme-retro) .hljs-quote{color:#a39a8f}
  :is(body.theme-light,body.theme-retro) .hljs-keyword,:is(body.theme-light,body.theme-retro) .hljs-selector-tag,:is(body.theme-light,body.theme-retro) .hljs-literal,:is(body.theme-light,body.theme-retro) .hljs-doctag,:is(body.theme-light,body.theme-retro) .hljs-formula{color:#b0562f}
  :is(body.theme-light,body.theme-retro) .hljs-string,:is(body.theme-light,body.theme-retro) .hljs-regexp,:is(body.theme-light,body.theme-retro) .hljs-addition,:is(body.theme-light,body.theme-retro) .hljs-attribute,:is(body.theme-light,body.theme-retro) .hljs-meta .hljs-string{color:#4c8a3a}
  :is(body.theme-light,body.theme-retro) .hljs-number,:is(body.theme-light,body.theme-retro) .hljs-symbol,:is(body.theme-light,body.theme-retro) .hljs-bullet,:is(body.theme-light,body.theme-retro) .hljs-link,:is(body.theme-light,body.theme-retro) .hljs-selector-attr,:is(body.theme-light,body.theme-retro) .hljs-template-variable,:is(body.theme-light,body.theme-retro) .hljs-variable{color:#9a6a12}
  :is(body.theme-light,body.theme-retro) .hljs-title,:is(body.theme-light,body.theme-retro) .hljs-section,:is(body.theme-light,body.theme-retro) .hljs-name,:is(body.theme-light,body.theme-retro) .hljs-selector-id,:is(body.theme-light,body.theme-retro) .hljs-selector-class{color:#2f6bb0}
  :is(body.theme-light,body.theme-retro) .hljs-type,:is(body.theme-light,body.theme-retro) .hljs-class .hljs-title,:is(body.theme-light,body.theme-retro) .hljs-built_in,:is(body.theme-light,body.theme-retro) .hljs-builtin-name{color:#1f7a7a}
  :is(body.theme-light,body.theme-retro) .hljs-attr,:is(body.theme-light,body.theme-retro) .hljs-property,:is(body.theme-light,body.theme-retro) .hljs-params{color:#7a4fb0}
  :is(body.theme-light,body.theme-retro) .hljs-tag,:is(body.theme-light,body.theme-retro) .hljs-punctuation{color:#6b6259}
  @media (max-width:820px){
    .ct-av-head{gap:6px;padding:8px}.ct-av-title{display:none}.ct-av-btn span{display:none}
    .ct-av-head-file .ct-av-title{display:block;text-align:left}
    .ct-av-sheet .ct-av-head{padding:calc(8px + env(safe-area-inset-top,0px)) calc(8px + env(safe-area-inset-right,0px)) 8px calc(8px + env(safe-area-inset-left,0px))}
  }
  `;
  const el = document.createElement("style"); el.id = "artifacts-css"; el.textContent = css; document.head.appendChild(el);
}
injectArtifactCss();
// #endregion
