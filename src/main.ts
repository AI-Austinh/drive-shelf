import { MarkdownView, Notice, Platform, Plugin, TFile, debounce, normalizePath, requestUrl } from "obsidian";
import codeTemplate from "../gas/Code.gs";
import { Engine, Report, State, emptyState } from "./engine";
import { AppsScriptRemote, Http, RemoteError, packCode, unpackCode, webAppUrl } from "./remote";
import { localName } from "./paths";
import { ChoiceModal, SyncSettingTab } from "./ui";
import { VaultFS } from "./vaultfs";

const SECRET = "drive-shelf-key";
const TIMEOUT_MS = 90_000;

export interface Settings { deploy: string; folder: string; root: string; driveName: string; minutes: number }
const DEFAULTS: Settings = { deploy: "", folder: "", root: "", driveName: "", minutes: 5 };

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
  settings: Settings = { ...DEFAULTS };
  status = "아직 연결하지 않았어요.";
  report: Report | null = null;
  tab!: SyncSettingTab;
  private vfs!: VaultFS;
  private engine: Engine | null = null;
  private running = false;
  private again = false;
  private ready = false;
  private last = 0;
  private renames: [string, string][] = [];
  private asked = new Set<string>();
  private lastError = "";
  private bar: HTMLElement | null = null;

  async onload() {
    this.settings = { ...DEFAULTS, ...(await this.loadData()) };
    this.vfs = new VaultFS(this.app.vault, this.settings.folder);
    this.tab = new SyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.addRibbonIcon("refresh-cw", "드라이브와 지금 맞추기", () => void this.sync(true));
    if (!Platform.isMobile) this.bar = this.addStatusBarItem();
    this.addCommand({ id: "sync-now", name: "지금 맞추기", callback: () => void this.sync(true) });
    this.addCommand({ id: "review", name: "지운 파일 확인하기", callback: () => this.review(true) });
    this.registerObsidianProtocolHandler("drive-shelf", (p) => this.fromLink(p.c ?? ""));

    this.app.workspace.onLayoutReady(async () => {
      const soon = debounce(() => void this.sync(false), 10_000, true);
      const touched = (path: string) => { if (this.vfs.inside(path) && !this.running) soon(); };
      this.registerEvent(this.app.vault.on("create", (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on("delete", (f) => touched(f.path)));
      this.registerEvent(this.app.vault.on("modify", (f) => { this.vfs.markSaved(f.path); touched(f.path); }));
      this.registerEvent(this.app.vault.on("rename", (f, old) => {
        const a = this.vfs.inside(old), b = this.vfs.inside(f.path);
        if (a && b) {
          if (this.running) this.renames.push([a, b]); else this.engine?.noteRename(a, b);
        }
        if (a || b) touched(b ? f.path : old);
      }));
      this.registerEvent(this.app.workspace.on("editor-change", (_e, view) => {
        if (view instanceof MarkdownView && view.file && this.vfs.inside(view.file.path)) this.vfs.markTyping(view.file.path);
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
      if (this.engine) void this.sync(false);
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

  /** The script text for this person's account. Only a fingerprint of the key goes into it. */
  async script(): Promise<string> {
    if (!this.settings.root) throw new Error("먼저 1번 칸에 드라이브 폴더 주소를 붙여넣어 주세요.");
    if (!this.key) {
      this.setKey(Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(""));
    }
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.key)));
    return codeTemplate
      .replace("__KEY_HASH__", Array.from(h, (b) => b.toString(16).padStart(2, "0")).join(""))
      .replace("__ROOT_ID__", this.settings.root.replace(/[^\w-]/g, ""));
  }

  async connect(deploy: string, key: string) {
    const name = await new AppsScriptRemote(webAppUrl(deploy), key, HTTPS).ping();
    this.setKey(key);
    this.settings.deploy = deploy;
    this.settings.driveName = name;
    if (!this.settings.folder) this.settings.folder = localName(name);
    await this.saveData(this.settings);
    await this.start();
    new Notice(`드라이브의 ${name} 폴더와 연결됐어요. 파일을 가져올게요.`);
    void this.sync(true);
  }

  async disconnect() {
    this.settings.deploy = "";
    this.settings.driveName = "";
    this.setKey("");
    this.engine = null;
    this.report = null;
    this.say("연결을 끊었어요. 파일은 그대로 남아 있어요.");
    await this.saveData(this.settings);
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

  // ---- state of the last agreement, one file per device ----

  private statePath() {
    let id = this.app.loadLocalStorage("drive-shelf-device") as string | null;
    if (!id) {
      id = Math.random().toString(36).slice(2, 10);
      this.app.saveLocalStorage("drive-shelf-device", id);
    }
    return normalizePath(`${this.manifest.dir}/state-${id}.json`);
  }

  private async start() {
    if (!this.connected || !this.ready) { this.engine = null; return; }
    const path = this.statePath(), adapter = this.app.vault.adapter;
    const about = { deploy: this.settings.deploy, folder: this.settings.folder };
    let state: State = emptyState();
    try {
      const s = JSON.parse(await adapter.read(path));
      // A state from another connection or folder would read as mass deletion, so it is dropped.
      if (s.v === 1 && s.files && s.deploy === about.deploy && s.folder === about.folder) state = { v: 1, files: s.files };
    } catch { /* first run, or unreadable: start by comparing contents, which deletes nothing */ }
    this.vfs = new VaultFS(this.app.vault, this.settings.folder);
    this.engine = new Engine(this.vfs, new AppsScriptRemote(webAppUrl(this.settings.deploy), this.key, HTTPS), state, {
      device: Platform.isAndroidApp || Platform.isPhone ? "폰" : Platform.isMacOS ? "맥" : "기기",
      now: () => new Date(),
      save: (s) => adapter.write(path, JSON.stringify({ ...s, ...about })),
    });
    this.say("연결됐어요.");
  }

  // ---- syncing ----

  async sync(byHand: boolean) {
    if (!this.engine) {
      if (byHand) new Notice("먼저 설정 > Drive Shelf에서 드라이브를 연결해 주세요.");
      return;
    }
    if (this.running) { this.again = true; return; }
    this.running = true;
    this.say("맞추는 중이에요…");
    const engine = this.engine;
    try {
      const r = await engine.sync();
      if (engine !== this.engine) return;
      this.report = r;
      this.lastError = "";
      const t = new Date().toTimeString().slice(0, 5);
      this.say(`${t}에 맞췄어요.`);
      const parts = [
        r.down && `가져옴 ${r.down}`, r.up && `올림 ${r.up}`, r.moved && `이름·위치 ${r.moved}`,
        r.trashedHere && `휴지통으로 ${r.trashedHere}`,
      ].filter(Boolean);
      if (parts.length) new Notice(`드라이브와 맞췄어요: ${parts.join(", ")}`);
      else if (byHand) new Notice("이미 똑같아요.");
      if (r.conflicts.length) {
        new Notice(`양쪽에서 함께 바뀐 글이 있어 둘 다 남겼어요.\n${r.conflicts.join("\n")}`, 15_000);
      }
      if (byHand && r.problems.length) new Notice(r.problems.slice(0, 5).join("\n"), 12_000);
      this.review(false);
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      this.say(`맞추지 못했어요: ${msg}`);
      if (byHand || (msg !== this.lastError && !(e instanceof RemoteError && e.code === "offline"))) new Notice(msg, 10_000);
      this.lastError = msg;
    } finally {
      this.last = Date.now();
      this.running = false;
      for (const [a, b] of this.renames.splice(0)) this.engine?.noteRename(a, b);
      this.tab.refresh();
      if (this.again) { this.again = false; window.setTimeout(() => void this.sync(false), 3_000); }
    }
  }

  /** Deletions wait here for an answer; each file is asked about once, then again only on request. */
  review(byHand: boolean) {
    const r = this.report, engine = this.engine;
    if (!r || !engine || (!r.deletedHere.length && !r.vanished.length)) {
      if (byHand) new Notice("확인할 파일이 없어요.");
      return;
    }
    const fresh = [...r.deletedHere, ...r.vanished].filter((p) => !this.asked.has(p));
    if (!byHand && !fresh.length) return;
    [...r.deletedHere, ...r.vanished].forEach((p) => this.asked.add(p));
    const act = (fn: () => Promise<string[] | void>, paths: string[]) => async () => {
      if (this.running) { new Notice("맞추는 중이에요. 잠시 뒤 '지운 파일 확인하기'로 다시 골라 주세요."); return; }
      this.running = true;
      try {
        const problems = await fn();
        if (problems?.length) new Notice(problems.join("\n"), 10_000);
        paths.forEach((p) => this.asked.delete(p));
      } catch (e: any) {
        new Notice(e?.message ?? String(e), 10_000);
      } finally { this.running = false; }
      void this.sync(false);
    };
    if (r.deletedHere.length) {
      const paths = [...r.deletedHere];
      new ChoiceModal(this.app, `여기서 지운 파일 ${paths.length}개, 드라이브에서도 지울까요?`,
        "아직 드라이브에는 그대로 있어요. 지우면 드라이브 휴지통으로 가고, 30일 안에는 되살릴 수 있어요.", paths, [
          { text: "다시 가져오기", run: act(() => engine.resolveDeleted(paths, "restore"), paths) },
          { text: "드라이브 휴지통으로", warn: true, run: act(() => engine.resolveDeleted(paths, "trash"), paths) },
        ]).open();
    }
    if (r.vanished.length) {
      const paths = [...r.vanished];
      new ChoiceModal(this.app, `드라이브에서 파일 ${paths.length}개가 한꺼번에 사라졌어요`,
        "직접 지우신 게 맞다면 여기서도 보관함 휴지통으로 옮길게요. 아니라면 드라이브에 다시 올릴 수 있어요.", paths, [
          { text: "드라이브에 다시 올리기", run: act(() => engine.resolveVanished(paths, "keep"), paths) },
          { text: "여기서도 휴지통으로", warn: true, run: act(() => engine.resolveVanished(paths, "trash"), paths) },
        ]).open();
    }
  }

  private say(s: string) {
    this.status = s;
    this.bar?.setText(`Drive Shelf: ${s}`);
    this.tab?.showStatus();
  }

  openFile(path: string) {
    const f = this.app.vault.getAbstractFileByPath(`${this.settings.folder}/${path}`);
    if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
  }
}
