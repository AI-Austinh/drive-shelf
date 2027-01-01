// Shared by the plugin tests: a local HTTP server that answers as Google does, and the first set-up.
import assert from "node:assert/strict"; import http from "node:http"; import fs from "node:fs";
import { fakeGoogle } from "./google.mjs";
export const mainJs = fs.readFileSync(new URL("../main.js", import.meta.url), "utf8"), DEPLOY = "AKfycb" + "x".repeat(40), ROOT = "SAMPLEFOLDER_0123456789abcdef";
export const until = async (f, what) => { for (let i = 0; i < 400; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail("timeout: " + what); };
export async function google(t) { const g = fakeGoogle({ root: ROOT }); const once = new Map(); let k = 0; const got = [];
  const srv = http.createServer((q, s) => { let b = ""; q.on("data", (c) => (b += c)).on("end", () => { const u = new URL(q.url, "http://x"); got.push(`${q.method} ${u.pathname}`);
    if (q.method === "POST" && u.pathname === `/macros/s/${DEPLOY}/exec`) { const id = String(++k); once.set(id, g.live ? g.live(b) : "<html>"); s.writeHead(302, { location: `https://script.googleusercontent.com/macros/echo?id=${id}` }).end(); }
    else if (q.method === "GET" && once.has(u.searchParams.get("id"))) { const o = once.get(u.searchParams.get("id")); once.delete(u.searchParams.get("id")); s.end(o); } else s.writeHead(404).end("<html>no</html>"); }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); const at = (u) => { const x = new URL(u); assert.ok(["script.google.com", "script.googleusercontent.com"].includes(x.host)); assert.equal(x.protocol, "https:"); return `http://127.0.0.1:${srv.address().port}${x.pathname}${x.search}`; };
  const manual = async (q) => { const r = await fetch(at(q.url), { method: q.method ?? "GET", body: q.body, headers: q.contentType ? { "content-type": q.contentType } : {}, redirect: "manual" }); return { status: r.status, text: await r.text(), headers: Object.fromEntries(r.headers) }; };
  const follow = async (q) => { const r = await manual(q); return r.headers.location ? manual({ url: r.headers.location }) : r; };
  const blind = async (q) => { const r = await manual(q); return { ...r, headers: {} }; }; // redirect neither followed nor shown
  const viaFetch = async (url, i) => { const r = await follow({ url, method: i.method, body: i.body, contentType: "text/plain" }); return { status: r.status, text: async () => r.text }; };
  return { g, manual, follow, blind, viaFetch, got }; }
export async function setUp(d, gg) { await d.type(d.row("1. 드라이브"), `https://drive.google.com/drive/u/0/folders/${ROOT}?usp=sharing`); await d.press(d.row("2. 스크립트"), "복사"); const script = d.clip.text; assert.doesNotMatch(script, /__[A-Z_]+__/); assert.ok(script.includes(ROOT)); assert.ok(!script.includes(d.secrets.get("drive-shelf-key")));
  gg.g.live = (b) => gg.g.call(b, script); await d.type(d.row("4. 웹 앱"), `https://script.google.com/macros/s/${DEPLOY}/exec`); await d.press(d.row("4. 웹 앱"), "연결"); await until(() => d.plugin.report, "first sync " + d.notices.join("|")); }

