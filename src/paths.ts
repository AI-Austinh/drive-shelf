import type { RemoteFile, RemoteFolder } from "./remote";

export const MIME: Record<string, string> = {
  md: "text/markdown", txt: "text/plain", csv: "text/csv", json: "application/json",
  canvas: "application/json", base: "text/yaml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", pdf: "application/pdf",
};
export const MAX_BYTES = 15 * 1024 * 1024;
const MAX_NAME_BYTES = 240; // file systems on phone and Mac stop at 255

export const extOf = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] ?? "").toLowerCase();
export const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
export const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const join = (d: string, n: string) => (d ? `${d}/${n}` : n);
/** Phone and Mac file systems ignore case, and Macs may hand over decomposed Hangul. */
export const keyOf = (p: string) => p.normalize("NFC").toLowerCase();
/** Hidden files and folders are never synced in either direction. */
export const hidden = (p: string) => p.split("/").some((s) => s.startsWith("."));

const WIDE: Record<string, string> = {
  "\\": "＼", "/": "／", ":": "：", "*": "＊", "?": "？", '"': "＂", "<": "＜", ">": "＞", "|": "｜",
};

/** Insert `tag` before the extension and shorten the name if the file system could not store it. */
export function withTag(name: string, tag: string): string {
  const m = /^(.+)(\.[^.]{1,10})$/.exec(name);
  const ext = m ? m[2] : "";
  const chars = Array.from(m ? m[1] : name);
  const size = (s: string) => new TextEncoder().encode(s).length;
  while (chars.length > 1 && size(chars.join("") + tag + ext) > MAX_NAME_BYTES) chars.pop();
  return chars.join("") + tag + ext;
}

/** A Drive name as it can be stored on the phone and the Mac. The Drive name itself stays as it is. */
export function localName(name: string): string {
  const s = name
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/[\\/:*?"<>|]/g, (c) => WIDE[c])
    .replace(/^\s+/, "")
    .replace(/[\s.]+$/, "") || "이름 없음";
  return withTag(s, "");
}

export interface Placed extends RemoteFile { lp: string; skip?: "type" | "size" | "hidden" }

/** Give every Drive file one stable, unique local path, even if Drive holds twins of a name. */
export function place(root: string, folders: RemoteFolder[], files: RemoteFile[]) {
  const dirs = new Map<string, string>([[root, ""]]);
  const taken = new Set<string>();
  const older = (a: { created: string; id: string }, b: { created: string; id: string }) =>
    a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1;
  const claim = (dir: string, name: string, id: string) => {
    let lp = join(dir, localName(name));
    if (taken.has(keyOf(lp))) lp = join(dir, withTag(localName(name), ` (같은 이름 ${id.slice(-5)})`));
    taken.add(keyOf(lp));
    return lp;
  };
  let rest = [...folders].sort(older);
  while (rest.length) {
    const later: RemoteFolder[] = [];
    for (const f of rest) {
      const d = dirs.get(f.parent);
      if (d === undefined) later.push(f);
      else dirs.set(f.id, claim(d, f.name, f.id));
    }
    if (later.length === rest.length) break;
    rest = later;
  }
  const placed: Placed[] = [];
  for (const f of [...files].sort(older)) {
    const d = dirs.get(f.parent);
    if (d === undefined) continue;
    const lp = claim(d, f.name, f.id);
    const skip = !f.md5 || !MIME[extOf(lp)] ? "type" : f.size > MAX_BYTES ? "size" : hidden(lp) ? "hidden" : undefined;
    placed.push({ ...f, lp, skip });
  }
  const dirIds = new Map<string, string>();
  for (const [id, lp] of dirs) dirIds.set(keyOf(lp), id);
  return { placed, dirIds };
}
