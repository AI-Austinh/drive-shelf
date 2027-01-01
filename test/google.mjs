// The real gas/Code.gs runs here against a pretend Drive, so both halves are tested together.
import vm from "node:vm"; import fs from "node:fs"; import crypto from "node:crypto";
export const ROOT = "ROOTROOTROOTROOTROOTROOT", KEY = "a".repeat(64);
const FOLDER = "application/vnd.google-apps.folder";
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");
const signed = (b) => Array.from(b, (x) => (x > 127 ? x - 256 : x));
export function fakeGoogle({ root = ROOT } = {}) {
  const items = new Map(); let n = 0, clock = Date.parse("2026-12-30T00:00:00Z");
  const log = [];
  const add = (o) => { const id = o.id ?? `id${String(++n).padStart(22, "0")}`; clock += 1000;
    items.set(id, { trashed: false, createdTime: new Date(clock).toISOString(), ...o, id }); return items.get(id); };
  add({ id: "MYDRIVE", name: "내 드라이브", mimeType: FOLDER, parents: [] });
  add({ id: root, name: "sample_drive", mimeType: FOLDER, parents: ["MYDRIVE"] });
  const shelf = (id, name, parent = "MYDRIVE") => add({ id, name, mimeType: FOLDER, parents: [parent] });
  const view = (f) => ({ ...f, data: undefined, size: f.data ? String(f.data.length) : undefined, md5Checksum: f.data ? md5(f.data) : undefined });
  // Like the real API: only the fields that were asked for come back.
  const pick = (o, fields, list) => { const want = (list ? /files\(([^)]*)\)/.exec(fields)[1] : fields ?? "id,name,mimeType,kind").split(","); return Object.fromEntries(Object.entries(o).filter(([k]) => want.includes(k))); };
  const need = (id) => { if (!items.has(id)) throw new Error(`API call to drive.files.get failed with error: File not found: ${id}.`); return items.get(id); };
  const hidden = new Set();
  const Drive = { Files: {
    get: (id, o = {}) => { log.push("get"); return pick(view(need(id)), o.fields); },
    list: ({ q, pageSize, pageToken, fields }) => { log.push("list");
      const parents = [...q.matchAll(/'((?:[^'\\]|\\.)*)' in parents/g)].map((m) => m[1]);
      const name = /name = '((?:[^'\\]|\\.)*)'/.exec(q)?.[1]?.replace(/\\(.)/g, "$1");
      const all = [...items.values()].filter((f) => !f.trashed && parents.includes(f.parents[0]) && (name === undefined || f.name === name) && !hidden.has(f.id));
      const at = Number(pageToken ?? 0), size = Math.min(pageSize, 7); // small pages to exercise paging
      return { files: all.slice(at, at + size).map((f) => pick(view(f), fields, true)), nextPageToken: at + size < all.length && fields.includes("nextPageToken") ? String(at + size) : undefined }; },
    create: (r, blob, o = {}) => pick(view(add({ name: r.name, mimeType: r.mimeType, parents: r.parents, ...(blob ? { data: blob.data } : {}) })), o.fields),
    update: (r, id, blob, opt = {}) => { const f = need(id); Object.assign(f, r); if (blob) f.data = blob.data;
      if (opt.addParents) f.parents = [opt.addParents]; return pick(view(f), opt.fields); },
  } };
  const src = fs.readFileSync(new URL("../gas/Code.gs", import.meta.url), "utf8")
    .replace("__ROOT_IDS__", ROOT).replace("__KEY_HASH__", crypto.createHash("sha256").update(KEY).digest("hex"));
  const call = (body, script = src) => { // a fresh script run per request, as at Google
    const ctx = vm.createContext({ Drive,
      DriveApp: { getFileById: (id) => ({ getBlob: () => ({ getBytes: () => signed(need(id).data) }) }) },
      LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
      ContentService: { MimeType: { JSON: 1 }, createTextOutput: (t) => ({ setMimeType: () => t }) },
      Utilities: { DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 },
        computeDigest: (_a, s) => signed(crypto.createHash("sha256").update(s).digest()),
        base64Encode: (b) => Buffer.from(b.map((x) => x & 255)).toString("base64"),
        base64Decode: (s) => signed(Buffer.from(s, "base64")),
        newBlob: (b, mime, name) => ({ data: Buffer.from(b.map((x) => x & 255)), mime, name }) } });
    vm.runInContext(script, ctx); ctx.__b = body;
    return vm.runInContext("doPost({postData:{contents:__b}})", ctx); };
  const folder = (name, parent = root) => add({ name, mimeType: FOLDER, parents: [parent] });
  const file = (name, parent, text, extra = {}) => add({ name, mimeType: "text/markdown", parents: [parent], data: Buffer.from(text), ...extra });
  const paths = () => { const p = (f) => (f.id === root ? "" : (p(items.get(f.parents[0])) + "/" + f.name));
    const under = (f) => f.id === root || (f.parents[0] && !items.get(f.parents[0]).trashed && under(items.get(f.parents[0])));
    return Object.fromEntries([...items.values()].filter((f) => f.data && !f.trashed && under(f)).map((f) => [p(f).slice(1), f.data.toString()]).sort()); };
  return { items, call, folder, file, paths, hidden, log, add, shelf };
}
