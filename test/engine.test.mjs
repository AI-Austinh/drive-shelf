import test from "node:test"; import assert from "node:assert/strict"; import crypto from "node:crypto"; import esbuild from "esbuild";
import { fakeGoogle, ROOT, KEY } from "./google.mjs";
await esbuild.build({ stdin: { contents: `export * from "./src/engine"; export * from "./src/remote"; export * from "./src/bytes"; export * from "./src/paths";`, resolveDir: ".", loader: "ts" },
  bundle: true, format: "esm", outfile: "test/.out/core.mjs" });
const C = await import("./.out/core.mjs");
const ok = (g) => ({ name: "t", post: async (_u, b) => { assert.match(b, /^[\x00-\x7e]*$/); return { status: 200, text: g.call(b) }; }, get: async () => assert.fail() });
let clock = 1;
class MemFS {
  f = new Map(); trashed = new Map(); typing = new Set(); hook = null;
  put(p, t) { this.f.set(p, { data: Buffer.from(t), mtime: ++clock }); }
  text(p) { return this.f.get(p)?.data.toString(); }
  all() { return Object.fromEntries([...this.f].map(([p, x]) => [p, x.data.toString()]).sort()); }
  async list() { return [...this.f].map(([path, x]) => ({ path, size: x.data.length, mtime: x.mtime })); }
  async stat(path) { const x = this.f.get(path); return x ? { path, size: x.data.length, mtime: x.mtime } : null; }
  async read(p) { const x = this.f.get(p); if (!x) { const e = new Error("no file"); e.code = "ENOENT"; throw e; } return new Uint8Array(x.data); }
  async write(p, b, expect) { await this.hook?.(p); const x = this.f.get(p);
    if (expect === null ? x : !x || C.md5(x.data) !== expect) return false; this.f.set(p, { data: Buffer.from(b), mtime: ++clock }); return true; }
  async rename(a, b) { if (this.f.has(b) && b !== a) throw new Error("exists"); const x = this.f.get(a); this.f.delete(a); this.f.set(b, x); }
  async trash(p) { this.trashed.set(p, this.f.get(p)); this.f.delete(p); }
  busy(p) { return this.typing.has(p); }
}
function device(g, name = "폰", http) {
  const fs = new MemFS(); let saved;
  const mk = (state) => new C.Engine(fs, new C.AppsScriptRemote("u", KEY, http ?? [ok(g)]), state, { device: name, now: () => new Date(2026, 11, 31, 10, 40), save: async (s) => { saved = JSON.stringify(s); } });
  const d = { fs, eng: mk(C.emptyState()), sync: async () => { const r = await d.eng.sync(); d.r = r; return r; },
    restart: () => { d.eng = mk(JSON.parse(saved)); }, forget: () => { d.eng = mk(C.emptyState()); } };
  return d;
}
const D = "2026-12/2026-12-31/";
function world() { const g = fakeGoogle(); const m = g.folder("2026-12"), d = g.folder("2026-12-31", m.id);
  const a = g.file("[Claude] 장보기 할 일.md", d.id, "# 하나\n"), b = g.file("[최종] 여행 준비하는 법 v2.md", d.id, "둘 😀\r\n");
  return { g, m, d, a, b, phone: device(g, "폰"), mac: device(g, "맥") }; }
const quiet = (r) => assert.deepEqual([r.down, r.up, r.moved, r.trashedHere, r.conflicts.length, r.problems], [0, 0, 0, 0, 0, []]);

test("md5 and base64 match a reference", () => { for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 1000, 70000]) { const b = crypto.randomBytes(n);
  assert.equal(C.md5(new Uint8Array(b)), crypto.createHash("md5").update(b).digest("hex")); assert.deepEqual(Buffer.from(C.fromB64(C.toB64(new Uint8Array(b)))), b); } });
test("first sync brings bracketed Korean names; second changes nothing", async () => { const w = world(); const r = await w.phone.sync();
  assert.equal(r.down, 2); assert.deepEqual(w.phone.fs.all(), w.g.paths()); quiet(await w.phone.sync()); w.phone.restart(); quiet(await w.phone.sync()); });
test("a new Drive file and a new date folder arrive", async () => { const w = world(); await w.phone.sync(); const n = w.g.folder("2027-01-01", w.g.folder("2027-01").id);
  w.g.file("[메모] 새해.md", n.id, "안녕"); await w.phone.sync(); assert.equal(w.phone.fs.text("2027-01/2027-01-01/[메모] 새해.md"), "안녕"); });
test("phone edit reaches Drive and Mac, keeping the Drive file", async () => { const w = world(); await w.phone.sync(); await w.mac.sync();
  w.phone.fs.put(D + "[Claude] 장보기 할 일.md", "# 고침"); const r = await w.phone.sync(); assert.equal(r.up, 1); assert.equal(w.a.data.toString(), "# 고침");
  await w.mac.sync(); assert.equal(w.mac.fs.text(D + "[Claude] 장보기 할 일.md"), "# 고침"); quiet(await w.phone.sync()); });
test("a new local note in a new folder goes up", async () => { const w = world(); await w.phone.sync(); w.phone.fs.put("메모/내 생각's.md", "x"); w.phone.fs.put(D + "추가.md", "y"); w.phone.fs.put("빈.md", "");
  const r = await w.phone.sync(); assert.equal(r.up, 2); await w.mac.sync(); assert.equal(w.mac.fs.text("메모/내 생각's.md"), "x"); quiet(await w.phone.sync());
  assert.equal([...w.g.items.values()].filter((f) => f.name === "2026-12-31").length, 1); });
test("both sides edited: both texts survive everywhere", async () => { const w = world(); await w.phone.sync(); await w.mac.sync(); const p = D + "[Claude] 장보기 할 일.md";
  w.phone.fs.put(p, "폰에서"); w.mac.fs.put(p, "맥에서"); await w.mac.sync(); const r = await w.phone.sync(); assert.equal(r.conflicts.length, 1);
  assert.equal(w.phone.fs.text(p), "맥에서"); const c = D + "[Claude] 장보기 할 일 (충돌 폰 2026-12-31 1040).md"; assert.equal(w.phone.fs.text(c), "폰에서"); assert.equal(w.g.paths()[c], "폰에서");
  await w.mac.sync(); assert.deepEqual(w.mac.fs.all(), w.phone.fs.all()); quiet(await w.phone.sync()); quiet(await w.mac.sync()); });
test("same edit on both sides is no conflict", async () => { const w = world(); await w.phone.sync(); w.a.data = Buffer.from("같음"); w.phone.fs.put(D + w.a.name, "같음"); quiet(await w.phone.sync()); });
test("deleting here asks first; restore and trash both work", async () => { const w = world(); await w.phone.sync(); const p = D + w.a.name; w.phone.fs.f.delete(p);
  let r = await w.phone.sync(); assert.deepEqual(r.deletedHere, [p]); assert.equal(w.a.trashed, false); w.phone.restart(); r = await w.phone.sync(); assert.deepEqual(r.deletedHere, [p]);
  await w.phone.eng.resolveDeleted([p], "restore"); await w.phone.sync(); assert.equal(w.phone.fs.text(p), "# 하나\n");
  w.phone.fs.f.delete(p); await w.phone.sync(); await w.phone.eng.resolveDeleted([p], "trash"); assert.equal(w.a.trashed, true); quiet(await w.phone.sync()); });
test("deleted here but changed on Drive comes back, before and after the question", async () => { const w = world(); await w.phone.sync(); const p = D + w.a.name; w.phone.fs.f.delete(p); w.a.data = Buffer.from("새 내용");
  await w.phone.sync(); assert.equal(w.phone.fs.text(p), "새 내용"); w.phone.fs.f.delete(p); await w.phone.sync(); w.a.data = Buffer.from("또 바뀜");
  const pr = await w.phone.eng.resolveDeleted([p], "trash"); assert.equal(pr.length, 1); assert.equal(w.a.trashed, false); await w.phone.sync(); assert.equal(w.phone.fs.text(p), "또 바뀜"); });
test("deleted on Drive: unchanged copy goes to the vault trash, edited copy is kept", async () => { const w = world(); await w.phone.sync(); w.a.trashed = w.b.trashed = true; w.phone.fs.put(D + w.b.name, "내가 고침");
  const r = await w.phone.sync(); assert.equal(r.trashedHere, 1); assert.ok(w.phone.fs.trashed.has(D + w.a.name)); assert.equal(w.phone.fs.text(D + w.b.name), "내가 고침"); assert.equal(w.g.paths()[D + w.b.name], "내가 고침"); });
test("a list that lags is not a deletion", async () => { const w = world(); await w.phone.sync(); w.g.hidden.add(w.a.id); quiet(await w.phone.sync()); assert.ok(w.phone.fs.text(D + w.a.name)); w.g.hidden.clear(); quiet(await w.phone.sync()); });
test("a temporary Google error is not a deletion", async () => { const w = world(); await w.phone.sync(); w.g.hidden.add(w.a.id);
  const flaky = { name: "t", post: async (_u, b) => ({ status: 200, text: JSON.parse(b).op === "gone" ? '{"ok":false,"error":"server","message":"quota"}' : w.g.call(b) }), get: null };
  const e = new C.Engine(w.phone.fs, new C.AppsScriptRemote("u", KEY, [flaky]), w.phone.eng.state, { device: "폰", now: () => new Date(), save: async () => {} });
  await assert.rejects(e.sync(), /quota/); assert.ok(w.phone.fs.text(D + w.a.name)); });
test("mass disappearance asks first", async () => { const w = world(); for (let i = 0; i < 6; i++) w.g.file(`글${i}.md`, w.d.id, `n${i}`); await w.phone.sync(); w.d.trashed = true;
  let r = await w.phone.sync(); assert.equal(r.vanished.length, 8); assert.equal(w.phone.fs.f.size, 8); const st = JSON.stringify(w.phone.eng.state);
  await w.phone.eng.resolveVanished(r.vanished, "trash"); assert.equal(w.phone.fs.f.size, 0); assert.equal(w.phone.fs.trashed.size, 8);
  const w2 = world(); for (let i = 0; i < 6; i++) w2.g.file(`글${i}.md`, w2.d.id, `n${i}`); await w2.phone.sync(); w2.d.trashed = true; r = await w2.phone.sync(); await w2.phone.eng.resolveVanished(r.vanished, "keep");
  await w2.phone.sync(); assert.equal(Object.keys(w2.g.paths()).length, 8); assert.equal(w2.phone.fs.f.size, 8); });
test("rename here (seen, unseen, whole folder) moves the same Drive file", async () => { const w = world(); await w.phone.sync(); const p = D + w.a.name;
  await w.phone.fs.rename(p, "보관/새 이름.md"); w.phone.eng.noteRename(p, "보관/새 이름.md"); await w.phone.sync(); assert.equal(w.g.paths()["보관/새 이름.md"], "# 하나\n"); assert.equal(w.a.name, "새 이름.md"); quiet(await w.phone.sync());
  await w.phone.fs.rename("보관/새 이름.md", "보관/또.md"); await w.phone.sync(); assert.equal(w.a.name, "또.md"); assert.equal(w.a.trashed, false); quiet(await w.phone.sync());
  await w.phone.fs.rename("보관/또.md", "서랍/또.md"); w.phone.eng.noteRename("보관", "서랍"); w.phone.fs.put("서랍/또.md", "고치고 옮김"); await w.phone.sync(); assert.equal(w.g.paths()["서랍/또.md"], "고치고 옮김"); quiet(await w.phone.sync()); await w.mac.sync(); assert.deepEqual(w.mac.fs.all(), w.phone.fs.all()); });
test("names swapped on Drive, and one name wanted by two files, all settle with nothing lost", async () => { const w = world(); await w.phone.sync(); [w.a.name, w.b.name] = [w.b.name, w.a.name]; let r = await w.phone.sync(); assert.deepEqual(r.problems, []); assert.deepEqual(w.phone.fs.all(), w.g.paths()); quiet(await w.phone.sync());
  await w.mac.sync(); await w.phone.fs.rename(D + w.a.name, "하나.md"); await w.mac.fs.rename(D + w.b.name, "하나.md"); await w.mac.sync(); r = await w.phone.sync(); assert.deepEqual(r.problems, []); await w.mac.sync(); await w.phone.sync(); assert.equal(Object.keys(w.g.paths()).length, 2); assert.deepEqual(w.phone.fs.all(), w.g.paths()); assert.deepEqual(w.mac.fs.all(), w.g.paths());
  w.a.name = "겹침.md"; w.a.parents = [ROOT]; w.phone.fs.put("겹침.md", "폰의 새 글"); r = await w.phone.sync(); assert.deepEqual(r.problems, []); assert.equal(w.phone.fs.text("겹침.md"), w.a.data.toString()); assert.ok(Object.values(w.g.paths()).includes("폰의 새 글")); quiet(await w.phone.sync()); });
test("rename on Drive renames here, with an edit kept", async () => { const w = world(); await w.phone.sync(); w.a.name = "바뀐 이름.md"; w.phone.fs.put(D + "[Claude] 장보기 할 일.md", "고침"); await w.phone.sync();
  assert.equal(w.phone.fs.text(D + "바뀐 이름.md"), "고침"); assert.equal(w.a.data.toString(), "고침"); quiet(await w.phone.sync()); });
test("twins and names the phone cannot store get their own local names; Drive names stay", async () => { const w = world(); w.g.file("같은.md", w.d.id, "1"); w.g.file("같은.md", w.d.id, "2"); w.g.file("왜? a/b: \"c\".md", w.d.id, "3"); w.g.file("가".repeat(120) + ".md", w.d.id, "4"); w.g.file("노트.md".normalize("NFD"), w.d.id, "5"); w.g.file("Readme.md", w.d.id, "6"); w.g.file("README.md", w.d.id, "7");
  const before = JSON.stringify([...w.g.items.values()].map((f) => f.name)); const r = await w.phone.sync(); assert.equal(r.down, 9); assert.equal(w.phone.fs.f.size, 9); quiet(await w.phone.sync()); assert.equal(JSON.stringify([...w.g.items.values()].map((f) => f.name)), before);
  for (const p of w.phone.fs.f.keys()) { assert.doesNotMatch(p.replaceAll("/", ""), /[\\:*?"<>|]/); assert.ok(Buffer.byteLength(p.split("/").pop()) <= 255); } assert.equal(w.phone.fs.text(D + "왜？ a／b： ＂c＂.md"), "3");
  w.phone.fs.put(D + "왜？ a／b： ＂c＂.md", "3+"); await w.phone.sync(); assert.equal([...w.g.items.values()].find((f) => f.name.startsWith("왜?")).data.toString(), "3+"); });
test("Google Docs, hidden, oversized and unknown files are left alone", async () => { const w = world(); w.g.add({ name: "구글 문서", mimeType: "application/vnd.google-apps.document", parents: [w.d.id] }); w.g.file("a.exe", w.d.id, "x"); w.g.file(".숨김.md", w.d.id, "x");
  const big = w.g.file("큰.pdf", w.d.id, "x"); big.data = Buffer.alloc(16 * 1024 * 1024); const r = await w.phone.sync(); assert.equal(r.down, 2); assert.equal(r.skipped.length, 4); w.phone.fs.put("b.zip", "z"); w.phone.fs.put(".obsidian/x.md", "비밀"); await w.phone.sync(); assert.equal(Object.keys(w.g.paths()).length, 5); });
test("existing local files on first connect: same is linked, different is kept twice", async () => { const w = world(); w.phone.fs.put(D + w.a.name, "# 하나\n"); w.phone.fs.put(D + w.b.name, "내 것"); const r = await w.phone.sync(); assert.equal(r.conflicts.length, 1); assert.equal(w.phone.fs.f.size, 3); assert.equal(Object.keys(w.g.paths()).length, 3);
  w.phone.forget(); quiet(await w.phone.sync()); });
test("typing is never overwritten; an edit during download or upload is kept", async () => { const w = world(); await w.phone.sync(); const p = D + w.a.name; w.a.data = Buffer.from("드라이브 새 글"); w.phone.fs.typing.add(p); quiet(await w.phone.sync()); assert.equal(w.phone.fs.text(p), "# 하나\n"); w.phone.fs.typing.clear();
  w.phone.fs.hook = (q) => { if (q === p) { w.phone.fs.hook = null; w.phone.fs.put(p, "그 순간 고침"); } }; await w.phone.sync(); assert.equal(w.phone.fs.text(p), "그 순간 고침"); const r = await w.phone.sync(); assert.equal(r.conflicts.length, 1); assert.ok(Object.values(w.g.paths()).includes("그 순간 고침")); assert.ok(Object.values(w.g.paths()).includes("드라이브 새 글")); });
test("Drive changing between list and upload is caught by the script", async () => { const w = world(); await w.phone.sync(); const p = D + w.a.name; w.phone.fs.put(p, "폰");
  const race = { name: "t", post: async (_u, b) => { if (JSON.parse(b).op === "put" && JSON.parse(b).id === w.a.id) w.a.data = Buffer.from("찰나"); return { status: 200, text: w.g.call(b) }; } };
  const e = new C.Engine(w.phone.fs, new C.AppsScriptRemote("u", KEY, [race]), w.phone.eng.state, { device: "폰", now: () => new Date(), save: async () => {} }); await e.sync(); assert.equal(w.a.data.toString(), "찰나"); assert.equal(w.phone.fs.text(p), "폰"); await w.phone.sync(); assert.deepEqual(Object.values(w.g.paths()).filter((t) => t === "폰" || t === "찰나").length, 2); });
test("a lost answer or a cut at any point never loses or doubles a text", async () => { for (let cut = 1; cut < 9; cut++) for (const lost of [true, false]) { const w = world(); await w.phone.sync(); await w.mac.sync(); const p = D + w.a.name; w.phone.fs.put(p, "폰 글"); w.phone.fs.put("새.md", "새 글"); w.a.data = Buffer.from("드라이브 글"); w.g.file("도착.md", w.d.id, "도착"); let n = 0;
  const http = { name: "t", post: async (_u, b) => { const hit = ++n === cut; if (hit && !lost) throw new Error("net"); const text = w.g.call(b); if (hit) throw new Error("net"); return { status: 200, text }; } }; let saved = JSON.stringify(w.phone.eng.state);
  const e = new C.Engine(w.phone.fs, new C.AppsScriptRemote("u", KEY, [http]), JSON.parse(saved), { device: "폰", now: () => new Date(2026, 11, 31, 10, 40), save: async (s) => { saved = JSON.stringify(s); } }); await e.sync().catch(() => {});
  const e2 = new C.Engine(w.phone.fs, new C.AppsScriptRemote("u", KEY, [ok(w.g)]), JSON.parse(saved), { device: "폰", now: () => new Date(2026, 11, 31, 10, 45), save: async () => {} }); await e2.sync(); quiet(await e2.sync());
  const all = Object.values(w.g.paths()).sort(); assert.deepEqual(all, ["도착", "둘 😀\r\n", "드라이브 글", "새 글", "폰 글"].sort(), `cut ${cut} ${lost}`); assert.deepEqual(w.phone.fs.all(), w.g.paths()); } });
test("the script guards key, folder and hard deletes", async () => { const w = world(); const out = w.g.file("비밀.md", "MYDRIVE", "밖"); const c = (o) => JSON.parse(w.g.call(JSON.stringify(o)));
  assert.equal(c({ op: "list" }).error, "auth"); assert.equal(c({ op: "list", key: "b".repeat(64) }).error, "auth"); const k = { key: KEY };
  assert.equal(c({ ...k, op: "get", ids: [out.id] }).files[0].gone, true); assert.equal(c({ ...k, op: "put", id: out.id, b64: "eA==", md5: "x", expect: "y" }).gone, true); assert.equal(c({ ...k, op: "trash", id: out.id, expect: C.md5(out.data) }).gone, true); assert.equal(c({ ...k, op: "move", id: out.id, name: "x" }).gone, true);
  assert.equal(c({ ...k, op: "put", parent: "MYDRIVE", name: "x.md", mime: "text/markdown", b64: "eA==", md5: C.md5(Buffer.from("x")) }).ok, false); assert.equal(c({ ...k, op: "move", id: w.a.id, parent: "MYDRIVE", name: "x.md" }).ok, false); assert.equal(c({ ...k, op: "trash", id: w.d.id, expect: null }).gone, true); assert.equal(out.data.toString(), "밖"); assert.equal(out.trashed, false);
  w.g.items.get(ROOT).trashed = true; assert.equal(c({ ...k, op: "list" }).error, "root"); });
test("transport: redirect by hand, fallback, no stray hosts, plain errors", async () => { const w = world(); let seen = [];
  const redirect = { name: "a", post: async () => ({ status: 302, text: "", location: "https://script.googleusercontent.com/x" }), get: async (u) => { seen.push(u); return { status: 200, text: '{"ok":true,"folder":"f"}' }; } };
  assert.equal((await new C.AppsScriptRemote("u", KEY, [redirect]).ping()).name, "f"); const evil = { ...redirect, post: async () => ({ status: 302, text: "", location: "https://script.googleusercontent.com.evil.com/x" }), get: async () => assert.fail() };
  await assert.rejects(new C.AppsScriptRemote("u", KEY, [evil]).ping(), /302/); const html = { name: "h", post: async () => ({ status: 200, text: "<html>" }), get: null }; assert.equal((await new C.AppsScriptRemote("u", KEY, [html, ok(w.g)]).ping()).name, "sample_drive"); await assert.rejects(new C.AppsScriptRemote("u", "c".repeat(64), [html, ok(w.g)]).ping(), /열쇠/);
  assert.equal(C.deploymentId("https://script.google.com/macros/s/AKfycbxxxxxxxxxxxxxxxxxxxx/exec"), "AKfycbxxxxxxxxxxxxxxxxxxxx"); for (const u of ["https://script.google.com/macros/s/AKfycbxxxxxxxxxxxxxxxxxxxx/dev", "https://evil.com/macros/s/AKfycbxxxxxxxxxxxxxxxxxxxx/exec", "https://script.google.com.evil.com/macros/s/AKfycbxxxxxxxxxxxxxxxxxxxx/exec"]) assert.equal(C.deploymentId(u), null);
  const pc = C.packCode("AKfycbxxxxxxxxxxxxxxxxxxxx", KEY); assert.deepEqual(C.unpackCode(pc), { id: "AKfycbxxxxxxxxxxxxxxxxxxxx", key: KEY }); });
test("a year of folders stays cheap", async () => { const g = fakeGoogle(); for (let m = 1; m <= 12; m++) { const mf = g.folder(`2027-${m}`); for (let d = 1; d <= 30; d++) { const f = g.folder(`2027-${m}-${d}`, mf.id); for (let k = 0; k < 4; k++) g.file(`글${k}.md`, f.id, `${m}${d}${k}`); } } const d = device(g); await d.sync(); assert.equal(d.fs.f.size, 1440); quiet(await d.sync()); });
test("random edits on three sides always converge without losing a text", async () => { let seed = Number(process.env.SEED ?? 7); const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let round = 0; round < Number(process.env.ROUNDS ?? 150); round++) { const w = world(); const devs = [w.phone, w.mac]; const live = new Set(); let t = 0; await w.phone.sync(); await w.mac.sync();
    for (let step = 0; step < 12; step++) { const d = devs[rnd(2)], ps = [...d.fs.f.keys()], text = `글 ${round}-${++t}`; const p = ps[rnd(ps.length)];
      switch (rnd(6)) { case 0: live.delete(d.fs.text(p)); d.fs.put(p, text); live.add(text); break; case 1: { const q = `새 ${rnd(4)}.md`; live.delete(d.fs.text(q)); d.fs.put(q, text); live.add(text); break; }
        case 2: { const q = `옮김/${rnd(5)}.md`; if (!d.fs.f.has(q)) { await d.fs.rename(p, q); if (rnd(2)) d.eng.noteRename(p, q); } break; }
        case 3: { const fsx = [...w.g.items.values()].filter((f) => f.data && !f.trashed); const f = fsx[rnd(fsx.length)]; live.delete(f.data.toString()); f.data = Buffer.from(text); live.add(text); break; }
        default: await d.sync(); } }
    // A note renamed AND rewritten between two rounds looks like "deleted + new": the plugin asks; answer "restore".
    for (let i = 0; i < 6; i++) for (const d of devs) { const r = await d.sync(); assert.deepEqual(r.problems.filter((t) => !/막 생겨서/.test(t)), []); if (r.deletedHere.length) await d.eng.resolveDeleted(r.deletedHere, "restore"); assert.equal(d.fs.trashed.size, 0); }
    const end = new Set(Object.values(w.g.paths())); for (const x of live) assert.ok(end.has(x), `lost ${x} in round ${round}`);
    for (const d of devs) quiet(await d.sync());
    assert.deepEqual(w.phone.fs.all(), w.g.paths(), `round ${round}`); assert.deepEqual(w.mac.fs.all(), w.g.paths()); } });
