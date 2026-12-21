export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const TEXT_MIME = 'text/plain';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  trashed: boolean;
  explicitlyTrashed?: boolean;
  version: string;
  modifiedTime: string;
  md5Checksum?: string;
  appProperties?: Record<string, string>;
}

export interface CreateMeta {
  id?: string;
  name: string;
  mimeType: string;
  parents?: string[];
  appProperties?: Record<string, string | null>;
}

export interface UpdateMeta {
  name?: string;
  trashed?: boolean;
  appProperties?: Record<string, string | null>;
}

export type DriveErrorKind = 'auth' | 'quota' | 'network' | 'notfound' | 'exists' | 'rate' | 'other';

export class DriveError extends Error {
  constructor(readonly kind: DriveErrorKind, message: string, readonly status?: number) {
    super(message);
  }
}

/** 동기화 엔진이 사용하는 Drive 기능. 테스트에서는 메모리 구현으로 대체한다. */
export interface DriveApi {
  about(): Promise<{ permissionId: string; emailAddress: string }>;
  /** 휴지통 포함 전체 조회 (페이지 처리 포함) */
  list(q: string): Promise<DriveFile[]>;
  get(id: string): Promise<DriveFile | null>;
  download(id: string): Promise<string>;
  generateIds(count: number): Promise<string[]>;
  create(meta: CreateMeta, content?: string): Promise<DriveFile>;
  update(id: string, meta: UpdateMeta, opts?: { addParents?: string; removeParents?: string }, content?: string): Promise<DriveFile>;
  remove(id: string): Promise<void>;
}

const FIELDS = 'id,name,mimeType,parents,trashed,explicitlyTrashed,version,modifiedTime,md5Checksum,appProperties';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

/** 실제 Google Drive REST v3 구현 */
export class RestDrive implements DriveApi {
  constructor(private token: () => Promise<string>) {}

  private async req(url: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      const token = await this.token();
      res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` } });
    } catch (e) {
      if (e instanceof DriveError) throw e;
      throw new DriveError('network', String(e));
    }
    if (res.ok) return res;
    let reason = '';
    let message = res.statusText;
    try {
      const body = await res.json();
      reason = body?.error?.errors?.[0]?.reason ?? '';
      message = body?.error?.message ?? message;
    } catch {
      /* ignore */
    }
    if (res.status === 401) throw new DriveError('auth', message, 401);
    if (res.status === 404) throw new DriveError('notfound', message, 404);
    if (res.status === 409) throw new DriveError('exists', message, 409);
    if (reason === 'storageQuotaExceeded' || reason === 'quotaExceeded') throw new DriveError('quota', message, res.status);
    if (res.status === 403 && /rateLimit/i.test(reason)) throw new DriveError('rate', message, 403);
    if (res.status === 429 || res.status >= 500) throw new DriveError('rate', message, res.status);
    if (res.status === 403) throw new DriveError('auth', message, 403);
    throw new DriveError('other', message, res.status);
  }

  async about() {
    const r = await this.req(`${API}/about?fields=user(permissionId,emailAddress)`);
    const j = await r.json();
    return { permissionId: j.user.permissionId as string, emailAddress: j.user.emailAddress as string };
  }

  async list(q: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({ q, fields: `nextPageToken,files(${FIELDS})`, pageSize: '1000', spaces: 'drive' });
      if (pageToken) params.set('pageToken', pageToken);
      const r = await this.req(`${API}/files?${params}`);
      const j = await r.json();
      out.push(...(j.files ?? []));
      pageToken = j.nextPageToken ?? '';
    } while (pageToken);
    return out;
  }

  async get(id: string): Promise<DriveFile | null> {
    try {
      const r = await this.req(`${API}/files/${encodeURIComponent(id)}?fields=${FIELDS}`);
      return await r.json();
    } catch (e) {
      if (e instanceof DriveError && e.kind === 'notfound') return null;
      throw e;
    }
  }

  async download(id: string): Promise<string> {
    const r = await this.req(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    const buf = await r.arrayBuffer();
    return decodeText(buf);
  }

  async generateIds(count: number): Promise<string[]> {
    const r = await this.req(`${API}/files/generateIds?count=${count}&space=drive&type=files`);
    return (await r.json()).ids;
  }

  private multipart(meta: object, content: string): { body: Blob; type: string } {
    const boundary = 'memo' + Math.random().toString(36).slice(2);
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
      JSON.stringify(meta),
      `\r\n--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n`,
      content,
      `\r\n--${boundary}--`
    ]);
    return { body, type: `multipart/related; boundary=${boundary}` };
  }

  async create(meta: CreateMeta, content?: string): Promise<DriveFile> {
    if (content === undefined) {
      const r = await this.req(`${API}/files?fields=${FIELDS}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meta)
      });
      return r.json();
    }
    const { body, type } = this.multipart(meta, content);
    const r = await this.req(`${UPLOAD}/files?uploadType=multipart&fields=${FIELDS}`, {
      method: 'POST',
      headers: { 'Content-Type': type },
      body
    });
    return r.json();
  }

  async update(id: string, meta: UpdateMeta, opts: { addParents?: string; removeParents?: string } = {}, content?: string) {
    const params = new URLSearchParams({ fields: FIELDS });
    if (opts.addParents) params.set('addParents', opts.addParents);
    if (opts.removeParents) params.set('removeParents', opts.removeParents);
    if (content === undefined) {
      const r = await this.req(`${API}/files/${encodeURIComponent(id)}?${params}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meta)
      });
      return r.json();
    }
    params.set('uploadType', 'multipart');
    const { body, type } = this.multipart(meta, content);
    const r = await this.req(`${UPLOAD}/files/${encodeURIComponent(id)}?${params}`, {
      method: 'PATCH',
      headers: { 'Content-Type': type },
      body
    });
    return r.json();
  }

  async remove(id: string): Promise<void> {
    try {
      await this.req(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (e) {
      if (e instanceof DriveError && e.kind === 'notfound') return;
      throw e;
    }
  }
}

/** UTF-8(BOM 포함)과 UTF-16 텍스트를 읽는다. PC 메모장에서 만든 파일도 깨지지 않게 한다. */
export function decodeText(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder('utf-8').decode(b.subarray(3));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    // 한국어 Windows 기본 인코딩(CP949)으로 저장된 파일
    try {
      return new TextDecoder('euc-kr').decode(b);
    } catch {
      return new TextDecoder('utf-8').decode(b);
    }
  }
}
