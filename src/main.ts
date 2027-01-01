import { MarkdownView, Notice, Platform, Plugin, debounce, normalizePath, requestUrl } from "obsidian";
import codeTemplate from "../gas/Code.gs";
import { Engine, Report, State, emptyState } from "./engine";
import { AppsScriptRemote, Hello, Http, MESSAGES, RemoteError, folderId, packCode, unpackCode, webAppUrl } from "./remote";
import { keyOf, localName } from "./paths";
import { ChoiceModal, SyncSettingTab } from "./ui";
import { VaultFS } from "./vaultfs";

const SECRET = "drive-shelf-key";
const TIMEOUT_MS = 90_000;

/** One Drive folder and the vault folder it is kept in step with. */
export interface Shelf {
  /** Drive id. Empty only on a second device that has not heard it from the script yet. */
  root: string;
  /** Empty until the script confirms the folder; nothing is synced before that. */
  folder: string;
  name: string;
  /** Left out on this device only. */
  off?: boolean;
}
export interface Settings { deploy: string; minutes: number; folders: Shelf[] }

/** Version 1.1 knew one folder, kept as root, folder and driveName. */
export function readSettings(d: any): Settings {
  const s: Settings = { deploy: d?.deploy ?? "", minutes: d?.minutes ?? 5, folders: [] };
  if (Array.isArray(d?.folders)) s.folders = d.folders.map((f: Shelf) => ({ ...f }));
  else if (d?.root || d?.folder) s.folders = [{ root: d.root ?? "", folder: d.folder ?? "", name: d.driveName ?? "" }];
  return s;
}

/** A shelf that is being synced right now. */
interface Live { shelf: Shelf; vfs: VaultFS; remote: AppsScriptRemote; engine: Engine; report: Report | null; error: string }
/** After these, asking about the next folder would only fail the same way. */
const ALL_FAIL = new Set(["offline", "page", "auth", "no_drive_service", "bad_request"]);

const within = <T>(p: Promise<T>): Promise<T> => Promise.race([
  p, new Promise<T>((_, no) => window.setTimeout(() => no(new Error("응답이 너무 늦어요.")), TIMEOUT_MS)),
]);
const TYPE = "text/plain;charset=utf-8";
/** Obsidian's own request first; the web view's fetch if a device does not follow Google's redirect. */
export const HTTPS: Http[] = [
  {
    name: "requestUrl",
    post: (url, body) => within(ask({ url, method: "POST", contentType: TYPE, body, throw: false })),
    get: (url) => within(ask({ url, throw: false })),
  },
  {
    name: "fetch",
    post: (url, body) => within(viaFetch(url, { method: "POST", body, headers: { "Content-Type": TYPE } })),
    get: (url) => within(viaFetch(url, {})),
  },
];
async function ask(q: Parameters<typeof requestUrl>[0]) {
  const r = await requestUrl(q);
  return { status: r.status, text: r.text, location: r.headers.location ?? r.headers.Location };
}
async function viaFetch(url: string, init: RequestInit) {
  const r = await fetch(url, { ...init, credentials: "omit", redirect: "follow" });
  return { status: r.status, text: await r.text() };
}

export default class DriveShelf extends Plugin {
  settings: Settings = readSettings(null);
  status = "아직 연결하지 않았어요.";
  tab!: SyncSettingTab;
  /** Why a folder the script knows is not being synced, by Drive id. */
  notes = new Map<string, string>();
  private lives: Live[] = [];
  private current: Live | null = null;
  private running = false;
  private again = false;
  private ready = false;
  private last = 0;
  private renames: [Live, string, string][] = [];
  private asked = new Set<string>();
  private lastError = "";
  private bar: HTMLElement | null = null;

  async onload() {
    this.settings = readSettings(await this.loadData());
    this.tab = new SyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.addRibbonIcon("refresh-cw", "드라이브와 지금 맞추기", () => void this.sync(true));
    if (!Platform.isMobile) this.bar = this.addStatusBarItem();
    this.addCommand({ id: "sync-now", name: "지금 맞추기", callback: () => void this.sync(true) });
    this.addCommand({ id: "review", name: "지운 파일 확인하기", callback: () => this.review(true) });
    this.registerObsidianProtocolHandler("drive-shelf", (p) => this.fromLink(p.c ?? ""));

    this.app.workspace.onLayoutReady(async () => {
      const soon = debounce(() => void this.sync(false), 10_000, true);
      const at = (path: string) => this.lives.find((l) => l.vfs.inside(path));
      const touched = (path: string) => {
        const l = at(path);
        if (!l) return;
        if (!this.running) soon();
        else if (l !== this.current) this.again = true; // a person's edit while another folder is being synced
      };
      this.registerEvent(this.app.vault.on("create", (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on("delete", (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on("modify", (f) => { at(f.path)?.vfs.markSaved(f.path); touched(f.path); }));
      this.registerEvent(this.app.vault.on("rename", (f, old) => {
        const l = at(old), a = l?.vfs.inside(old), b = l?.vfs.inside(f.path);
        if (l && a && b) {
          if (this.running) this.renames.push([l, a, b]); else l.engine.noteRename(a, b);
        }
        touched(old);
        if (at(f.path) !== l) touched(f.path);
      }));
      this.registerEvent(this.app.workspace.on("editor-change", (_e, view) => {
        if (view instanceof MarkdownView && view.file) at(view.file.path)?.vfs.markTyping(view.file.path);
      }));
      const back = () => { if (Date.now() - this.last > 60_000) void this.sync(false); };
      this.registerDomEvent(document, "visibilitychange", () => { if (document.visibilityState === "visible") back(); });
      this.registerDomEvent(window, "focus", back);
      this.registerDomEvent(window, "online", back);
      this.registerInterval(window.setInterval(() => {
        if (this.settings.minutes && Date.now() - this.last >= this.settings.minutes * 60_000) void this.sync(false);
      }, 30_000));
      this.ready = true;
      await this.start();
      if (this.connected) void this.sync(false);
    });
  }

  // ---- connection ----

  get connected() { return !!this.settings.deploy && !!this.key; }
  /** Kept in Obsidian's secret storage on this device, never in the vault or in data.json. */
  get key(): string {
    const s = this.app.secretStorage;
    return (s ? s.getSecret(SECRET) : this.app.loadLocalStorage(SECRET)) || "";
  }
  private setKey(k: string) {
    const s = this.app.secretStorage;
    if (s) s.setSecret(SECRET, k); else this.app.saveLocalStorage(SECRET, k || null);
  }

  /** The first folder is also written the way 1.1 reads it, so going back to 1.1 stays safe. */
  async save() {
    const f = this.settings.folders[0];
    await this.saveData({ ...this.settings, root: f?.root ?? "", folder: f?.folder ?? "", driveName: f?.name ?? "" });
  }

  /** The script text for this person's account. Only a fingerprint of the key goes into it. */
  async script(): Promise<string> {
    const roots = this.settings.folders.map((f) => f.root.replace(/[^\w-]/g, ""));
    if (!roots.some(Boolean)) throw new Error("먼저 1번 칸에 드라이브 폴더 주소를 붙여넣어 주세요.");
    // Leaving one out would cut that folder off on every device.
    if (roots.some((r) => !r)) throw new Error("'지금 맞추기'를 한 번 누른 뒤에 다시 복사해 주세요.");
    if (!this.key) {
      this.setKey(Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(""));
    }
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.key)));
    return codeTemplate
      .replace("__KEY_HASH__", Array.from(h, (b) => b.toString(16).padStart(2, "0")).join(""))
      .replace("__ROOT_IDS__", roots.join(","));
  }

  async connect(deploy: string, key: string) {
    const hello = await new AppsScriptRemote(webAppUrl(deploy), key, HTTPS).ping();
    const s = this.settings;
    if (hello.folders) {
      if (hello.folders.every((f) => f.error)) throw new Error(MESSAGES[hello.folders[0].error!]);
      const ids = new Set(hello.folders.map((f) => f.id));
      s.folders = s.folders.filter((f) => !f.root || ids.has(f.root));
    } else s.folders = s.folders.slice(0, 1);
    this.setKey(key);
    s.deploy = deploy;
    this.notes.clear();
    await this.meet(hello, true);
    await this.start();
    const names = this.lives.map((l) => l.shelf.name).join(", ");
    new Notice(`드라이브의 ${names} 폴더와 연결됐어요. 파일을 가져올게요.`);
    void this.sync(true);
  }

  async disconnect() {
    this.settings.deploy = "";
    this.setKey("");
    this.lives = [];
    this.notes.clear();
    this.say("연결을 끊었어요. 파일은 그대로 남아 있어요.");
    await this.save();
    this.tab.refresh();
  }

  code() { return packCode(this.settings.deploy, this.key); }

  /** A link can come from any web page, so it connects nothing without a clear yes. */
  private fromLink(code: string) {
    const c = unpackCode(code);
    if (!c) { new Notice("연결 코드가 올바르지 않아요."); return; }
    if (this.connected) { new Notice("이미 연결돼 있어요. 바꾸려면 설정에서 먼저 연결을 끊어 주세요."); return; }
    new ChoiceModal(this.app, "이 기기를 연결할까요?",
      "방금 내 다른 기기의 Drive Shelf 설정에서 띄운 QR을 찍으셨을 때만 연결해 주세요. 다른 곳에서 온 링크라면 취소하세요.",
      [], [{ text: "연결하기", cta: true, run: () => this.connect(c.id, c.key).catch((e) => new Notice(e.message, 10_000)) }],
    ).open();
  }

  // ---- folders ----

  /** What the script says about its folders, matched with what this device knows. */
  private async meet(hello: Hello, joining: boolean) {
    const s = this.settings;
    if (!hello.folders) {
      if (!s.folders.length) s.folders.push({ root: "", folder: "", name: "" });
      const f = s.folders[0];
      f.name = hello.name;
      f.folder ||= this.freeName(hello.name);
      await this.save();
      return;
    }
    const known = (id: string) => s.folders.find((f) => f.root === id);
    const nameless = s.folders.find((f) => !f.root);
    if (nameless) {
      const free = hello.folders.filter((f) => !known(f.id));
      const same = free.filter((f) => f.name === nameless.name);
      nameless.root = (same.length === 1 ? same[0] : free[0])?.id ?? "";
      if (!nameless.root) s.folders = s.folders.filter((f) => f !== nameless);
    }
    for (const h of hello.folders) {
      let f = known(h.id);
      if (f?.off) continue;
      if (h.error && !f?.folder) { this.notes.set(h.id, MESSAGES[h.error]); continue; }
      this.notes.delete(h.id);
      if (!f) s.folders.push(f = { root: h.id, folder: "", name: "" });
      if (h.name) f.name = h.name;
      if (f.folder) continue;
      const folder = this.freeName(f.name);
      // Notes already sitting there would go up to Drive, so that is the person's choice.
      if (!joining && this.app.vault.getFiles().some((x) => keyOf(x.path).startsWith(keyOf(folder) + "/"))) {
        this.notes.set(h.id, `보관함에 이미 ${folder} 폴더가 있어요. 드라이브의 폴더와 합칠지 골라 주세요.`);
        if (this.asked.has(h.id)) continue;
        this.asked.add(h.id);
        new ChoiceModal(this.app, `보관함의 ${folder} 폴더와 합칠까요?`,
          "드라이브에도 같은 이름의 폴더가 있어요. 합치면 양쪽에 있는 글이 모두 남고, 여기에만 있던 글은 드라이브로 올라가요.", [],
          [{ text: "합치기", cta: true, run: () => this.merge(h.id) }]).open();
        continue;
      }
      f.folder = folder;
    }
    await this.save();
  }

  canMerge(f: Shelf) {
    const n = this.freeName(f.name);
    return !f.folder && !!f.name && this.notes.has(f.root)
      && this.app.vault.getFiles().some((x) => keyOf(x.path).startsWith(keyOf(n) + "/"));
  }
  async merge(root: string) {
    const f = this.settings.folders.find((x) => x.root === root);
    if (!f || f.folder) return;
    f.folder = this.freeName(f.name);
    this.notes.delete(root);
    await this.save();
    await this.restart();
  }

  private freeName(name: string) {
    const used = new Set(this.settings.folders.map((f) => keyOf(f.folder)));
    const n = localName(name);
    for (let i = 1; ; i++) {
      const x = i > 1 ? `${n} ${i}` : n;
      if (!used.has(keyOf(x))) return x;
    }
  }

  async addFolder(address: string) {
    const root = folderId(address);
    if (!root) throw new Error("드라이브 폴더 주소가 아니에요. 드라이브에서 폴더를 열고 주소창의 주소를 복사해 주세요.");
    if (this.settings.folders.some((f) => f.root === root)) throw new Error("이미 넣은 폴더예요.");
    this.settings.folders.push({ root, folder: "", name: "" });
    await this.save();
  }
  async cancelAdd(root: string) {
    this.settings.folders = this.settings.folders.filter((f) => f.root !== root || f.folder);
    this.notes.delete(root);
    await this.save();
  }
  /** Leaves the files where they are on both sides. */
  async setOff(root: string, off: boolean) {
    const f = this.settings.folders.find((x) => x.root === root);
    if (!f) return;
    if (this.running) throw new Error("맞추는 중이에요. 잠시 뒤에 다시 눌러 주세요.");
    if (off) f.off = true; else delete f.off;
    await this.save();
    // What changes while it is off must not read as deletions later.
    const path = this.statePath(root), adapter = this.app.vault.adapter;
    if (await adapter.exists(path)) await adapter.remove(path);
    await this.restart();
  }
  private async restart() {
    if (!this.running) await this.start();
    void this.sync(false);
  }

  // ---- state of the last agreement, one file per device and folder ----

  private statePath(root: string) {
    let id = this.app.loadLocalStorage("drive-shelf-device") as string | null;
    if (!id) {
      id = Math.random().toString(36).slice(2, 10);
      this.app.saveLocalStorage("drive-shelf-device", id);
    }
    return normalizePath(`${this.manifest.dir}/state-${id}${root ? `-${root}` : ""}.json`);
  }

  private async recall(f: Shelf): Promise<State> {
    const adapter = this.app.vault.adapter;
    const read = async (path: string, fits: (s: any) => boolean): Promise<State | null> => {
      try {
        const s = JSON.parse(await adapter.read(path));
        // A state from another connection or folder would read as mass deletion, so it is dropped.
        return s.v === 1 && s.files && s.folder === f.folder && fits(s) ? { v: 1, files: s.files } : null;
      } catch { return null; } // first run, or unreadable: start by comparing contents, which deletes nothing
    };
    const own = f.root ? await read(this.statePath(f.root), (s) => s.root === f.root) : null;
    if (own) return own;
    // Written by 1.1, or before this device knew the folder's id.
    const old = await read(this.statePath(""), (s) => s.deploy === this.settings.deploy && (!s.root || s.root === f.root));
    if (old && f.root) {
      await this.store(f, old);
      await adapter.remove(this.statePath(""));
    }
    return old ?? emptyState();
  }
  private store(f: Shelf, s: State) {
    return this.app.vault.adapter.write(this.statePath(f.root),
      JSON.stringify({ ...s, deploy: this.settings.deploy, folder: f.folder, root: f.root }));
  }

  /** (Re)build what is being synced from the settings. Reports of folders that stay are kept. */
  private async start() {
    if (!this.connected || !this.ready) { this.lives = []; return; }
    const before = this.lives, next: Live[] = [];
    for (const shelf of this.settings.folders) {
      if (!shelf.folder || shelf.off) continue;
      const same = before.find((l) => l.shelf === shelf && l.remote.root === shelf.root);
      if (same) { next.push(same); continue; }
      const vfs = new VaultFS(this.app.vault, shelf.folder);
      const remote = new AppsScriptRemote(webAppUrl(this.settings.deploy), this.key, HTTPS, shelf.root);
      const engine = new Engine(vfs, remote, await this.recall(shelf), {
        device: Platform.isAndroidApp || Platform.isPhone ? "폰" : Platform.isMacOS ? "맥" : "기기",
        now: () => new Date(),
        save: (s) => this.store(shelf, s),
      });
      next.push({ shelf, vfs, remote, engine, report: null, error: "" });
    }
    this.lives = next;
    if (!before.length) this.say("연결됐어요.");
  }

  // ---- syncing ----

  /** All folders together, with paths as they stand in the vault. Null until every folder had its turn. */
  get report(): Report | null {
    const all = this.lives.filter((l) => l.report);
    if (!all.length || this.lives.some((l) => !l.report && !l.error)) return null;
    const sum = (k: "down" | "up" | "moved" | "trashedHere") => all.reduce((n, l) => n + l.report![k], 0);
    const full = (k: "conflicts" | "deletedHere" | "vanished" | "problems") =>
      all.flatMap((l) => l.report![k].map((p) => `${l.shelf.folder}/${p}`));
    return {
      down: sum("down"), up: sum("up"), moved: sum("moved"), trashedHere: sum("trashedHere"),
      conflicts: full("conflicts"), deletedHere: full("deletedHere"), vanished: full("vanished"), problems: full("problems"),
      skipped: all.flatMap((l) => l.report!.skipped.map((x) => ({ ...x, path: `${l.shelf.folder}/${x.path}` }))),
    };
  }
  errorOf(f: Shelf) { return this.lives.find((l) => l.shelf === f)?.error || this.notes.get(f.root) || ""; }

  /** True if the script serves a folder this device has not taken in yet. */
  private hasNews() {
    const roots = this.lives.find((l) => l.remote.roots)?.remote.roots ?? [];
    return roots.some((id) => {
      const f = this.settings.folders.find((x) => x.root === id);
      return !this.notes.has(id) && (!f || (!f.folder && !f.off));
    });
  }
  private async discover() {
    await this.meet(await new AppsScriptRemote(webAppUrl(this.settings.deploy), this.key, HTTPS).ping(), false);
    await this.start();
  }

  /** One folder after the other. A folder that fails does not hold the others up. */
  private async round(byHand: boolean): Promise<Live[] | null> {
    const deploy = this.settings.deploy, done: Live[] = [];
    const stale = () => deploy !== this.settings.deploy;
    if (byHand) this.notes.clear();
    const waiting = this.settings.folders.some((f) => !f.off && !f.folder);
    if (!this.lives.length || this.lives.some((l) => !l.shelf.root) || (byHand && waiting)) {
      await this.discover();
      if (stale()) return null;
    }
    for (let pass = 0; pass < 2; pass++) {
      for (const l of this.lives.filter((x) => !done.some((d) => d.shelf === x.shelf))) {
        this.current = l;
        try {
          l.report = await l.engine.sync();
          l.error = "";
        } catch (e: any) {
          if (e instanceof RemoteError && ALL_FAIL.has(e.code)) throw e;
          l.error = e?.message ?? String(e);
        } finally { this.current = null; }
        if (stale()) return null;
        done.push(l);
        if (!l.shelf.root && l.remote.root) {
          // The one-folder script just told its id; from here on this device names its folder.
          l.shelf.root = l.remote.root;
          await this.save();
          await this.store(l.shelf, l.engine.state);
          const old = this.statePath("");
          if (await this.app.vault.adapter.exists(old)) await this.app.vault.adapter.remove(old);
        }
      }
      if (!this.hasNews()) break;
      await this.discover();
      if (stale()) return null;
    }
    return done;
  }

  async sync(byHand: boolean) {
    if (!this.connected || !this.ready) {
      if (byHand) new Notice("먼저 설정 > Drive Shelf에서 드라이브를 연결해 주세요.");
      return;
    }
    if (this.running) { this.again = true; return; }
    this.running = true;
    this.say("맞추는 중이에요…");
    try {
      const done = await this.round(byHand);
      if (!done) return;
      const t = new Date().toTimeString().slice(0, 5);
      const good = done.filter((l) => !l.error), bad = done.filter((l) => l.error);
      const errors = bad.map((l) => `${l.shelf.name}: ${l.error}`).join("\n");
      this.say(!bad.length ? `${t}에 맞췄어요.`
        : good.length ? `${t}에 맞췄는데, ${bad.map((l) => l.shelf.name).join(", ")} 폴더는 맞추지 못했어요.`
        : `맞추지 못했어요: ${errors}`);
      const sum = (k: "down" | "up" | "moved" | "trashedHere") => good.reduce((n, l) => n + l.report![k], 0);
      const parts = [
        sum("down") && `가져옴 ${sum("down")}`, sum("up") && `올림 ${sum("up")}`, sum("moved") && `이름·위치 ${sum("moved")}`,
        sum("trashedHere") && `휴지통으로 ${sum("trashedHere")}`,
      ].filter(Boolean);
      if (parts.length) new Notice(`드라이브와 맞췄어요: ${parts.join(", ")}`);
      const absent = this.settings.folders.some((f) => !f.off && !f.folder && !this.notes.has(f.root));
      if (byHand && absent) new Notice(`새 폴더: ${MESSAGES.unknown_root}`, 12_000);
      else if (byHand && !parts.length && !bad.length) new Notice("이미 똑같아요.");
      const full = (k: "conflicts" | "problems") => good.flatMap((l) => l.report![k].map((p) => `${l.shelf.folder}/${p}`));
      if (full("conflicts").length) {
        new Notice(`양쪽에서 함께 바뀐 글이 있어 둘 다 남겼어요.\n${full("conflicts").join("\n")}`, 15_000);
      }
      if (byHand && full("problems").length) new Notice(full("problems").slice(0, 5).join("\n"), 12_000);
      if (errors && (byHand || errors !== this.lastError)) new Notice(errors, 12_000);
      this.lastError = errors;
      this.review(false);
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      this.say(`맞추지 못했어요: ${msg}`);
      if (byHand || (msg !== this.lastError && !(e instanceof RemoteError && e.code === "offline"))) new Notice(msg, 10_000);
      this.lastError = msg;
    } finally {
      this.last = Date.now();
      this.running = false;
      for (const [l, a, b] of this.renames.splice(0)) l.engine.noteRename(a, b);
      this.tab.refresh();
      if (this.again) { this.again = false; window.setTimeout(() => void this.sync(false), 3_000); }
    }
  }

  /** Deletions wait here for an answer; each file is asked about once, then again only on request. */
  review(byHand: boolean) {
    let any = false;
    for (const l of this.lives) any = this.reviewOne(l, byHand) || any;
    if (byHand && !any) new Notice("확인할 파일이 없어요.");
  }
  private reviewOne(l: Live, byHand: boolean): boolean {
    const r = l.report, engine = l.engine, full = (p: string) => `${l.shelf.folder}/${p}`;
    if (!r || (!r.deletedHere.length && !r.vanished.length)) return false;
    const fresh = [...r.deletedHere, ...r.vanished].filter((p) => !this.asked.has(full(p)));
    if (!byHand && !fresh.length) return false;
    [...r.deletedHere, ...r.vanished].forEach((p) => this.asked.add(full(p)));
    const act = (fn: () => Promise<string[] | void>, paths: string[]) => async () => {
      if (this.running) { new Notice("맞추는 중이에요. 잠시 뒤 '지운 파일 확인하기'로 다시 골라 주세요."); return; }
      if (!this.lives.includes(l)) return;
      this.running = true;
      this.current = l;
      try {
        const problems = await fn();
        if (problems?.length) new Notice(problems.join("\n"), 10_000);
        paths.forEach((p) => this.asked.delete(full(p)));
      } catch (e: any) {
        new Notice(e?.message ?? String(e), 10_000);
      } finally { this.running = false; this.current = null; }
      void this.sync(false);
    };
    if (r.deletedHere.length) {
      const paths = [...r.deletedHere];
      new ChoiceModal(this.app, `여기서 지운 파일 ${paths.length}개, 드라이브에서도 지울까요?`,
        "아직 드라이브에는 그대로 있어요. 지우면 드라이브 휴지통으로 가고, 30일 안에는 되살릴 수 있어요.", paths.map(full), [
          { text: "다시 가져오기", run: act(() => engine.resolveDeleted(paths, "restore"), paths) },
          { text: "드라이브 휴지통으로", warn: true, run: act(() => engine.resolveDeleted(paths, "trash"), paths) },
        ]).open();
    }
    if (r.vanished.length) {
      const paths = [...r.vanished];
      new ChoiceModal(this.app, `드라이브에서 파일 ${paths.length}개가 한꺼번에 사라졌어요`,
        "직접 지우신 게 맞다면 여기서도 보관함 휴지통으로 옮길게요. 아니라면 드라이브에 다시 올릴 수 있어요.", paths.map(full), [
          { text: "드라이브에 다시 올리기", run: act(() => engine.resolveVanished(paths, "keep"), paths) },
          { text: "여기서도 휴지통으로", warn: true, run: act(() => engine.resolveVanished(paths, "trash"), paths) },
        ]).open();
    }
    return true;
  }

  private say(s: string) {
    this.status = s;
    this.bar?.setText(`Drive Shelf: ${s}`);
    this.tab?.showStatus();
  }
}
