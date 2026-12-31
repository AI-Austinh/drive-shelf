// The built main.js, as it will be installed, driven through its own screens; Google is a real local HTTP server with the one-time redirect.
import test from "node:test"; import assert from "node:assert/strict"; import http from "node:http"; import fs from "node:fs"; import vm from "node:vm"; import crypto from "node:crypto";
import { world } from "./obsidian-mock.mjs"; import { fakeGoogle } from "./google.mjs";
const mainJs = fs.readFileSync(new URL("../main.js", import.meta.url), "utf8"), DEPLOY = "AKfycb" + "x".repeat(40), ROOT = "SAMPLEFOLDER_0123456789abcdef";
const until = async (f, what) => { for (let i = 0; i < 400; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail("timeout: " + what); };
async function google(t) { const g = fakeGoogle({ root: ROOT }); const once = new Map(); let k = 0; const got = [];
  const srv = http.createServer((q, s) => { let b = ""; q.on("data", (c) => (b += c)).on("end", () => { const u = new URL(q.url, "http://x"); got.push(`${q.method} ${u.pathname}`);
    if (q.method === "POST" && u.pathname === `/macros/s/${DEPLOY}/exec`) { const id = String(++k); once.set(id, g.live ? g.live(b) : "<html>"); s.writeHead(302, { location: `https://script.googleusercontent.com/macros/echo?id=${id}` }).end(); }
    else if (q.method === "GET" && once.has(u.searchParams.get("id"))) { const o = once.get(u.searchParams.get("id")); once.delete(u.searchParams.get("id")); s.end(o); } else s.writeHead(404).end("<html>no</html>"); }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); const at = (u) => { const x = new URL(u); assert.ok(["script.google.com", "script.googleusercontent.com"].includes(x.host)); assert.equal(x.protocol, "https:"); return `http://127.0.0.1:${srv.address().port}${x.pathname}${x.search}`; };
  const manual = async (q) => { const r = await fetch(at(q.url), { method: q.method ?? "GET", body: q.body, headers: q.contentType ? { "content-type": q.contentType } : {}, redirect: "manual" }); return { status: r.status, text: await r.text(), headers: Object.fromEntries(r.headers) }; };
  const follow = async (q) => { const r = await manual(q); return r.headers.location ? manual({ url: r.headers.location }) : r; };
  const blind = async (q) => { const r = await manual(q); return { ...r, headers: {} }; }; // redirect neither followed nor shown
  const viaFetch = async (url, i) => { const r = await follow({ url, method: i.method, body: i.body, contentType: "text/plain" }); return { status: r.status, text: async () => r.text }; };
  return { g, manual, follow, blind, viaFetch, got }; }
async function setUp(d, gg) { await d.type(d.row("1. 드라이브"), `https://drive.google.com/drive/u/0/folders/${ROOT}?usp=sharing`); await d.press(d.row("2. 스크립트"), "복사"); const script = d.clip.text; assert.doesNotMatch(script, /__[A-Z_]+__/); assert.ok(script.includes(ROOT)); assert.ok(!script.includes(d.secrets.get("drive-shelf-key")));
  gg.g.live = (b) => gg.g.call(b, script); await d.type(d.row("4. 웹 앱"), `https://script.google.com/macros/s/${DEPLOY}/exec`); await d.press(d.row("4. 웹 앱"), "연결"); await until(() => d.plugin.report, "first sync " + d.notices.join("|")); }

for (const way of ["manual", "follow", "blind"]) test(`set up on Mac, join phone by QR link, edit, conflict, delete (${way})`, async (t) => {
  const gg = await google(t), { g } = gg; const day = g.folder("2026-12-31", g.folder("2026-12").id); g.file("[Claude] 장보기 할 일.md", day.id, "# 하나"); g.file("[최종] 여행 준비.md", day.id, "둘");
  const mine = { "모음/하나.md": "내 노트", "둘.md": "내 노트 2" }, opt = { mainJs, requestUrl: gg[way], fetchImpl: gg.viaFetch };
  const mac = world({ ...opt, seed: mine }); await mac.start(); await setUp(mac, gg);
  const P = "sample_drive/2026-12/2026-12-31/"; assert.equal(mac.files()[P + "[Claude] 장보기 할 일.md"], "# 하나");
  await mac.press(mac.row("다른 기기"), "QR 보기"); const qr = mac.modals.at(-1); assert.ok(qr.contentEl.querySelector("svg path").getAttribute("d").length > 1000); await mac.press(qr.contentEl, "코드 복사"); const code = mac.clip.text;
  const phone = world({ ...opt, mobile: true, seed: mine }); await phone.start(); phone.plugin.links["drive-shelf"]({ action: "drive-shelf", c: code }); assert.equal(phone.plugin.connected, false); assert.equal(Object.keys(phone.files()).length, 2);
  await phone.press(phone.modals.at(-1).contentEl, "연결하기"); await until(() => phone.plugin.report, "phone"); assert.deepEqual(phone.files(), mac.files());
  // phone edits; the change event schedules a round
  phone.set(P + "[Claude] 장보기 할 일.md", "# 폰에서 고침"); assert.ok(phone.timers.some((d) => d.waiting)); await phone.plugin.sync(true); await mac.plugin.sync(true); assert.equal(mac.files()[P + "[Claude] 장보기 할 일.md"], "# 폰에서 고침");
  phone.set(P + "[최종] 여행 준비.md", "폰"); mac.set(P + "[최종] 여행 준비.md", "맥"); await mac.plugin.sync(false); await phone.plugin.sync(false); await mac.plugin.sync(false); assert.deepEqual(phone.files(), mac.files()); assert.ok(Object.keys(mac.files()).some((p) => /\[최종\] 여행 준비 \(충돌 폰 \d{4}-\d\d-\d\d \d{4}\)\.md$/.test(p))); assert.match(phone.notices.join(), /둘 다 남겼어요/);
  // delete on the phone: a question, Drive untouched until answered
  const f = phone.tree.get(P + "[Claude] 장보기 할 일.md"); await phone.vault.trash(f, false); await phone.plugin.sync(false); const ask = phone.modals.at(-1); assert.match(ask.titleEl.textContent, /1개, 드라이브에서도 지울까요/); const on = () => [...g.items.values()].find((x) => x.name === "[Claude] 장보기 할 일.md").trashed; assert.equal(on(), false);
  await phone.press(ask.contentEl, "나중에"); const n = phone.modals.length; await phone.plugin.sync(false); assert.equal(phone.modals.length, n); await phone.press(phone.row("지운 파일"), "확인하기"); await phone.press(phone.modals.at(-1).contentEl, "드라이브 휴지통으로"); await until(on, "trash");
  await until(() => !phone.plugin.running, "idle"); await mac.plugin.sync(false); assert.ok(mac.vault.trashed.has(P + "[Claude] 장보기 할 일.md"));
  for (const d of [mac, phone]) for (const [p, x] of Object.entries(mine)) assert.equal(d.files()[p], x);
  // the key stays out of everything written to disk
  const key = mac.secrets.get("drive-shelf-key"); for (const d of [mac, phone]) for (const [p, x] of d.disk) assert.ok(!x.includes(key), p); assert.equal(phone.secrets.get("drive-shelf-key"), key);
  // restart keeps the connection and changes nothing
  const again = world({ ...opt, mobile: true, disk: phone.disk, local: phone.local, secrets: phone.secrets, seed: phone.files() }); await again.start(); await until(() => again.plugin.report, "restart"); const r = again.plugin.report; assert.deepEqual([r.down, r.up, r.conflicts.length, r.deletedHere.length], [0, 0, 0, 0]); });

test("wrong address, wrong code, wrong link, offline: plain words, nothing connected", async (t) => { const gg = await google(t); let net = true; const d = world({ mainJs, requestUrl: async (q) => { if (!net) throw new Error("net::ERR_INTERNET_DISCONNECTED"); return gg.manual(q); }, fetchImpl: async (u, i) => { if (!net) throw new TypeError("x"); return gg.viaFetch(u, i); } }); await d.start();
  await d.type(d.row("연결 코드"), "shelf1.짧음"); await d.press(d.row("연결 코드"), "연결"); assert.match(d.notices.at(-1), /올바르지/); d.plugin.links["drive-shelf"]({ c: "x" }); assert.match(d.notices.at(-1), /올바르지/);
  await d.type(d.row("4. 웹 앱"), "https://script.google.com/home/projects/abc/edit"); await d.press(d.row("4. 웹 앱"), "연결"); assert.match(d.notices.at(-1), /exec/); await d.press(d.row("2. 스크립트"), "복사"); assert.match(d.notices.at(-1), /폴더 주소/); await d.type(d.row("1. 드라이브"), "https://evil.example/folders/SAMPLEFOLDER_0123456789abcdef"); assert.equal(d.plugin.settings.root, ""); await d.type(d.row("1. 드라이브"), ROOT); await d.press(d.row("2. 스크립트"), "복사");
  await d.type(d.row("4. 웹 앱"), `https://script.google.com/macros/s/${DEPLOY}/exec`); await d.press(d.row("4. 웹 앱"), "연결"); console.log("not a script:", d.notices.at(-1)); assert.equal(d.plugin.connected, false);
  gg.g.live = (b) => gg.g.call(b); await d.press(d.row("4. 웹 앱"), "연결"); console.log("other key:", d.notices.at(-1)); assert.equal(d.plugin.connected, false); await setUp(d, gg); net = false; await d.plugin.sync(true); console.log("offline:", d.notices.at(-1)); const n = d.notices.length; await d.plugin.sync(false); assert.equal(d.notices.length, n);
  net = true; await d.plugin.sync(true); assert.equal(d.notices.at(-1), "이미 똑같아요."); await d.press(d.row("연결 끊기"), "끊기"); await d.press(d.modals.at(-1).contentEl, "끊기"); await until(() => !d.plugin.connected, "off"); assert.ok(d.row("2. 스크립트")); });
