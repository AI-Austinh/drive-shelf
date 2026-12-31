import { md5 } from "./bytes";
import { MAX_BYTES, MIME, Placed, baseOf, dirOf, extOf, hidden, join, keyOf, place, withTag } from "./paths";
import { RemoteError, type Remote, type Target } from "./remote";

export interface LocalFile { path: string; size: number; mtime: number }
/** Everything here works on paths relative to the synced folder; nothing outside it can be named. */
export interface LocalFS {
  list(): Promise<LocalFile[]>;
  read(path: string): Promise<Uint8Array>;
  /** Write only if the file still has contents `expect` (null: only if it does not exist). */
  write(path: string, bytes: Uint8Array, expect: string | null): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
  /** Always recoverable: goes to the vault's .trash folder. */
  trash(path: string): Promise<void>;
  stat(path: string): Promise<LocalFile | null>;
  /** True while an open editor holds text that is not on disk yet. */
  busy(path: string): boolean;
}

/** What both sides held when they last agreed. */
export interface Entry {
  id: string;
  md5: string;
  /** Local path that the Drive name and folder stood for at that time. */
  rp: string;
  size: number;
  mtime: number;
  /** Deleted on this device; waits for the person's decision. */
  ask?: boolean;
}
export interface State { v: 1; files: Record<string, Entry> }
export const emptyState = (): State => ({ v: 1, files: {} });

export interface Report {
  down: number; up: number; moved: number; trashedHere: number;
  conflicts: string[];
  /** Deleted here, still on Drive: ask before touching Drive. */
  deletedHere: string[];
  /** Vanished from Drive in bulk: ask before touching this device. */
  vanished: string[];
  skipped: { path: string; why: string }[];
  problems: string[];
}

export interface Options { device: string; now: () => Date; save: (s: State) => Promise<void>; bulk?: number }

const WHY = { type: "지원하지 않는 형식", size: "15MB보다 큼", hidden: "숨김 파일" };
const BATCH_BYTES = 3 * 1024 * 1024;
const BATCH_FILES = 15;

export class Engine {
  constructor(private fs: LocalFS, private remote: Remote, public state: State, private opt: Options) {}

  /** The person renamed or moved something in Obsidian. */
  noteRename(from: string, to: string) {
    const files = this.state.files;
    for (const p of Object.keys(files)) {
      if (p !== from && !p.startsWith(from + "/")) continue;
      const q = to + p.slice(from.length);
      if (files[q]) continue;
      files[q] = files[p];
      delete files[p];
    }
  }

  /** The person's answer about files deleted on this device. */
  async resolveDeleted(paths: string[], choice: "trash" | "restore"): Promise<string[]> {
    const problems: string[] = [];
    for (const p of paths) {
      const e = this.state.files[p];
      if (!e?.ask) continue;
      if (choice === "restore") { delete this.state.files[p]; continue; }
      const r = await this.remote.trash(e.id, e.md5);
      if (r.conflict) problems.push(`${p}: 드라이브에서 내용이 바뀌어 지우지 않았어요. 다시 가져올게요.`);
      delete this.state.files[p];
    }
    await this.opt.save(this.state);
    return problems;
  }

  /** The person's answer about many files that vanished from Drive at once. */
  async resolveVanished(paths: string[], choice: "trash" | "keep") {
    const ids = new Set(await this.reallyGone(paths.map((p) => this.state.files[p]?.id).filter(Boolean)));
    for (const p of paths) {
      const e = this.state.files[p];
      if (!e || !ids.has(e.id)) continue;
      if (choice === "trash") {
        const now = await this.hashNow(p);
        if (now === e.md5 && !this.fs.busy(p)) await this.fs.trash(p);
      }
      delete this.state.files[p]; // whatever is still here counts as new and goes up again
    }
    await this.opt.save(this.state);
  }

  private async reallyGone(ids: string[]): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < ids.length; i += 50) out.push(...await this.remote.gone(ids.slice(i, i + 50)));
    return out;
  }

  private async hashNow(path: string): Promise<string | null> {
    return (await this.fs.stat(path)) ? md5(await this.fs.read(path)) : null;
  }

  private async remember(path: string, r: { id: string; lp: string }, hash: string) {
    const s = await this.fs.stat(path);
    this.state.files[path] = { id: r.id, md5: hash, rp: r.lp, size: s?.size ?? -1, mtime: s?.mtime ?? -1 };
  }

  async sync(): Promise<Report> {
    const rep: Report = {
      down: 0, up: 0, moved: 0, trashedHere: 0, conflicts: [], deletedHere: [], vanished: [], skipped: [], problems: [],
    };
    const { fs, remote } = this;
    const files = this.state.files;
    const save = () => this.opt.save(this.state);

    const listing = await remote.list();
    const { placed, dirIds } = place(listing.root, listing.folders, listing.files);
    const byId = new Map(placed.map((f) => [f.id, f]));
    const byKey = new Map(placed.map((f) => [keyOf(f.lp), f]));
    for (const f of placed) if (f.skip) rep.skipped.push({ path: f.lp, why: WHY[f.skip] });

    const locals = new Map((await fs.list()).filter((f) => !hidden(f.path)).map((f) => [f.path, f]));
    const takenLocal = new Set([...locals.keys()].map(keyOf));
    const hashes = new Map<string, string>();
    const hash = async (p: string): Promise<string> => {
      const known = hashes.get(p);
      if (known) return known;
      const l = locals.get(p)!, e = files[p];
      const h = e && e.size === l.size && e.mtime === l.mtime ? e.md5 : md5(await fs.read(p));
      hashes.set(p, h);
      return h;
    };
    const attempt = async (path: string, fn: () => Promise<void>) => {
      try { await fn(); } catch (e: any) {
        // Without a connection every further step would fail the same way.
        if (e instanceof RemoteError && e.code !== "verify") throw e;
        rep.problems.push(`${path}: ${e?.message ?? e}`);
      }
    };
    const target = (path: string): Target => {
      const segs = dirOf(path) ? dirOf(path).split("/") : [];
      for (let n = segs.length; n >= 0; n--) {
        const id = dirIds.get(keyOf(segs.slice(0, n).join("/")));
        if (id) return { parent: id, dirs: segs.slice(n), name: baseOf(path).normalize("NFC") };
      }
      return { parent: listing.root, dirs: segs, name: baseOf(path).normalize("NFC") };
    };

    // 1. A tracked file that is missing here but whose exact contents sit under a new name was moved.
    const untracked = [...locals.keys()].filter((p) => !files[p]);
    const missing = Object.keys(files).filter((p) => !locals.has(p));
    if (missing.length && untracked.length) {
      const sizes = new Set(missing.map((p) => files[p].size));
      const byHash = new Map<string, string[]>();
      for (const p of untracked) {
        if (!sizes.has(locals.get(p)!.size)) continue;
        await attempt(p, async () => { const h = await hash(p); byHash.set(h, [...(byHash.get(h) ?? []), p]); });
      }
      for (const p of missing) {
        const hit = byHash.get(files[p].md5);
        const twins = missing.filter((q) => files[q]?.md5 === files[p].md5).length;
        if (hit?.length !== 1 || twins !== 1 || !byId.has(files[p].id)) continue;
        files[hit[0]] = { ...files[p], ask: undefined };
        delete files[p];
      }
    }

    const downloads: { r: Placed; path: string; expect: string | null }[] = [];
    const uploads: string[] = [];
    const gone: string[] = [];

    // 2. Files both sides knew about: first agree on names, then on contents.
    const both: { path: string; e: Entry; r: Placed }[] = [];
    for (const p of Object.keys(files)) {
      const e = files[p], r = byId.get(e.id), here = locals.has(p);
      if (r?.skip) continue;
      if (!r) {
        if (here) gone.push(p); else delete files[p];
        continue;
      }
      if (!here) {
        if (r.md5 !== e.md5) {
          // Deleted here, but changed on Drive since: the newer text wins and comes back.
          delete files[p];
          continue;
        }
        e.ask = true;
        rep.deletedHere.push(p);
        continue;
      }
      delete e.ask;
      if (!fs.busy(p)) both.push({ path: p, e, r });
    }

    const renameHere = async (from: string, to: string) => {
      await fs.rename(from, to);
      takenLocal.delete(keyOf(from)); takenLocal.add(keyOf(to));
      locals.set(to, { ...locals.get(from)!, path: to }); locals.delete(from);
      const h = hashes.get(from);
      if (h) { hashes.set(to, h); hashes.delete(from); }
      if (files[from]) { files[to] = files[from]; delete files[from]; }
    };
    const aside = (path: string) => this.copyName(path, (k) => takenLocal.has(k) || byKey.has(k));

    // Renamed or moved here only: tell Drive. If that name is taken there, this file steps aside.
    for (const x of both) {
      if (x.r.lp !== x.e.rp || x.path === x.e.rp) continue;
      await attempt(x.path, async () => {
        let m = await remote.move(x.e.id, target(x.path));
        if (m.exists) {
          const q = aside(x.path);
          await renameHere(x.path, q);
          x.path = q;
          rep.conflicts.push(q);
          m = await remote.move(x.e.id, target(q));
        }
        if (!m.file) return;
        x.e.rp = x.r.lp = x.path;
        byKey.set(keyOf(x.path), x.r);
        rep.moved++;
      });
    }
    // Renamed on Drive (or on both sides: Drive's name wins, the contents are untouched).
    let todo = both.filter((x) => {
      if (x.r.lp === x.path) x.e.rp = x.r.lp;
      return x.r.lp !== x.e.rp;
    });
    for (let pass = 0; todo.length && pass < 50; pass++) {
      const left: typeof todo = [];
      for (const x of todo) {
        await attempt(x.path, async () => {
          const k = keyOf(x.r.lp);
          if (k !== keyOf(x.path) && takenLocal.has(k)) {
            const sitting = [...locals.keys()].find((p) => keyOf(p) === k);
            if (!sitting || files[sitting]) { left.push(x); return; } // that one may be about to move, too
            if (fs.busy(sitting)) return;
            const q = aside(sitting); // a new note of this device under the same name: keep both
            await renameHere(sitting, q);
            rep.conflicts.push(q);
          }
          await renameHere(x.path, x.r.lp);
          x.path = x.e.rp = x.r.lp;
          rep.moved++;
        });
      }
      if (left.length === todo.length) {
        // Names were swapped in a circle: one steps out so that the rest can move.
        const x = left[0], moving = left.some((y) => y !== x && keyOf(y.path) === keyOf(x.r.lp));
        if (!moving) { left.shift(); todo = left; continue; } // held by a file in use; next round
        await attempt(x.path, async () => { const q = aside(x.path); await renameHere(x.path, q); x.path = q; });
      }
      todo = left;
    }

    for (const { path, e, r } of both) {
      await attempt(path, async () => {
        const h = await hash(path);
        if (r.md5 === h) {
          e.md5 = h;
          const s = await fs.stat(path);
          if (s) { e.size = s.size; e.mtime = s.mtime; }
        } else if (h === e.md5) {
          downloads.push({ r, path, expect: h });
        } else if (r.md5 === e.md5) {
          const bytes = await fs.read(path), now = md5(bytes);
          if (bytes.length > MAX_BYTES) { rep.skipped.push({ path, why: WHY.size }); return; }
          const u = await remote.update(e.id, bytes, now, e.md5);
          // conflict / gone: Drive moved on a moment ago; the next round sees it and keeps both.
          if (u.file) { await this.uploaded(path, u.file.id, e.rp, bytes, now); rep.up++; await save(); }
        } else {
          await this.keepBoth(path, h, r, takenLocal, downloads, uploads, rep);
        }
      });
    }

    // 3. Gone from Drive. Confirm one by one: a list that lags must never look like a deletion.
    if (gone.length) {
      const sure = new Set(await this.reallyGone(gone.map((p) => files[p].id)));
      const really = gone.filter((p) => sure.has(files[p].id));
      const clean: string[] = [];
      for (const p of really) {
        await attempt(p, async () => {
          if (fs.busy(p)) return;
          if ((await hash(p)) === files[p].md5) clean.push(p);
          else delete files[p]; // edited here: keep it and send it up as a new file below
        });
      }
      if (clean.length >= (this.opt.bulk ?? 5)) rep.vanished.push(...clean);
      else for (const p of clean) {
        await attempt(p, async () => {
          if ((await this.hashNow(p)) !== files[p].md5) return;
          await fs.trash(p);
          delete files[p];
          locals.delete(p); takenLocal.delete(keyOf(p));
          rep.trashedHere++;
        });
      }
      await save();
    }

    // 4. New on either side.
    const trackedIds = new Set(Object.values(files).map((e) => e.id));
    const isNew = (p: string) => locals.has(p) && !files[p];
    const localByKey = new Map([...locals.keys()].map((p) => [keyOf(p), p]));
    for (const r of placed) {
      if (r.skip || trackedIds.has(r.id)) continue;
      const p = localByKey.get(keyOf(r.lp));
      if (p === undefined) {
        if (!takenLocal.has(keyOf(r.lp))) downloads.push({ r, path: r.lp, expect: null });
      } else if (isNew(p) && !fs.busy(p)) {
        await attempt(p, async () => {
          const h = await hash(p);
          if (h === r.md5) await this.remember(p, r, h);
          else await this.keepBoth(p, h, r, takenLocal, downloads, uploads, rep);
        });
      }
    }
    for (const p of [...locals.keys()].filter(isNew)) {
      const twin = byKey.get(keyOf(p));
      if (twin?.skip) rep.problems.push(`${p}: 드라이브의 같은 이름 파일이 ${WHY[twin.skip]} 파일이라 올리지 않았어요.`);
      else if (!twin || trackedIds.has(twin.id)) uploads.push(p);
    }

    // 5. Drive → here.
    for (const batch of batches(downloads)) {
      const got = new Map((await remote.get(batch.map((d) => d.r.id))).map((g) => [g.id, g]));
      for (const d of batch) {
        await attempt(d.path, async () => {
          const g = got.get(d.r.id);
          if (!g?.bytes) return;
          const h = md5(g.bytes);
          if (h !== g.md5) return; // changed while it was being read; next round
          if (fs.busy(d.path)) return;
          if (!(await fs.write(d.path, g.bytes, d.expect))) return; // touched here a moment ago; next round
          const rp = files[d.path]?.rp ?? d.r.lp;
          await this.remember(d.path, { id: d.r.id, lp: rp }, h);
          rep.down++;
        });
      }
      await save();
    }

    // 6. Here → Drive.
    for (const p of uploads) {
      const ext = extOf(p);
      if (!MIME[ext]) { rep.skipped.push({ path: p, why: WHY.type }); continue; }
      if (fs.busy(p)) continue;
      await attempt(p, async () => {
        const bytes = await fs.read(p), h = md5(bytes);
        if (bytes.length > MAX_BYTES) { rep.skipped.push({ path: p, why: WHY.size }); return; }
        if (!bytes.length) return; // a note that was only just created; it goes up once it says something
        const u = await remote.create(target(p), MIME[ext], bytes, h);
        if (u.file) { await this.uploaded(p, u.file.id, p, bytes, h); rep.up++; await save(); }
        else if (u.exists) rep.problems.push(`${p}: 드라이브에 같은 이름의 파일이 막 생겨서 다음에 다시 맞출게요.`);
      });
    }
    await save();
    return rep;
  }

  /** Record what was sent, not what is on disk now: typing during the upload must still count as an edit. */
  private async uploaded(path: string, id: string, rp: string, bytes: Uint8Array, hash: string) {
    const s = await this.fs.stat(path);
    const same = s && (await this.hashNow(path)) === hash;
    this.state.files[path] = { id, md5: hash, rp, size: same ? s.size : -1, mtime: same ? s.mtime : -1 };
  }

  private copyName(path: string, taken: (key: string) => boolean): string {
    const t = this.opt.now(), z = (n: number) => String(n).padStart(2, "0");
    const stamp = `${t.getFullYear()}-${z(t.getMonth() + 1)}-${z(t.getDate())} ${z(t.getHours())}${z(t.getMinutes())}`;
    for (let n = 1; ; n++) {
      const copy = join(dirOf(path), withTag(baseOf(path), ` (충돌 ${this.opt.device} ${stamp}${n > 1 ? ` ${n}` : ""})`));
      if (!taken(keyOf(copy))) return copy;
    }
  }

  /** Both sides changed: this device's text moves to its own file first, then Drive's text takes the name. */
  private async keepBoth(
    path: string, hash: string, r: Placed, taken: Set<string>,
    downloads: { r: Placed; path: string; expect: string | null }[], uploads: string[], rep: Report,
  ) {
    const bytes = await this.fs.read(path);
    if (md5(bytes) !== hash) return;
    let copy = "";
    // An interrupted round may already have made this copy.
    for (const f of await this.fs.list()) {
      if (dirOf(f.path) === dirOf(path) && f.size === bytes.length && f.path.includes(` (충돌 ${this.opt.device} `)
        && (await this.hashNow(f.path)) === hash) copy = f.path;
    }
    if (!copy) {
      copy = this.copyName(path, (k) => taken.has(k));
      if (!(await this.fs.write(copy, bytes, null))) return;
      taken.add(keyOf(copy));
      uploads.push(copy);
    }
    downloads.push({ r, path, expect: hash });
    rep.conflicts.push(copy);
  }
}

function* batches(list: { r: Placed; path: string; expect: string | null }[]) {
  let batch: typeof list = [], size = 0;
  for (const d of list) {
    if (batch.length && (batch.length >= BATCH_FILES || size + d.r.size > BATCH_BYTES)) {
      yield batch;
      batch = []; size = 0;
    }
    batch.push(d); size += d.r.size;
  }
  if (batch.length) yield batch;
}
