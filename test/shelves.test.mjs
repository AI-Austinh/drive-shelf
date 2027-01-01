// Several folders: updating from 1.1, adding a folder, one folder failing, and folders that must not be mixed up.
// OLD_MAIN=path/to/1.1.0/main.js runs the real 1.1.0 for the "before"; otherwise its files are written in its format.
import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import { world } from "./obsidian-mock.mjs"; import { DEPLOY, ROOT, google, mainJs, setUp, until } from "./helpers.mjs";
const TWO = "SECONDFOLDER_0123456789abcdef", oldGas = fs.readFileSync(new URL("./v1/Code.gs", import.meta.url), "utf8");
const oldMain = process.env.OLD_MAIN ? fs.readFileSync(process.env.OLD_MAIN, "utf8") : null;
const PHOTO = "그림 - 두 번째 (긴 제목과 괄호).jpg", jpg = Buffer.from([255, 216, 255, 0, 1, 2, 250]);
const DIR = ".obsidian/plugins/drive-shelf/";
const idle = (d) => until(() => !d.plugin.running, "idle");
const sync = async (d, hand = false) => { await idle(d); await d.plugin.sync(hand); await idle(d); };
const zero = (d) => { const r = d.plugin.report; assert.equal(JSON.stringify([r.down, r.up, r.moved, r.trashedHere, r.conflicts, r.deletedHere, r.vanished, r.problems]), "[0,0,0,0,[],[],[],[]]"); };
const only = (o, dir) => Object.fromEntries(Object.entries(o).filter(([p]) => p.startsWith(dir + "/")));
const under = (g, root) => { const f = (x) => x.id === root ? "" : f(g.items.get(x.parents[0])) + "/" + x.name; const inn = (x) => x && !x.trashed && (x.id === root || inn(g.items.get(x.parents[0])));
  return Object.fromEntries([...g.items.values()].filter((x) => x.data && inn(x)).map((x) => [f(x).slice(1), x.data.toString()]).sort()); };
const reopen = async (d, opt, js = mainJs) => { const n = world({ ...opt, mainJs: js, disk: d.disk, local: d.local, secrets: d.secrets, seed: Object.fromEntries([...d.tree.values()].filter((f) => f.data).map((f) => [f.path, f.data])) });
  // Same files with the same times as before the restart.
  for (const [p, f] of d.tree) if (f.data) n.tree.get(p).stat = { ...f.stat }; await n.start(); return n; };
/** The script as 1.1 made it: one folder, same key fingerprint. */
const asOld = (script) => oldGas.replace("__ROOT_ID__", ROOT).replace("__KEY_HASH__", /KEY_HASH = '([0-9a-f]{64})'/.exec(script)[1]);
function toV1(d) { // what 1.1.0 leaves on disk
  const s = JSON.parse(d.disk.get(DIR + "data.json")), f = s.folders[0], phone = d.phone;
  d.disk.set(DIR + "data.json", JSON.stringify({ deploy: s.deploy, folder: f.folder, root: phone ? "" : f.root, driveName: f.name, minutes: 5 }));
  for (const [p, t] of [...d.disk]) if (p.includes("/state-")) { const x = JSON.parse(t); d.disk.delete(p); d.disk.set(DIR + `state-${d.local.get("drive-shelf-device")}.json`, JSON.stringify({ v: 1, files: x.files, deploy: x.deploy, folder: x.folder })); } }
/** Mac and phone in use with one folder and the old script, then closed. */
async function before(t) {
  const gg = await google(t), { g } = gg; g.shelf(TWO, "sample_notes"); const pics = g.folder("사진", TWO);
  for (let i = 0; i < 9; i++) g.file(`글 ${i}.md`, g.folder(`날 ${i}`).id, `내용 ${i}`);
  g.file("생각.md", TWO, `![[${PHOTO}]]\n[[생각 (원본)]]`); g.file("생각 (원본).md", TWO, "원본"); g.add({ name: PHOTO, mimeType: "image/jpeg", parents: [pics.id], data: jpg });
  const js = oldMain ?? mainJs, opt = { requestUrl: gg.manual, fetchImpl: gg.viaFetch }, seed = { "내 노트.md": "그대로" };
  const mac = world({ ...opt, mainJs: js, seed }); await mac.start();
  const call = g.call; g.call = (b, s) => call(b, s.includes("ROOT_IDS") ? asOld(s) : s); await setUp(mac, gg); g.call = call;
  const script = asOld(mac.clip.text); gg.deploy = (s) => { gg.g.live = (b) => call(b, s); }; gg.deploy(script);
  await mac.press(mac.row("다른 기기"), "QR 보기"); await mac.press(mac.modals.at(-1).contentEl, "코드 복사");
  const phone = world({ ...opt, mainJs: js, mobile: true, seed }); await phone.start(); phone.phone = true; phone.plugin.links["drive-shelf"]({ c: mac.clip.text }); await phone.press(phone.modals.at(-1).contentEl, "연결하기"); await until(() => phone.plugin.report, "phone");
  await sync(mac); await sync(phone); assert.equal(Object.keys(only(phone.files(), "sample_drive")).length, 9); if (!oldMain) { toV1(mac); toV1(phone); }
  assert.ok(!("folders" in JSON.parse(mac.disk.get(DIR + "data.json")))); return { gg, g, opt, mac, phone, old: script }; }
async function add(mac, gg) { await mac.type(mac.row("폴더 더하기"), `https://drive.google.com/drive/folders/${TWO}`); await mac.press(mac.row("폴더 더하기"), "더하기"); await mac.press(mac.row("1. 새 스크립트"), "복사"); return mac.clip.text; }
/** Both devices on the new version, both folders in use. */
async function both(t) { const b = await before(t); const mac = await reopen(b.mac, b.opt), phone = await reopen(b.phone, { ...b.opt, mobile: true }); await sync(mac); await sync(phone);
  const script = await add(mac, b.gg); b.gg.deploy(script); await sync(mac, true); await sync(phone); return { ...b, mac, phone, script }; }

test("update from 1.1: nothing moves, then a second folder joins on both devices by itself", async (t) => { const b = await before(t), { gg, g } = b; const drive = under(g, ROOT), files = b.mac.files(), pfiles = b.phone.files();
  const mac = await reopen(b.mac, b.opt), phone = await reopen(b.phone, { ...b.opt, mobile: true });
  for (const [d, was] of [[mac, files], [phone, pfiles]]) { await until(() => d.plugin.report, "after update"); await idle(d); zero(d); assert.deepEqual(d.files(), was); assert.equal(d.modals.length, 0); assert.equal(d.plugin.settings.folders[0].root, ROOT); assert.equal(d.plugin.settings.folders.length, 1);
    const states = [...d.disk.keys()].filter((p) => p.includes("/state-")); assert.equal(states.length, 1); assert.match(states[0], new RegExp(ROOT)); assert.equal(Object.keys(JSON.parse(d.disk.get(states[0])).files).length, 9); }
  assert.deepEqual(under(g, ROOT), drive); assert.equal(phone.secrets.get("drive-shelf-key"), mac.secrets.get("drive-shelf-key"));
  // the address is in, but Google still runs the old script: the first folder goes on as before
  const script = await add(mac, gg); await mac.press(mac.row("3. 확인"), "확인"); await idle(mac); zero(mac); assert.match(mac.notices.at(-1), /새 버전으로 배포/); assert.deepEqual(mac.files(), files); assert.equal(mac.modals.length, 0);
  assert.ok(script.includes(`'${ROOT},${TWO}'`)); assert.equal(/KEY_HASH = '(.*)'/.exec(script)[1], /KEY_HASH = '(.*)'/.exec(b.old)[1]); // same key: no new QR
  gg.deploy(script); await mac.press(mac.row("3. 확인"), "확인"); await idle(mac); await sync(phone);
  for (const d of [mac, phone]) { assert.equal(d.modals.length, 0); const f = d.files(); assert.deepEqual(only(f, "sample_drive"), only(files, "sample_drive")); assert.equal(f["내 노트.md"], "그대로");
    assert.deepEqual(Object.keys(only(f, "sample_notes")).sort(), ["sample_notes/사진/" + PHOTO, "sample_notes/생각 (원본).md", "sample_notes/생각.md"].sort()); assert.ok(d.tree.get("sample_notes/사진/" + PHOTO).data.equals(jpg)); assert.equal(f["sample_notes/생각.md"], `![[${PHOTO}]]\n[[생각 (원본)]]`); }
  assert.ok(!mac.row("3. 확인")); await sync(mac); await sync(phone); zero(mac); zero(phone);
  // edits on either side land in the right folder
  phone.set("sample_notes/생각.md", "폰에서"); phone.set("sample_drive/날 1/글 1.md", "폰에서 1"); await sync(phone); await sync(mac); assert.equal(mac.files()["sample_notes/생각.md"], "폰에서"); assert.equal(mac.files()["sample_drive/날 1/글 1.md"], "폰에서 1");
  mac.set("sample_notes/새 글.md", "맥에서"); await sync(mac); await sync(phone); assert.equal(under(g, TWO)["새 글.md"], "맥에서"); assert.equal(under(g, ROOT)["새 글.md"], undefined); assert.equal(phone.files()["sample_notes/새 글.md"], "맥에서");
  const again = await reopen(phone, { ...b.opt, mobile: true }); await until(() => again.plugin.report, "restart"); await idle(again); zero(again); assert.equal(again.modals.length, 0); });

test("devices update in any order: 1.1 keeps its folder with the new script", async (t) => { const b = await before(t), { gg, g } = b; const mac = await reopen(b.mac, b.opt); await sync(mac); gg.deploy(await add(mac, gg)); await sync(mac, true); assert.ok(mac.files()["sample_notes/생각.md"]);
  const list = (o) => JSON.parse(g.live(JSON.stringify({ key: mac.secrets.get("drive-shelf-key"), ...o }))); assert.equal(list({ op: "ping" }).folder, "sample_drive"); assert.equal(list({ op: "list" }).root, ROOT); assert.equal(list({ op: "list" }).files.length, 9);
  if (oldMain) { const p = await reopen(b.phone, { ...b.opt, mobile: true }, oldMain); await sync(p); zero(p); p.set("sample_drive/날 2/글 2.md", "옛 폰"); await sync(p); await sync(mac); assert.equal(mac.files()["sample_drive/날 2/글 2.md"], "옛 폰"); b.phone = p; if (!p.phone) p.phone = true; }
  // the phone was asleep during all of this and updates last, straight onto the new script
  const phone = await reopen(b.phone, { ...b.opt, mobile: true }); await sync(phone); assert.equal(phone.modals.length, 0); assert.deepEqual(phone.files(), mac.files()); assert.equal(phone.plugin.settings.folders.map((f) => f.root).join(), `${ROOT},${TWO}`); await sync(phone); zero(phone); });

if (oldMain) test("going back to 1.1.0 is safe", async (t) => { const { mac, opt, g } = await both(t); const was = mac.files(), drive = under(g, ROOT); const d = await reopen(mac, opt, oldMain); await sync(d); zero(d); assert.deepEqual(d.files(), was); assert.deepEqual(under(g, ROOT), drive); assert.equal(d.modals.length, 0);
  const n = await reopen(d, opt); await sync(n); zero(n); assert.equal(n.modals.length, 0); assert.deepEqual(n.files(), was); });

for (const [bad, good, badDir, goodDir] of [[TWO, ROOT, "sample_notes", "sample_drive"], [ROOT, TWO, "sample_drive", "sample_notes"]]) test(`${badDir} fails, ${goodDir} goes on, and it recovers`, async (t) => { const { gg, g, mac, phone, script } = await both(t); const was = mac.files();
  const check = async (what, re) => { const txt = `${what}`; phone.set(`${goodDir}/살아 있음.md`, txt); await sync(phone); await sync(mac); assert.equal(mac.files()[`${goodDir}/살아 있음.md`], txt, what); assert.deepEqual(only(mac.files(), badDir), only(was, badDir), what); assert.deepEqual(only(phone.files(), badDir), only(was, badDir)); assert.equal(mac.modals.length, 0, what); assert.match(mac.plugin.status, new RegExp(badDir)); assert.match(mac.row(badDir).textContent, re); };
  g.items.get(bad).trashed = true; await check("휴지통", /찾지 못했어요/); g.items.get(bad).trashed = false; await sync(mac); assert.match(mac.plugin.status, /^\d\d:\d\d에 맞췄어요\.$/); zero(mac);
  const live = g.live; g.live = (x) => { const o = JSON.parse(x); return o.root === bad ? JSON.stringify({ ok: false, error: "server", message: "Service error" }) : live(x); }; await check("서버 오류", /Service error/);
  const n = mac.notices.length; await sync(mac); assert.equal(mac.notices.length, n); // said once, not every five minutes
  gg.deploy(script.replace(`${ROOT},${TWO}`, good)); await check("스크립트에서 빠짐", /구글 스크립트에 이 폴더가/); gg.deploy(script); await sync(mac, true); await sync(phone); zero(mac); });

test("mass deletion in one folder asks about that folder alone; questions carry the folder", async (t) => { const { g, mac, phone } = await both(t); for (const x of g.items.values()) if (/^글 /.test(x.name)) x.trashed = true; mac.set("sample_notes/생각.md", "고침"); await sync(mac); assert.equal(mac.modals.length, 1); const m = mac.modals[0]; assert.match(m.titleEl.textContent, /9개가 한꺼번에/); assert.match(m.contentEl.textContent, /sample_drive\/날 0\/글 0\.md/); assert.equal(under(g, TWO)["생각.md"], "고침"); assert.equal(Object.keys(only(mac.files(), "sample_drive")).length, 9);
  await mac.press(m.contentEl, "드라이브에 다시 올리기"); await until(() => Object.keys(under(g, ROOT)).length === 9, "back up"); await idle(mac);
  await phone.vault.trash(phone.tree.get("sample_notes/생각 (원본).md"), false); await sync(phone); const q = phone.modals.at(-1); assert.match(q.contentEl.textContent, /sample_notes\/생각 \(원본\)\.md/); await phone.press(q.contentEl, "드라이브 휴지통으로"); await until(() => !under(g, TWO)["생각 (원본).md"], "trash"); });

test("moving a note between the folders keeps it once, on either side", async (t) => { const { g, mac, phone } = await both(t); const x = [...g.items.values()].find((f) => f.name === "글 3.md"); x.parents = [TWO]; await sync(mac); await sync(phone); for (const d of [mac, phone]) { assert.equal(d.files()["sample_notes/글 3.md"], "내용 3"); assert.equal(d.files()["sample_drive/날 3/글 3.md"], undefined); assert.equal(d.modals.length, 0); }
  await mac.vault.rename(mac.tree.get("sample_notes/생각.md"), "sample_drive/생각.md"); await sync(mac); assert.ok(under(g, ROOT)["생각.md"]); assert.match(mac.modals.at(-1).contentEl.textContent, /sample_notes\/생각\.md/); assert.ok(under(g, TWO)["생각.md"]); });

test("a vault folder of the same name is joined only after a yes; a nested or repeated folder is refused", async (t) => { const b = await before(t), { gg, g } = b; const mac = await reopen(b.mac, b.opt); await sync(mac); await mac.vault.createFolder("sample_notes"); mac.set("sample_notes/내 것.md", "사적"); gg.deploy(await add(mac, gg)); await sync(mac, true);
  assert.equal(mac.modals.length, 1); assert.deepEqual(only(mac.files(), "sample_notes"), { "sample_notes/내 것.md": "사적" }); assert.equal(under(g, TWO)["내 것.md"], undefined); await sync(mac); assert.equal(mac.modals.length, 1); mac.modals[0].close(); await mac.press(mac.row("새 폴더"), "합치기"); await until(() => under(g, TWO)["내 것.md"], "joined"); await idle(mac); assert.ok(mac.files()["sample_notes/생각.md"]);
  await mac.type(mac.row("폴더 더하기"), TWO); await mac.press(mac.row("폴더 더하기"), "더하기"); assert.match(mac.notices.at(-1), /이미 넣은/); await mac.type(mac.row("폴더 더하기"), "https://evil.example/folders/" + TWO); await mac.press(mac.row("폴더 더하기"), "더하기"); assert.match(mac.notices.at(-1), /주소가 아니에요/);
  const inner = g.shelf("INNERFOLDER_0123456789abcdef", "속", ROOT); await mac.type(mac.row("폴더 더하기"), inner.id); await mac.press(mac.row("폴더 더하기"), "더하기"); await mac.press(mac.row("1. 새 스크립트"), "복사"); gg.deploy(mac.clip.text); await sync(mac, true); assert.match(mac.row("새 폴더").textContent, /바깥 폴더/); assert.equal(mac.plugin.settings.folders.filter((f) => f.folder).length, 2); zero(mac); await mac.press(mac.row("새 폴더"), "넣지 않기"); assert.ok(!mac.row("새 폴더")); });

test("left out on one device: files stay, nothing is asked, and it comes back", async (t) => { const { g, mac, phone, gg } = await both(t); await phone.press(phone.row("sample_drive"), "이 기기에서 빼기"); await idle(phone); const was = only(phone.files(), "sample_drive"); g.file("더.md", ROOT, "더"); await phone.vault.trash(phone.tree.get("sample_drive/날 5/글 5.md"), false); await sync(phone); assert.equal(phone.files()["sample_drive/더.md"], undefined); assert.equal(phone.modals.filter((m) => m.isOpen).length, 0);
  await phone.press(phone.row("스크립트 다시"), "복사"); assert.ok(phone.clip.text.includes(ROOT)); await phone.press(phone.row("sample_drive"), "다시 맞추기"); await idle(phone); await sync(phone); assert.deepEqual(only(phone.files(), "sample_drive"), { ...was, "sample_drive/더.md": "더" }); assert.equal(Object.keys(under(g, ROOT)).length, 10); });

test("the script keeps its folders apart and everything else out", async (t) => { const { g, mac } = await both(t); const key = mac.secrets.get("drive-shelf-key"), c = (o) => JSON.parse(g.live(JSON.stringify({ key, ...o }))); const a = [...g.items.values()].find((f) => f.name === "글 1.md"), out = g.file("밖.md", "MYDRIVE", "밖"); g.shelf("OTHERFOLDER_0123456789abcdef", "other");
  assert.equal(c({ op: "list", root: "OTHERFOLDER_0123456789abcdef" }).error, "unknown_root"); assert.equal(c({ op: "list", root: "" }).error, "unknown_root"); assert.equal(c({ op: "list", root: null }).error, "unknown_root"); assert.equal(c({ op: "get", root: TWO, ids: [a.id] }).files[0].gone, true); assert.equal(c({ op: "get", root: ROOT, ids: [a.id, out.id] }).files.map((f) => !!f.gone).join(), "false,true"); assert.equal(c({ op: "put", root: TWO, parent: ROOT, name: "x.md", mime: "text/markdown", b64: "eA==", md5: "x" }).ok, false); assert.equal(JSON.parse(g.live(JSON.stringify({ op: "list", root: TWO }))).error, "auth"); });

test("401 names the setting to change", async (t) => { const gg = await google(t); const no = async () => ({ status: 401, text: "<html>", headers: {} }); const d = world({ mainJs, requestUrl: no, fetchImpl: async () => { throw new TypeError("x"); } }); await d.start(); await d.type(d.row("1. 드라이브"), ROOT); await d.press(d.row("2. 스크립트"), "복사"); await d.type(d.row("4. 웹 앱"), `https://script.google.com/macros/s/${DEPLOY}/exec`); await d.press(d.row("4. 웹 앱"), "연결"); assert.match(d.notices.at(-1), /배포 관리.*모든 사용자/); });
