import { createHash } from 'node:crypto';
import { DriveError, type CreateMeta, type DriveApi, type DriveFile, type UpdateMeta } from '../src/sync/drive';

interface Stored extends DriveFile {
  content?: string;
  createdSeq: number;
}

/** 테스트용 메모리 Drive. version은 변경마다 오르고 md5는 내용으로 계산한다. */
export class FakeDrive {
  files = new Map<string, Stored>();
  clock = Date.parse('2026-12-21T00:00:00Z');
  seq = 0;
  failNext: { op: string; error?: DriveError; afterApply?: boolean } | null = null;
  calls: string[] = [];

  constructor(public permissionId = 'acc1') {}

  api(): DriveApi {
    const d = this;
    const hook = async <T>(op: string, fn: () => T): Promise<T> => {
      d.calls.push(op);
      const f = d.failNext;
      if (f && f.op === op) {
        d.failNext = null;
        if (f.afterApply) {
          fn();
          throw f.error ?? new DriveError('network', 'response lost');
        }
        throw f.error ?? new DriveError('network', 'offline');
      }
      return structuredClone(fn());
    };
    return {
      about: () => hook('about', () => ({ permissionId: d.permissionId, emailAddress: `${d.permissionId}@example.com` })),
      list: (q) => hook('list', () => d.query(q)),
      get: (id) => hook('get', () => d.view(id) ?? null),
      download: (id) =>
        hook('download', () => {
          const f = d.files.get(id);
          if (!f) throw new DriveError('notfound', 'nf');
          return f.content ?? '';
        }),
      downloadBytes: (id) =>
        hook('download', () => {
          const f = d.files.get(id);
          if (!f) throw new DriveError('notfound', 'nf');
          return new TextEncoder().encode(f.content ?? '').buffer as ArrayBuffer;
        }),
      generateIds: (n) => hook('generateIds', () => Array.from({ length: n }, () => `gen-${++d.seq}`)),
      create: (meta, content) => hook('create', () => d.create(meta, content)),
      update: (id, meta, opts, content) => hook('update', () => d.update(id, meta, opts ?? {}, content)),
      remove: (id) =>
        hook('remove', () => {
          d.files.delete(id);
        })
    };
  }

  private tick() {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private view(id: string): DriveFile | undefined {
    const f = this.files.get(id);
    if (!f) return undefined;
    const { content: _c, createdSeq: _s, ...rest } = f;
    void _c;
    void _s;
    return { ...rest, trashed: this.isTrashed(f) };
  }

  isTrashed(f: Stored): boolean {
    if (f.explicitlyTrashed) return true;
    const p = f.parents?.[0];
    const parent = p ? this.files.get(p) : undefined;
    return parent ? this.isTrashed(parent) : false;
  }

  private query(q: string): DriveFile[] {
    const m = /value='(\w+)'/.exec(q);
    const kind = m?.[1];
    const onlyLive = q.includes('trashed=false');
    return [...this.files.values()]
      .filter((f) => f.appProperties?.k === kind)
      .filter((f) => !onlyLive || !this.isTrashed(f))
      .map((f) => this.view(f.id)!);
  }

  create(meta: CreateMeta, content?: string): DriveFile {
    const id = meta.id ?? `id-${++this.seq}`;
    if (this.files.has(id)) throw new DriveError('exists', 'exists');
    const props: Record<string, string> = {};
    for (const [k, v] of Object.entries(meta.appProperties ?? {})) if (v !== null) props[k] = v;
    const f: Stored = {
      id,
      name: meta.name,
      mimeType: meta.mimeType,
      parents: meta.parents ?? ['drive-root'],
      trashed: false,
      explicitlyTrashed: false,
      version: '1',
      modifiedTime: this.tick(),
      createdTime: new Date(this.clock).toISOString(),
      appProperties: props,
      content,
      md5Checksum: content !== undefined ? md5(content) : undefined,
      createdSeq: ++this.seq
    };
    this.files.set(id, f);
    return this.view(id)!;
  }

  update(id: string, meta: UpdateMeta, opts: { addParents?: string; removeParents?: string }, content?: string): DriveFile {
    const f = this.files.get(id);
    if (!f) throw new DriveError('notfound', 'nf');
    if (meta.name !== undefined) f.name = meta.name;
    if (meta.trashed !== undefined) f.explicitlyTrashed = meta.trashed;
    if (meta.appProperties) {
      const props = { ...(f.appProperties ?? {}) };
      for (const [k, v] of Object.entries(meta.appProperties)) {
        if (v === null) delete props[k];
        else props[k] = v;
      }
      f.appProperties = props;
    }
    if (opts.addParents) f.parents = [opts.addParents];
    if (content !== undefined) {
      f.content = content;
      f.md5Checksum = md5(content);
    }
    f.version = String(Number(f.version) + 1);
    f.modifiedTime = this.tick();
    return this.view(id)!;
  }

  notes() {
    return [...this.files.values()].filter((f) => f.appProperties?.k === 'memo');
  }
  folders() {
    return [...this.files.values()].filter((f) => f.appProperties?.k === 'folder');
  }
  /** Drive 웹에서 사용자가 직접 하는 일 흉내 */
  webEdit(id: string, patch: { name?: string; content?: string; parent?: string; trashed?: boolean }) {
    this.update(id, { name: patch.name, trashed: patch.trashed }, { addParents: patch.parent }, patch.content);
  }
  rootId() {
    return [...this.files.values()].find((f) => f.appProperties?.k === 'root')!.id;
  }
}

function md5(s: string) {
  return createHash('md5').update(s, 'utf8').digest('hex');
}
