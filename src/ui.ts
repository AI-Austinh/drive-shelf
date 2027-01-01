import { App, Modal, Notice, PluginSettingTab, Setting, normalizePath } from "obsidian";
import qrcode from "qrcode-generator";
import type DriveShelf from "./main";
import { deploymentId, folderId, unpackCode } from "./remote";

interface Choice { text: string; cta?: boolean; warn?: boolean; run: () => unknown }

export class ChoiceModal extends Modal {
  constructor(app: App, private heading: string, private body: string, private items: string[], private choices: Choice[]) {
    super(app);
  }
  onOpen() {
    this.titleEl.setText(this.heading);
    this.contentEl.createEl("p", { text: this.body });
    if (this.items.length) {
      const ul = this.contentEl.createEl("ul", { cls: "drive-shelf-list" });
      this.items.slice(0, 50).forEach((t) => ul.createEl("li", { text: t }));
      if (this.items.length > 50) ul.createEl("li", { text: `그 밖에 ${this.items.length - 50}개` });
    }
    const row = new Setting(this.contentEl);
    row.addButton((b) => b.setButtonText("나중에").onClick(() => this.close()));
    for (const c of this.choices) {
      row.addButton((b) => {
        b.setButtonText(c.text).onClick(() => { this.close(); void c.run(); });
        if (c.cta) b.setCta();
        if (c.warn) b.buttonEl.addClass("mod-warning");
      });
    }
  }
  onClose() { this.contentEl.empty(); }
}

class DeviceModal extends Modal {
  constructor(app: App, private code: string) { super(app); }
  onOpen() {
    this.titleEl.setText("다른 기기 연결하기");
    this.contentEl.createEl("p", { text: "폰 옵시디언에 이 플러그인을 켜 둔 다음, 폰 카메라로 찍고 옵시디언으로 열어 주세요." });
    const qr = qrcode(0, "M");
    qr.addData(`obsidian://drive-shelf?c=${this.code}`);
    qr.make();
    const n = qr.getModuleCount(), quiet = 4, size = n + quiet * 2;
    const box = this.contentEl.createDiv({ cls: "drive-shelf-qr" });
    const svg = box.createSvg("svg", { attr: { viewBox: `0 0 ${size} ${size}`, role: "img", "aria-label": "연결 QR" } });
    svg.createSvg("rect", { attr: { width: size, height: size, fill: "#fff" } });
    let d = "";
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x + quiet} ${y + quiet}h1v1h-1z`;
    svg.createSvg("path", { attr: { d, fill: "#000" } });
    this.contentEl.createEl("p", {
      text: "QR이 안 열리면 코드를 복사해 폰의 Drive Shelf 설정에 붙여넣어 주세요. 이 코드는 드라이브 폴더의 열쇠예요. 남에게 보내지 말고, 나에게 보낸 메시지는 쓴 뒤에 지워 주세요.",
    });
    new Setting(this.contentEl).addButton((b) => b.setButtonText("코드 복사").onClick(() => copy(this.code, "코드를 복사했어요.")));
  }
  onClose() { this.contentEl.empty(); }
}

async function copy(text: string, done: string) {
  try { await navigator.clipboard.writeText(text); new Notice(done); }
  catch { new Notice("복사하지 못했어요. 한 번 더 눌러 주세요."); }
}

export class SyncSettingTab extends PluginSettingTab {
  private statusEl: HTMLElement | null = null;
  constructor(app: App, private plugin: DriveShelf) { super(app, plugin); }

  /** Redraw only while it is on screen and nothing is being typed into it. */
  refresh() {
    const active = this.containerEl.ownerDocument?.activeElement;
    const typing = active instanceof HTMLInputElement && this.containerEl.contains(active);
    if (this.containerEl.isConnected && !typing) this.display();
  }
  showStatus() { this.statusEl?.setText(this.plugin.status); }

  hide() { this.statusEl = null; super.hide(); }

  display() {
    this.containerEl.empty();
    this.statusEl = null;
    if (this.plugin.connected) this.connected(); else this.first();
  }

  private busy(run: () => Promise<unknown>) {
    return async () => {
      try { await run(); } catch (e: any) { new Notice(e?.message ?? String(e), 12_000); }
    };
  }

  private first() {
    const el = this.containerEl, p = this.plugin;
    new Setting(el).setName("이미 다른 기기를 연결했다면").setHeading();
    let code = "";
    new Setting(el).setName("연결 코드").setDesc("다른 기기의 이 화면에서 '다른 기기 연결하기'를 누르면 나와요.")
      .addText((t) => t.setPlaceholder("shelf1.…").onChange((v) => { code = v; }))
      .addButton((b) => b.setButtonText("연결").setCta().onClick(this.busy(async () => {
        const c = unpackCode(code);
        if (!c) throw new Error("연결 코드가 올바르지 않아요. 처음부터 끝까지 복사했는지 확인해 주세요.");
        await p.connect(c.id, c.key);
      })));

    // One folder to start with; more can be added once it is connected.
    const mine = p.settings.folders[0];
    const edit = async (change: { root?: string; folder?: string }) => {
      const f = p.settings.folders[0] ?? { root: "", folder: "", name: "" };
      // Another Drive folder must not meet the vault folder of the one before it.
      if (change.root && f.root && change.root !== f.root) { f.folder = ""; f.name = ""; }
      p.settings.folders[0] = { ...f, ...change };
      await p.save();
    };
    new Setting(el).setName("처음 연결한다면 (컴퓨터에서 한 번만)").setHeading();
    new Setting(el).setName("1. 드라이브 폴더 주소").setDesc(mine?.root ? "폴더를 정했어요. 바꾸면 2번부터 다시 해 주세요."
      : "드라이브에서 맞출 폴더를 열고, 주소창의 주소를 복사해 붙여넣어 주세요.")
      .addText((t) => t.setPlaceholder("https://drive.google.com/drive/folders/…")
        .setValue(mine?.root ?? "").onChange((v) => edit({ root: folderId(v) ?? "" })));
    new Setting(el).setName("2. 스크립트 복사").setDesc("내 구글 계정에 넣을 글이에요.")
      .addButton((b) => b.setButtonText("복사").onClick(this.busy(async () => copy(await p.script(), "스크립트를 복사했어요."))));
    new Setting(el).setName("3. 구글 스크립트에 붙여넣고 배포")
      .setDesc("이 폴더가 있는 구글 계정으로 열어 주세요.")
      .addButton((b) => b.setButtonText("구글 스크립트 열기").onClick(() => window.open("https://script.google.com/home/projects/create")));
    let url = "";
    new Setting(el).setName("4. 웹 앱 주소 붙여넣기").setDesc("배포가 끝나면 나오는, /exec로 끝나는 주소예요.")
      .addText((t) => t.setPlaceholder("https://script.google.com/macros/s/…/exec").onChange((v) => { url = v; }))
      .addButton((b) => b.setButtonText("연결").setCta().onClick(this.busy(async () => {
        const id = deploymentId(url);
        if (!id) throw new Error("웹 앱 주소가 아니에요. https://script.google.com으로 시작해 /exec로 끝나는 주소를 붙여넣어 주세요.");
        if (!p.key) throw new Error("먼저 2번에서 스크립트를 복사해 구글 스크립트에 붙여넣어 주세요.");
        await p.connect(id, p.key);
      })));

    new Setting(el).setName("바꾸지 않아도 되는 설정").setHeading();
    new Setting(el).setName("보관함 안의 폴더").setDesc("비워 두면 드라이브 폴더와 같은 이름으로 만들어요. 여기에만 파일을 넣고, 다른 노트는 건드리지 않아요.")
      .addText((t) => t.setValue(mine?.folder ?? "").onChange(async (v) => {
        const n = v.trim() ? normalizePath(v.trim()) : "";
        if (n === "/" || n.split("/").some((s) => s.startsWith("."))) return;
        await edit({ folder: n });
      }));
  }

  private connected() {
    const el = this.containerEl, p = this.plugin, r = p.report;
    const s = new Setting(el).setName("드라이브와 맞추기")
      .addButton((b) => b.setButtonText("지금 맞추기").setCta().onClick(() => void p.sync(true)));
    this.statusEl = s.descEl;
    this.showStatus();
    const waiting = (r?.deletedHere.length ?? 0) + (r?.vanished.length ?? 0);
    if (waiting) {
      new Setting(el).setName(`지운 파일 ${waiting}개를 확인해 주세요`).setDesc("답하시기 전에는 아무것도 지우지 않아요.")
        .addButton((b) => b.setButtonText("확인하기").onClick(() => p.review(true)));
    }
    this.folders(el);

    new Setting(el).setName("기기와 설정").setHeading();
    new Setting(el).setName("다른 기기 연결하기").setDesc("구글 쪽 설정을 다시 하지 않아도 돼요.")
      .addButton((b) => b.setButtonText("QR 보기").onClick(() => new DeviceModal(this.app, p.code()).open()));
    new Setting(el).setName("자동으로 맞추기").setDesc("옵시디언이 열려 있을 때만 돌아가요. 글을 고치면 10초쯤 뒤에도 맞춰요.")
      .addDropdown((d) => d.addOptions({ "1": "1분마다", "5": "5분마다", "15": "15분마다", "0": "주기적으로 안 함" })
        .setValue(String(p.settings.minutes)).onChange(async (v) => {
          p.settings.minutes = Number(v);
          await p.save();
        }));
    if (r?.problems.length || r?.skipped.length) {
      new Setting(el).setName("맞추지 않은 파일").setHeading();
      const ul = el.createEl("ul", { cls: "drive-shelf-list" });
      r.problems.forEach((t) => ul.createEl("li", { text: t }));
      r.skipped.slice(0, 30).forEach((f) => ul.createEl("li", { text: `${f.path}: ${f.why}` }));
    }
    if (p.settings.folders.every((f) => f.folder)) {
      new Setting(el).setName("스크립트 다시 복사").setDesc("구글 쪽을 고쳐야 할 때만 써요.")
        .addButton((b) => b.setButtonText("복사").onClick(this.busy(async () => copy(await p.script(), "스크립트를 복사했어요."))));
    }
    new Setting(el).setName("연결 끊기").setDesc("파일은 양쪽에 그대로 남아요.")
      .addButton((b) => b.setButtonText("끊기").onClick(() => new ChoiceModal(this.app, "이 기기의 연결을 끊을까요?",
        "다시 쓰려면 다른 기기의 연결 코드가 필요해요. 연결된 기기가 이것뿐이면 구글 스크립트를 새로 붙여넣어야 해요.", [],
        [{ text: "끊기", warn: true, run: () => p.disconnect() }]).open()));
  }

  private folders(el: HTMLElement) {
    const p = this.plugin, all = p.settings.folders;
    new Setting(el).setName("맞추는 폴더").setHeading();
    const on = all.filter((f) => f.folder && !f.off);
    for (const f of all.filter((x) => x.folder)) {
      const row = new Setting(el).setName(`${f.name} ↔ 보관함의 ${f.folder}`)
        .setDesc(f.off ? "이 기기에서는 맞추지 않아요. 파일은 그대로 있어요." : p.errorOf(f));
      if (f.off) row.addButton((b) => b.setButtonText("다시 맞추기").onClick(this.busy(async () => { await p.setOff(f.root, false); this.display(); })));
      else if (on.length > 1) row.addButton((b) => b.setButtonText("이 기기에서 빼기").onClick(this.busy(async () => { await p.setOff(f.root, true); this.display(); })));
    }

    const fresh = all.filter((f) => !f.folder && !f.off);
    for (const f of fresh) {
      const why = p.errorOf(f);
      const row = new Setting(el).setName(`새 폴더${f.name ? ` ${f.name}` : ""}`).setDesc(why || "아래 세 가지를 마치면 보관함에 들어와요.");
      if (p.canMerge(f)) row.addButton((b) => b.setButtonText("합치기").setCta().onClick(this.busy(async () => { await p.merge(f.root); this.display(); })));
      row.addButton((b) => b.setButtonText("넣지 않기").onClick(this.busy(async () => { await p.cancelAdd(f.root); this.display(); })));
    }
    if (fresh.some((f) => !p.errorOf(f))) {
      new Setting(el).setName("1. 새 스크립트 복사").setDesc("맞추는 폴더가 모두 들어 있어요.")
        .addButton((b) => b.setButtonText("복사").onClick(this.busy(async () => copy(await p.script(), "스크립트를 복사했어요."))));
      new Setting(el).setName("2. 구글 스크립트에서 바꾸기")
        .setDesc("전에 만든 프로젝트를 열고, 있던 글을 모두 지운 뒤 붙여넣고 저장해요. 그다음 배포 > 배포 관리 > 연필 모양 > 버전에서 '새 버전' > 배포를 눌러요. '새 배포'로 하면 주소가 바뀌어요.")
        .addButton((b) => b.setButtonText("구글 스크립트 열기").onClick(() => window.open("https://script.google.com/home")));
      new Setting(el).setName("3. 확인하기").setDesc("다른 기기에는 저절로 나타나요.")
        .addButton((b) => b.setButtonText("확인").setCta().onClick(() => void p.sync(true)));
    }

    let address = "";
    new Setting(el).setName("폴더 더하기").setDesc("드라이브에서 폴더를 열고, 주소창의 주소를 붙여넣어 주세요.")
      .addText((t) => t.setPlaceholder("https://drive.google.com/drive/folders/…").onChange((v) => { address = v; }))
      .addButton((b) => b.setButtonText("더하기").onClick(this.busy(async () => { await p.addFolder(address); this.display(); })));
  }
}
