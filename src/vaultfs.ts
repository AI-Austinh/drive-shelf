import { TFile, TFolder, Vault, normalizePath } from "obsidian";
import { md5 } from "./bytes";
import type { LocalFS, LocalFile } from "./engine";
import { dirOf } from "./paths";

const BUSY_MS = 30_000;
const enc = new TextEncoder();
const buf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

function asText(b: Uint8Array): string | null {
  try {
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
    return s.charCodeAt(0) === 0xfeff ? null : s;
  } catch { return null; }
}

/** The one folder of the vault that is synced. Notes outside it are out of reach. */
export class VaultFS implements LocalFS {
  private typing = new Map<string, number>();
  constructor(private vault: Vault, private folder: string) {}

  private full(p: string) {
    if (p.split("/").some((s) => s === ".." || s === "." || s === "")) throw new Error("잘못된 경로예요.");
    return normalizePath(`${this.folder}/${p}`);
  }
  /** Path inside the synced folder, or null if the file is not in it. */
  inside(full: string): string | null {
    return full.startsWith(this.folder + "/") ? full.slice(this.folder.length + 1) : null;
  }
  markTyping(full: string) { this.typing.set(full, Date.now()); }
  markSaved(full: string) { this.typing.delete(full); }
  busy(p: string) { return Date.now() - (this.typing.get(this.full(p)) ?? 0) < BUSY_MS; }

  private file(p: string): TFile | null {
    const f = this.vault.getAbstractFileByPath(this.full(p));
    return f instanceof TFile ? f : null;
  }
  private need(p: string): TFile {
    const f = this.file(p);
    if (!f) throw new Error("파일을 찾지 못했어요.");
    return f;
  }
  private async ensureDir(full: string) {
    let at = "";
    for (const seg of full.split("/").filter(Boolean)) {
      at = at ? `${at}/${seg}` : seg;
      if (this.vault.getAbstractFileByPath(at) instanceof TFolder) continue;
      if (!(await this.vault.adapter.exists(at))) await this.vault.createFolder(at);
    }
  }

  async list(): Promise<LocalFile[]> {
    const out: LocalFile[] = [];
    for (const f of this.vault.getFiles()) {
      const path = this.inside(f.path);
      if (path) out.push({ path, size: f.stat.size, mtime: f.stat.mtime });
    }
    return out;
  }
  async stat(p: string): Promise<LocalFile | null> {
    const f = this.file(p);
    return f && { path: p, size: f.stat.size, mtime: f.stat.mtime };
  }
  async read(p: string) { return new Uint8Array(await this.vault.readBinary(this.need(p))); }

  async write(p: string, bytes: Uint8Array, expect: string | null): Promise<boolean> {
    const full = this.full(p), f = this.file(p);
    if (expect === null) {
      if (f || (await this.vault.adapter.exists(full))) return false;
      await this.ensureDir(dirOf(full));
      await this.vault.createBinary(full, buf(bytes));
      return true;
    }
    if (!f) return false;
    const text = asText(bytes);
    if (text !== null) {
      // process() checks and replaces in one step, so nothing can slip in between.
      let ok = false;
      await this.vault.process(f, (now) => {
        ok = md5(enc.encode(now)) === expect;
        return ok ? text : now;
      });
      if (ok) return true;
    }
    if (md5(await this.read(p)) !== expect) return false;
    await this.vault.modifyBinary(f, buf(bytes));
    return true;
  }
  async rename(from: string, to: string) {
    await this.ensureDir(dirOf(this.full(to)));
    await this.vault.rename(this.need(from), this.full(to));
  }
  /** Always the vault's own .trash, even if Obsidian is set to delete for good. */
  async trash(p: string) { await this.vault.trash(this.need(p), false); }
}
