// A small stand-in for Obsidian: an in-memory vault, settings screen and dialogs drawn in jsdom.
import { JSDOM } from "jsdom"; import vm from "node:vm"; import fs from "node:fs"; import crypto from "node:crypto";
export function world({ mainJs, requestUrl, fetchImpl, mobile = false, seed = {}, disk = new Map(), local = new Map(), secrets = new Map() }) {
  const dom = new JSDOM("<body></body>", { pretendToBeVisual: true, url: "http://localhost/" }); const w = dom.window;
  const notices = [], opened = [], clip = { text: "" }, modals = [], timers = [];
  const P = w.HTMLElement.prototype;
  const mk = (ns) => function (tag, o = {}) { const e = ns ? w.document.createElementNS("http://www.w3.org/2000/svg", tag) : w.document.createElement(tag);
    if (o.text) e.textContent = o.text; if (o.cls) e.setAttribute("class", o.cls); for (const [k, v] of Object.entries(o.attr ?? {})) e.setAttribute(k, String(v)); this?.appendChild?.(e); return e; };
  P.createEl = mk(false); P.createDiv = function (o) { return this.createEl("div", o); }; P.createSvg = w.SVGElement.prototype.createSvg = mk(true);
  P.empty = function () { this.replaceChildren(); }; P.setText = function (t) { this.textContent = t; }; P.addClass = function (c) { this.classList.add(c); };
  class TAbstractFile { constructor(p) { this.path = p; this.name = p.split("/").pop(); } } class TFile extends TAbstractFile {} class TFolder extends TAbstractFile {}
  const tree = new Map(), on = {}; let clock = 1000;
  const fire = (e, ...a) => (on[e] ?? []).forEach((f) => f(...a));
  const norm = (p) => p.replace(/\u00A0/g, " ").replace(/\/+/g, "/").replace(/^\/|\/$/g, "").normalize("NFC") || "/";
  const ab = (b) => new Uint8Array(b).slice().buffer;
  const bad = /[\\:*?"<>|]/;
  const adapter = { exists: async (p) => disk.has(p) || tree.has(p), read: async (p) => { if (!disk.has(p)) throw new Error("ENOENT " + p); return disk.get(p); }, write: async (p, t) => { disk.set(p, t); }, remove: async (p) => { if (!disk.delete(p)) throw new Error("ENOENT " + p); } };
  const set = (p, data) => { if (bad.test(p)) throw new Error("File name cannot contain " + p); let f = tree.get(p); const fresh = !f; if (fresh) { const dir = p.split("/").slice(0, -1).join("/"); if (dir && !(tree.get(dir) instanceof TFolder)) throw new Error("no folder " + dir); f = new TFile(p); tree.set(p, f); }
    f.data = Buffer.from(data); f.stat = { size: f.data.length, mtime: ++clock }; fire(fresh ? "create" : "modify", f); return f; };
  const vault = { adapter, trashed: new Map(), on: (e, f) => ((on[e] ??= []).push(f), {}), getFiles: () => [...tree.values()].filter((f) => f instanceof TFile), getAbstractFileByPath: (p) => tree.get(p) ?? null,
    createFolder: async (p) => { if (tree.has(p)) throw new Error("Folder already exists."); tree.set(p, new TFolder(p)); }, createBinary: async (p, b) => { if (tree.has(p)) throw new Error("File already exists."); return set(p, new Uint8Array(b)); },
    readBinary: async (f) => ab(f.data), modifyBinary: async (f, b) => { set(f.path, new Uint8Array(b)); }, process: async (f, fn) => { const t = new TextDecoder().decode(f.data); const n = fn(t); if (n !== t) set(f.path, Buffer.from(n)); return n; },
    rename: async (f, to) => { if (tree.has(to)) throw new Error("Destination file already exists!"); const old = f.path; tree.delete(old); f.path = to; tree.set(to, f); fire("rename", f, old); }, trash: async (f, sys) => { if (sys) throw new Error("system trash"); vault.trashed.set(f.path, f.data); tree.delete(f.path); fire("delete", f); } };
  const app = { vault, workspace: { onLayoutReady: (f) => { app.ready = f; }, on: (e, f) => ((on[e] ??= []).push(f), {}), getLeaf: () => ({ openFile: async () => {} }) }, secretStorage: { getSecret: (k) => secrets.get(k) ?? null, setSecret: (k, v) => { if (!/^[a-z0-9-]+$/.test(k)) throw new Error("bad id"); secrets.set(k, v); } },
    loadLocalStorage: (k) => local.get(k) ?? null, saveLocalStorage: (k, v) => { v === null ? local.delete(k) : local.set(k, v); } };
  class Modal { constructor(a) { this.app = a; this.titleEl = w.document.createElement("h2"); this.contentEl = w.document.createElement("div"); } open() { modals.push(this); this.isOpen = true; w.document.body.append(this.titleEl, this.contentEl); this.onOpen(); } close() { this.isOpen = false; this.titleEl.remove(); this.contentEl.remove(); this.onClose(); } }
  class Notice { constructor(m) { notices.push(m); } }
  class Btn { constructor(el) { this.buttonEl = el.createEl("button"); } setButtonText(t) { this.buttonEl.textContent = t; return this; } setCta() { this.buttonEl.classList.add("mod-cta"); return this; } onClick(f) { this.buttonEl.onclick = f; return this; } }
  class Txt { constructor(el) { this.inputEl = el.createEl("input"); } setPlaceholder(t) { this.inputEl.placeholder = t; return this; } setValue(v) { this.inputEl.value = v; return this; } onChange(f) { this.inputEl.oninput = () => f(this.inputEl.value); return this; } }
  class Drop { constructor(el) { this.selectEl = el.createEl("select"); } addOptions(o) { for (const [k, v] of Object.entries(o)) this.selectEl.createEl("option", { text: v, attr: { value: k } }); return this; } setValue(v) { this.selectEl.value = v; return this; } onChange(f) { this.selectEl.onchange = () => f(this.selectEl.value); return this; } }
  class Setting { constructor(el) { this.settingEl = el.createDiv({ cls: "setting-item" }); this.nameEl = this.settingEl.createDiv({ cls: "name" }); this.descEl = this.settingEl.createDiv({ cls: "desc" }); } setName(t) { this.nameEl.textContent = t; return this; } setDesc(t) { this.descEl.textContent = t; return this; } setHeading() { this.settingEl.classList.add("heading"); return this; }
    addButton(f) { f(new Btn(this.settingEl)); return this; } addText(f) { f(new Txt(this.settingEl)); return this; } addDropdown(f) { f(new Drop(this.settingEl)); return this; } }
  class PluginSettingTab { constructor(a) { this.app = a; this.containerEl = w.document.createElement("div"); } hide() { this.containerEl.empty(); } }
  const manifest = { ...JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url))), dir: ".obsidian/plugins/drive-shelf" }, dataPath = manifest.dir + "/data.json";
  class Plugin { constructor() { this.app = app; this.manifest = manifest; this.commands = {}; this.links = {}; } async loadData() { return disk.has(dataPath) ? JSON.parse(disk.get(dataPath)) : null; } async saveData(d) { disk.set(dataPath, JSON.stringify(d)); }
    addSettingTab(t) { this.tabX = t; } addRibbonIcon(_i, _t, f) { this.ribbon = f; } addStatusBarItem() { if (mobile) throw new Error("no status bar on mobile"); return w.document.createElement("div"); } addCommand(c) { this.commands[c.id] = c; } registerObsidianProtocolHandler(a, f) { this.links[a] = f; } registerEvent() {} registerDomEvent(el, e, f) { el.addEventListener(e, f); } registerInterval() {} }
  const obsidian = { MarkdownView: class {}, Notice, Platform: { isMobile: mobile, isPhone: mobile, isAndroidApp: mobile, isMacOS: !mobile }, Plugin, TFile, TFolder, PluginSettingTab, Setting, Modal, normalizePath: norm, requestUrl,
    debounce: (f) => { const d = () => { d.waiting = true; }; d.flush = () => { if (d.waiting) { d.waiting = false; f(); } }; timers.push(d); return d; } };
  const mod = { exports: {} };
  w.setInterval = () => 1; Object.defineProperty(w.navigator, "clipboard", { value: { writeText: async (t) => { clip.text = t; } } }); w.open = (u) => opened.push(u);
  const ctx = vm.createContext({ module: mod, exports: mod.exports, require: (n) => { if (n !== "obsidian") throw new Error("mobile has no module " + n); return obsidian; }, window: w, document: w.document, navigator: w.navigator, HTMLInputElement: w.HTMLInputElement, createEl: mk(false).bind(null),
    crypto: crypto.webcrypto, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, fetch: fetchImpl ?? (async () => { throw new TypeError("Failed to fetch"); }), URL, console, btoa, atob, setTimeout });
  vm.runInContext(mainJs, ctx);
  for (const [p, t] of Object.entries(seed)) { const segs = p.split("/").slice(0, -1); segs.forEach((_, i) => { const d = segs.slice(0, i + 1).join("/"); if (!tree.has(d)) tree.set(d, new TFolder(d)); }); set(p, t); }
  const plugin = new (mod.exports.default ?? mod.exports)();
  return { plugin, app, w, disk, local, secrets, notices, opened, clip, modals, vault, tree, set, timers,
    start: async () => { await plugin.onload(); await app.ready(); w.document.body.append(plugin.tabX.containerEl); plugin.tabX.display(); },
    files: () => Object.fromEntries([...tree.values()].filter((f) => f instanceof TFile).map((f) => [f.path, f.data.toString()]).sort()),
    row: (name) => [...plugin.tabX.containerEl.querySelectorAll(".setting-item")].find((r) => r.querySelector(".name").textContent.startsWith(name)),
    press: async (el, text) => { const b = [...el.querySelectorAll("button")].find((x) => x.textContent === text); if (!b) throw new Error("no button " + text); await b.onclick(); },
    type: async (el, v) => { const i = el.querySelector("input"); i.value = v; await i.oninput(); } };
}
