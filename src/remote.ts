import { fromB64, toB64 } from "./bytes";

export interface RemoteFolder { id: string; name: string; parent: string; created: string }
export interface RemoteFile extends RemoteFolder { md5: string | null; size: number; mime: string }
export interface Listing { root: string; roots?: string[]; folders: RemoteFolder[]; files: RemoteFile[] }
export interface Target { parent: string; dirs: string[]; name: string }
/** `folders` is missing when the script at Google is still the one-folder version. */
export interface Hello { name: string; folders?: { id: string; name?: string; error?: "root" | "nested" }[] }
export type WriteResult = { file?: RemoteFile; gone?: boolean; conflict?: boolean; exists?: boolean };

export interface Remote {
  list(): Promise<Listing>;
  /** Of these ids, the ones that are really deleted or moved out of the folder. */
  gone(ids: string[]): Promise<string[]>;
  get(ids: string[]): Promise<{ id: string; gone?: boolean; md5?: string; bytes?: Uint8Array }[]>;
  update(id: string, bytes: Uint8Array, md5: string, expect: string): Promise<WriteResult>;
  create(to: Target, mime: string, bytes: Uint8Array, md5: string): Promise<WriteResult>;
  move(id: string, to: Target): Promise<WriteResult>;
  trash(id: string, expect: string): Promise<WriteResult>;
}

export interface HttpReply { status: number; text: string; location?: string }
/** `post` sends the body once; `get` is only used to follow Google's one-time answer address. */
export interface Http { name: string; post(url: string, body: string): Promise<HttpReply>; get(url: string): Promise<HttpReply> }

export const MESSAGES: Record<string, string> = {
  auth: "열쇠가 맞지 않아요. 플러그인에서 스크립트를 다시 복사해 붙여넣고 새 버전으로 배포해 주세요.",
  no_drive_service: "구글 스크립트에 Drive API 서비스가 빠졌어요. 왼쪽 '서비스' 옆 +를 눌러 추가하고 새 버전으로 배포해 주세요.",
  unknown_root: "구글 스크립트에 이 폴더가 아직 없어요. 스크립트를 다시 복사해 붙여넣고, 배포 관리에서 새 버전으로 배포해 주세요.",
  nested: "이미 맞추고 있는 폴더 안에 있는 폴더예요. 바깥 폴더와 함께 맞춰져요.",
  root: "드라이브에서 맞출 폴더를 찾지 못했어요. 휴지통에 있는지 확인해 주세요.",
  verify: "올린 파일이 원본과 달라요. 다음에 다시 맞출게요.",
  bad_request: "구글 스크립트가 요청을 이해하지 못했어요. 스크립트를 다시 복사해 새 버전으로 배포해 주세요.",
};

export class RemoteError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

const WEBAPP = /^https:\/\/script\.google\.com\/(?:a\/macros\/[\w.-]+|macros(?:\/u\/\d+)?)\/s\/([\w-]{20,})\/exec\/?$/;
/** Only a deployed Apps Script address is accepted, so the key can never be sent anywhere else. */
export function deploymentId(url: string): string | null {
  return WEBAPP.exec(url.trim())?.[1] ?? null;
}
export const webAppUrl = (id: string) => `https://script.google.com/macros/s/${id}/exec`;

const parse = (r: HttpReply): any | null => {
  if (r.status !== 200) return null;
  try {
    const o = JSON.parse(r.text);
    return o && typeof o === "object" && "ok" in o ? o : null;
  } catch { return null; }
};

export class AppsScriptRemote implements Remote {
  private best = 0;
  /** The folders the script serves, as of the last list. Unknown with the one-folder script. */
  roots: string[] | null = null;
  /** `root`: the one Drive folder this speaks about. Empty: the script's first, until its id is known. */
  constructor(private url: string, private key: string, private https: Http[], public root = "") {}

  /** Every operation on the script side is safe to repeat, so a lost answer may simply be asked again. */
  private async call(op: string, args: object = {}): Promise<any> {
    // Escaped to plain ASCII so no layer in between can damage Korean names.
    const body = JSON.stringify({ ...args, ...(this.root ? { root: this.root } : {}), op, key: this.key })
      .replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    let offline: unknown = null;
    let page = "";
    for (let i = 0; i < this.https.length; i++) {
      const n = (this.best + i) % this.https.length;
      const http = this.https[n];
      try {
        let r = await http.post(this.url, body);
        if (r.status >= 300 && r.status < 400 && r.location && isGoogle(r.location)) r = await http.get(r.location);
        const o = parse(r);
        if (o) {
          if (!o.ok && o.error === "use_post") { page = "use_post"; continue; }
          this.best = n;
          if (!o.ok) throw new RemoteError(o.error, MESSAGES[o.error] ?? `구글 쪽 오류예요: ${o.message ?? o.error}`);
          return o;
        }
        page = `${r.status}`;
      } catch (e) {
        if (e instanceof RemoteError) throw e;
        offline = e;
      }
    }
    if (page === "401" || page === "403") {
      throw new RemoteError("page",
        `구글이 문을 열어 주지 않았어요 (${page}). 구글 스크립트의 배포 > 배포 관리에서 '액세스 권한이 있는 사용자'를 '모든 사용자'로 바꿔 주세요.`);
    }
    if (page) {
      throw new RemoteError("page",
        `구글이 예상과 다른 답을 보냈어요 (${page}). 배포할 때 '액세스 권한이 있는 사용자'가 '모든 사용자'인지 확인해 주세요. 잠깐의 오류일 수도 있어요.`);
    }
    throw new RemoteError("offline", `인터넷에 연결하지 못했어요. ${offline instanceof Error ? offline.message : ""}`.trim());
  }

  async ping(): Promise<Hello> {
    const o = await this.call("ping");
    return { name: o.folder, folders: Array.isArray(o.folders) ? o.folders : undefined };
  }
  async list(): Promise<Listing> {
    const o = await this.call("list");
    if (!Array.isArray(o.files) || !Array.isArray(o.folders)) throw new RemoteError("page", "드라이브 목록을 읽지 못했어요.");
    // The one-folder script ignores `root`. Its answer about another folder would read as mass deletion here.
    if (this.root && o.root !== this.root) throw new RemoteError("unknown_root", MESSAGES.unknown_root);
    this.root = o.root;
    this.roots = Array.isArray(o.roots) ? o.roots : null;
    return o;
  }
  async gone(ids: string[]): Promise<string[]> { return (await this.call("gone", { ids })).gone; }
  async get(ids: string[]) {
    const o = await this.call("get", { ids });
    return (o.files as any[]).map((f) => ({ id: f.id, gone: f.gone, md5: f.md5, bytes: f.gone ? undefined : fromB64(f.b64) }));
  }
  update(id: string, bytes: Uint8Array, md5: string, expect: string) {
    return this.call("put", { id, md5, expect, b64: toB64(bytes) });
  }
  create(to: Target, mime: string, bytes: Uint8Array, md5: string) {
    return this.call("put", { ...to, mime, md5, b64: toB64(bytes) });
  }
  move(id: string, to: Target) { return this.call("move", { id, ...to }); }
  trash(id: string, expect: string) { return this.call("trash", { id, expect }); }
}

function isGoogle(url: string) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "script.google.com" || u.hostname === "script.googleusercontent.com");
  } catch { return false; }
}

/** What moves the connection to a second device: the deployment and the key, nothing else. */
export function packCode(id: string, key: string) { return `shelf1.${id}.${key}`; }
export function unpackCode(s: string): { id: string; key: string } | null {
  const m = /^shelf1\.([\w-]{20,})\.([A-Za-z0-9]{40,})$/.exec(s.trim());
  return m ? { id: m[1], key: m[2] } : null;
}

/** The id inside a Drive folder address, or a bare id. */
export function folderId(s: string): string | null {
  const t = s.trim();
  if (/^[\w-]{20,}$/.test(t)) return t;
  try {
    const u = new URL(t);
    return u.protocol === "https:" && u.hostname === "drive.google.com" ? /\/folders\/([\w-]{20,})/.exec(u.pathname)?.[1] ?? null : null;
  } catch { return null; }
}
