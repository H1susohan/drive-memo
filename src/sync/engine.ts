import { getMeta, putMeta, uid } from '../core/db';
import type { Store } from '../core/store';
import { LOCAL_OWNER, type Folder, type Note, type RemoteVersion, type SyncBase, type SyncProblem } from '../core/types';
import { dedupeName, noteFileBase, safeFileBase, stripFileName, TITLE_MAX } from '../core/title';
import { DriveError, FOLDER_MIME, TEXT_MIME, type DriveApi, type DriveFile } from './drive';
import { chunkName, FORMAT_VERSION, KIND_KEY, readName, storableName, withoutNulls } from './props';

export interface SyncState {
  running: boolean;
  problem: SyncProblem;
  message?: string;
  lastSyncAt?: number;
}

/** 앱이 모르는 폴더(메모장 밖)로 옮겨진 메모의 위치 표시 */
const OUTSIDE = '__outside__';

const remoteTrashed = (f: DriveFile) => f.explicitlyTrashed ?? f.trashed;
const kindOf = (f: DriveFile) => f.appProperties?.[KIND_KEY];

interface NoteValues {
  title: string;
  body: string;
  folderId: string | null;
  trashed: boolean;
}

interface Ctx {
  account: string;
  drive: DriveApi;
  root: string;
  /** Drive의 이 앱 파일 전체 (쓰기 결과로 갱신) */
  remote: Map<string, DriveFile>;
}

function detectEol(raw: string): '\n' | '\r\n' {
  return /\r\n/.test(raw) ? '\r\n' : '\n';
}
function toLf(raw: string) {
  return raw.replace(/\r\n?/g, '\n');
}
function fromLf(body: string, eol: '\n' | '\r\n' | undefined) {
  return eol === '\r\n' ? body.replace(/\n/g, '\r\n') : body;
}

/**
 * 기기 저장소와 Drive를 맞추는 엔진 (기획서 v0.3 4장).
 * 마지막으로 일치를 확인한 기준본과 양쪽을 필드별(제목·본문·위치·삭제)로 비교한다.
 * 겹치지 않는 변경은 자동으로 합치고, 본문이 양쪽에서 다르게 바뀌면 '두 버전 확인'으로 보낸다.
 * 수정 시각이 늦다는 이유만으로 덮어쓰지 않는다.
 */
export class SyncEngine {
  state: SyncState = { running: false, problem: null };
  activeNoteId: string | null = null;
  /** 인증 오류를 받았을 때: 조용히 재발급할 수 있으면 'auth-refresh', 아니면 'auth' */
  onAuthError: () => SyncProblem = () => 'auth';
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = 0;
  private again = false;
  private current: Promise<void> | null = null;

  constructor(
    readonly store: Store,
    private driveFor: (account: string) => DriveApi | null
  ) {}

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setState(patch: Partial<SyncState>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  /** 입력이 멈춘 뒤 등 일정 시간 후 동기화 */
  schedule(delayMs: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.syncNow();
    }, delayMs);
  }

  /** 같은 계정의 동기화가 겹치지 않게 한 번에 하나만 실행한다 */
  syncNow(): Promise<void> {
    if (this.current) {
      this.again = true;
      return this.current;
    }
    this.current = (async () => {
      try {
        let rounds = 0;
        do {
          this.again = false;
          await this.runOnce();
        } while (this.again && ++rounds < 5);
      } finally {
        this.current = null;
      }
    })();
    return this.current;
  }

  private async runOnce() {
    const account = this.store.owner;
    if (account === LOCAL_OWNER) return;
    const drive = this.driveFor(account);
    if (!drive) {
      this.setState({ problem: this.onAuthError() });
      return;
    }
    this.setState({ running: true });
    try {
      const run = () => this.syncAccount(account, drive);
      const locks = (globalThis.navigator as Navigator | undefined)?.locks;
      if (locks) await locks.request(`drive-memo-sync-${account}`, run);
      else await run();
      this.retryDelay = 0;
      this.setState({ running: false, problem: null, message: undefined, lastSyncAt: Date.now() });
    } catch (e) {
      const kind = e instanceof DriveError ? e.kind : 'other';
      const problem: SyncProblem =
        kind === 'auth' ? this.onAuthError() : kind === 'quota' ? 'quota' : kind === 'network' || kind === 'rate' ? 'network' : 'error';
      this.again = false;
      this.setState({ running: false, problem, message: e instanceof Error ? e.message : String(e) });
      if (problem === 'network' || problem === 'error') {
        // 간격을 늘려 재시도 (최대 5분)
        this.retryDelay = Math.min(this.retryDelay ? this.retryDelay * 2 : 5000, 300000);
        this.schedule(this.retryDelay);
      }
    }
  }

  // ------------------------------------------------------------------

  async syncAccount(account: string, drive: DriveApi): Promise<void> {
    const root = await this.ensureRoot(account, drive);
    const [folders, notes] = await Promise.all([
      drive.list(`appProperties has { key='${KIND_KEY}' and value='folder' }`),
      drive.list(`appProperties has { key='${KIND_KEY}' and value='memo' }`)
    ]);
    const ctx: Ctx = { account, drive, root, remote: new Map([...folders, ...notes].map((f) => [f.id, f])) };
    await this.syncFolders(ctx);
    await this.syncNotes(ctx);
    await this.fixDuplicateNames(ctx);
    await this.runPurges(ctx);
    const meta = await getMeta(this.store.db);
    if (meta.accounts[account]) {
      meta.accounts[account].lastSyncAt = Date.now();
      await putMeta(this.store.db, meta);
    }
    this.store.emit();
  }

  private async ensureRoot(account: string, drive: DriveApi): Promise<string> {
    const meta = await getMeta(this.store.db);
    const acc = meta.accounts[account] ?? { id: account, email: '' };
    if (acc.rootDriveId) {
      const f = await drive.get(acc.rootDriveId);
      if (f && !f.trashed) return f.id;
    }
    const found = (await drive.list(`appProperties has { key='${KIND_KEY}' and value='root' } and trashed=false`)).sort((a, b) =>
      (a.createdTime ?? a.modifiedTime).localeCompare(b.createdTime ?? b.modifiedTime)
    );
    const root =
      found[0] ??
      (await drive.create({ name: '메모장', mimeType: FOLDER_MIME, appProperties: { [KIND_KEY]: 'root', fv: FORMAT_VERSION } }));
    acc.rootDriveId = root.id;
    meta.accounts[account] = acc;
    await putMeta(this.store.db, meta);
    return root.id;
  }

  private ownedFolders(account: string): Promise<Folder[]> {
    return this.store.db.getAllFromIndex('folders', 'owner', account);
  }

  private ownedNotes(account: string): Promise<Note[]> {
    return this.store.db.getAllFromIndex('notes', 'owner', account);
  }

  /** Drive 상위 폴더 → 기기 폴더 ID. 루트면 null, 앱이 모르는 폴더면 undefined */
  private async localParentOf(ctx: Ctx, f: DriveFile): Promise<string | null | undefined> {
    const p = f.parents?.[0];
    if (!p || p === ctx.root) return null;
    const folders = await this.ownedFolders(ctx.account);
    return folders.find((x) => x.driveId === p && x.driveCreated)?.id;
  }

  private async driveParentOf(ctx: Ctx, folderId: string | null): Promise<string> {
    if (!folderId || folderId === OUTSIDE) return ctx.root;
    const p = await this.store.getFolder(folderId);
    return p?.driveCreated && p.driveId && p.owner === ctx.account ? p.driveId : ctx.root;
  }

  /** 같은 Drive 폴더 안에서 겹치지 않는 파일명 */
  private uniqueName(ctx: Ctx, parent: string, base: string, ext: string, selfId?: string) {
    const taken = new Set(
      [...ctx.remote.values()].filter((x) => x.id !== selfId && x.parents?.[0] === parent && !x.trashed).map((x) => x.name.toLowerCase())
    );
    return dedupeName(base, ext, taken);
  }

  // ---------------------------- 폴더 ----------------------------

  private remoteFolderName(f: DriveFile, base?: SyncBase): string {
    const prop = readName(f.appProperties);
    const expected = safeFileBase(prop);
    const actual = stripFileName(f.name);
    // Drive 웹에서 폴더 이름을 바꿨으면 그 이름을 받는다
    if (prop && actual !== stripFileName(expected) && (!base || actual !== stripFileName(base.fileName))) return actual.slice(0, TITLE_MAX);
    return prop || actual;
  }

  private async syncFolders(ctx: Ctx) {
    const remoteFolders = [...ctx.remote.values()].filter((f) => kindOf(f) === 'folder');
    let locals = await this.ownedFolders(ctx.account);
    const known = new Set(locals.filter((f) => f.driveId).map((f) => f.driveId!));
    const usedIds = new Set((await this.store.db.getAllKeys('folders')) as string[]);

    // 1) 처음 보는 원격 폴더를 상위부터 기기에 만든다
    let pending = remoteFolders.filter((f) => !known.has(f.id) && !remoteTrashed(f));
    for (let progress = true; pending.length && progress; ) {
      progress = false;
      for (const f of [...pending]) {
        const p = f.parents?.[0];
        if (pending.some((x) => x.id === p)) continue;
        const parentId = (await this.localParentOf(ctx, f)) ?? null;
        const name = this.remoteFolderName(f);
        const wanted = f.appProperties?.id;
        const id = wanted && !usedIds.has(wanted) ? wanted : uid();
        usedIds.add(id);
        await this.store.db.put('folders', {
          id,
          owner: ctx.account,
          parentId,
          name,
          createdAt: Date.parse(f.createdTime ?? f.modifiedTime),
          modifiedAt: Date.parse(f.modifiedTime),
          trashed: false,
          rev: 0,
          ackRev: 0,
          driveId: f.id,
          driveCreated: true,
          base: { driveVersion: f.version, driveModifiedTime: f.modifiedTime, name, parentId, trashed: false, fileName: f.name }
        });
        pending = pending.filter((x) => x !== f);
        progress = true;
      }
    }

    // 2) 기기 폴더를 상위부터 반영한다
    locals = await this.ownedFolders(ctx.account);
    const byId = new Map(locals.map((f) => [f.id, f]));
    const depth = (f: Folder) => {
      let d = 0;
      for (let cur = f.parentId; cur && d < 100; d++) cur = byId.get(cur)?.parentId ?? null;
      return d;
    };
    locals.sort((a, b) => depth(a) - depth(b));
    for (const observed of locals) {
      const fresh = await this.store.getFolder(observed.id); // 앞선 처리(부분 복원 등)로 바뀌었을 수 있다
      if (fresh) await this.syncFolder(ctx, fresh);
    }
  }

  private async syncFolder(ctx: Ctx, observed: Folder) {
    const { drive } = ctx;
    let f = observed;
    let rf: DriveFile | null | undefined;

    if (!f.driveCreated) {
      if (f.trashed) return;
      if (!f.driveId) {
        const [id] = await drive.generateIds(1);
        f = { ...f, driveId: id };
        await this.patchFolder(f.id, (c) => ({ ...c, driveId: id }));
      } else {
        rf = await drive.get(f.driveId); // 지난번 생성 응답이 끊겼는지 확인
      }
      if (!rf) {
        const parent = await this.driveParentOf(ctx, f.parentId);
        try {
          rf = await drive.create({
            id: f.driveId,
            name: this.uniqueName(ctx, parent, safeFileBase(f.name), ''),
            mimeType: FOLDER_MIME,
            parents: [parent],
            appProperties: { [KIND_KEY]: 'folder', id: f.id, fv: FORMAT_VERSION, ...withoutNulls(chunkName(f.name)) }
          });
        } catch (e) {
          if (!(e instanceof DriveError && e.kind === 'exists')) throw e;
          rf = await drive.get(f.driveId!);
          if (!rf) throw e;
        }
        ctx.remote.set(rf.id, rf);
        const parentId = parent === ctx.root ? null : f.parentId;
        await this.commitFolder(f, { name: f.name, parentId: f.parentId, trashed: false }, this.folderBase(rf, f.name, parentId, false));
        return;
      }
      await this.patchFolder(f.id, (c) => ({ ...c, driveCreated: true }));
      f = { ...f, driveCreated: true, base: undefined };
    } else {
      rf = ctx.remote.get(f.driveId!) ?? (await drive.get(f.driveId!));
    }

    if (!rf) {
      // Drive에서 영구 삭제됨(404 확인): 기기에서는 휴지통으로 옮기고 연결을 끊어 복원 시 다시 만든다
      await this.patchFolder(f.id, (c) => ({ ...c, trashed: true, trashedAt: Date.now(), driveId: undefined, driveCreated: false, base: undefined }));
      return;
    }
    ctx.remote.set(rf.id, rf);

    const base: SyncBase = f.base ?? this.folderBase(rf, this.remoteFolderName(rf), (await this.localParentOf(ctx, rf)) ?? null, remoteTrashed(rf));
    const remoteChanged = rf.version !== base.driveVersion;
    const r = remoteChanged
      ? { name: this.remoteFolderName(rf, base), parentId: (await this.localParentOf(ctx, rf)) ?? null, trashed: remoteTrashed(rf) }
      : { name: base.name, parentId: base.parentId, trashed: base.trashed };
    const l = { name: f.name, parentId: f.parentId, trashed: f.trashed };
    const b = { name: base.name, parentId: base.parentId, trashed: base.trashed };

    const m = { ...r };
    // 이름: 양쪽이 다르게 바꿨으면 Drive 이름을 쓰고 알림으로 되돌릴 수 있게 한다
    if (l.name !== b.name) {
      if (r.name !== b.name && r.name !== l.name) {
        this.store.notify({
          kind: 'folder-name-conflict',
          text: `다른 기기에서 폴더 이름을 '${r.name}'(으)로 바꿨어요.`,
          targetId: f.id,
          value: l.name,
          action: `'${l.name}'(으)로 바꾸기`
        });
      } else m.name = l.name;
    }
    // 위치: 양쪽이 다르게 옮겼으면 Drive 위치. 기기 이동이 순환을 만들면 취소한다
    if (l.parentId !== b.parentId && !(r.parentId !== b.parentId && r.parentId !== l.parentId)) {
      if (await this.makesCycle(ctx, f.id, l.parentId)) {
        this.store.notify({ kind: 'cycle-cancelled', text: `'${f.name}' 폴더 이동은 다른 기기의 이동과 겹쳐 취소했어요.`, targetId: f.id });
      } else m.parentId = l.parentId;
    }
    // 삭제: 이름을 바꾼 폴더가 다른 쪽에서 삭제됐으면 삭제를 유지하고 새 이름을 적용한다
    if (l.trashed !== b.trashed) m.trashed = l.trashed;
    // 다른 쪽에서 폴더를 지웠지만 이 기기에서 그 안을 고쳤으면, 고친 항목과 폴더만 복원한다
    if (r.trashed && r.trashed !== b.trashed && !l.trashed && (await this.subtreeHasChanges(ctx.account, f.id))) {
      m.trashed = false;
      await this.trashUnchangedIn(ctx.account, f.id);
      this.store.notify({ kind: 'folder-partial-restore', text: '삭제한 폴더에 다른 기기 변경이 있어 일부를 복원했어요.', targetId: f.id });
    }

    let result = rf;
    const newParent = await this.driveParentOf(ctx, m.parentId);
    const oldParent = rf.parents?.[0];
    const nameChanged = m.name !== r.name || readName(rf.appProperties) !== storableName(m.name);
    if (nameChanged || m.parentId !== r.parentId || m.trashed !== r.trashed) {
      result = await drive.update(
        rf.id,
        {
          ...(nameChanged || newParent !== oldParent ? { name: this.uniqueName(ctx, newParent, safeFileBase(m.name), '', rf.id) } : {}),
          trashed: m.trashed,
          appProperties: chunkName(m.name)
        },
        newParent !== oldParent ? { addParents: newParent, removeParents: oldParent } : {}
      );
      ctx.remote.set(result.id, result);
    }
    const baseParent = newParent === ctx.root ? null : m.parentId;
    await this.commitFolder(f, m, this.folderBase(result, m.name, baseParent, m.trashed));
  }

  private folderBase(rf: DriveFile, name: string, parentId: string | null, trashed: boolean): SyncBase {
    return { driveVersion: rf.version, driveModifiedTime: rf.modifiedTime, name, parentId, trashed, fileName: rf.name };
  }

  /** folderId를 newParent 아래로 옮기면 순환이 생기는지 (Drive 쪽 최신 위치 기준) */
  private async makesCycle(ctx: Ctx, folderId: string, newParent: string | null): Promise<boolean> {
    const folders = await this.ownedFolders(ctx.account);
    const byId = new Map(folders.map((f) => [f.id, f]));
    const parentOf = async (id: string): Promise<string | null> => {
      const f = byId.get(id);
      if (!f) return null;
      const rf = f.driveId ? ctx.remote.get(f.driveId) : undefined;
      if (rf && f.base && rf.version !== f.base.driveVersion) return (await this.localParentOf(ctx, rf)) ?? null;
      return f.parentId;
    };
    for (let cur = newParent, guard = 0; cur && guard < 100; guard++) {
      if (cur === folderId) return true;
      cur = await parentOf(cur);
    }
    return false;
  }

  private async subtreeIds(account: string, folderId: string): Promise<Set<string>> {
    const folders = await this.ownedFolders(account);
    const ids = new Set([folderId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of folders)
        if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
          ids.add(f.id);
          grew = true;
        }
    }
    return ids;
  }

  private noteChanged(n: Note) {
    if (!n.driveCreated) return !!(n.title.trim() || n.body.trim());
    return n.rev > n.ackRev;
  }

  private async subtreeHasChanges(account: string, folderId: string) {
    const ids = await this.subtreeIds(account, folderId);
    const folders = (await this.ownedFolders(account)).filter((f) => ids.has(f.id) && f.id !== folderId);
    if (folders.some((f) => !f.driveCreated && !f.trashed)) return true;
    const notes = (await this.ownedNotes(account)).filter((n) => n.folderId && ids.has(n.folderId) && !n.trashed);
    return notes.some((n) => this.noteChanged(n));
  }

  /** 폴더 안에서 변경이 없는 메모·하위 폴더는 휴지통에 남긴다 */
  private async trashUnchangedIn(account: string, folderId: string) {
    const ids = await this.subtreeIds(account, folderId);
    const folders = (await this.ownedFolders(account)).filter((f) => ids.has(f.id));
    const notes = (await this.ownedNotes(account)).filter((n) => n.folderId && ids.has(n.folderId) && !n.trashed);
    const keepFolders = new Set<string>([folderId]);
    const byId = new Map(folders.map((f) => [f.id, f]));
    const keepChain = (id: string | null) => {
      for (let cur = id, g = 0; cur && g < 100; g++) {
        keepFolders.add(cur);
        cur = byId.get(cur)?.parentId ?? null;
      }
    };
    for (const n of notes) if (this.noteChanged(n)) keepChain(n.folderId);
    for (const f of folders) if (!f.driveCreated && !f.trashed) keepChain(f.id);
    const t = Date.now();
    for (const n of notes) {
      if (!this.noteChanged(n)) await this.patchNote(n.id, (c) => ({ ...c, trashed: true, trashedAt: t, rev: c.rev + 1 }));
    }
    for (const f of folders) {
      if (f.id === folderId) continue;
      if (!keepFolders.has(f.id) && !f.trashed && f.parentId && keepFolders.has(f.parentId))
        await this.patchFolder(f.id, (c) => ({ ...c, trashed: true, trashedAt: t, rev: c.rev + 1 }));
    }
  }

  private async patchFolder(id: string, fn: (f: Folder) => Folder) {
    const tx = this.store.db.transaction('folders', 'readwrite');
    const cur = await tx.store.get(id);
    if (cur) await tx.store.put(fn(cur));
    await tx.done;
  }

  /** 사용자가 동기화 중에 다시 바꾼 항목은 덮어쓰지 않는다 */
  private async commitFolder(observed: Folder, m: { name: string; parentId: string | null; trashed: boolean }, base: SyncBase) {
    const tx = this.store.db.transaction('folders', 'readwrite');
    const cur = await tx.store.get(observed.id);
    if (cur) {
      const next: Folder = { ...cur, base, driveCreated: true, driveId: observed.driveId ?? cur.driveId };
      if (cur.name === observed.name) next.name = m.name;
      if (cur.parentId === observed.parentId) next.parentId = m.parentId;
      if (cur.trashed === observed.trashed) {
        if (m.trashed && !cur.trashed) next.trashedAt = Date.now();
        if (!m.trashed) next.trashedAt = undefined;
        next.trashed = m.trashed;
      }
      if (next.name === base.name && next.parentId === base.parentId && next.trashed === base.trashed) next.ackRev = cur.rev;
      await tx.store.put(next);
    }
    await tx.done;
  }

  // ---------------------------- 메모 ----------------------------

  /** 제목 기준값은 appProperties. 단, Drive 웹에서 파일 이름을 바꿨으면 그 이름을 새 제목으로 받는다 */
  private remoteNoteTitle(rf: DriveFile, body: string, base?: SyncBase): string {
    const prop = readName(rf.appProperties);
    const actual = stripFileName(rf.name);
    const expected = stripFileName(noteFileBase(prop, body));
    if (actual !== expected && (!base || actual !== stripFileName(base.fileName))) return [...actual].slice(0, TITLE_MAX).join('');
    return prop;
  }

  private async downloadBody(ctx: Ctx, id: string): Promise<{ body: string; eol: '\n' | '\r\n' }> {
    const raw = await ctx.drive.download(id);
    return { body: toLf(raw), eol: detectEol(raw) };
  }

  private async syncNotes(ctx: Ctx) {
    const remoteNotes = [...ctx.remote.values()].filter((f) => kindOf(f) === 'memo');
    const locals = await this.ownedNotes(ctx.account);
    const known = new Set(locals.filter((n) => n.driveId).map((n) => n.driveId!));
    const usedIds = new Set((await this.store.db.getAllKeys('notes')) as string[]);

    // 1) 처음 보는 원격 메모: 목록을 먼저 만들고 본문을 내려받는다. 못 받은 글은 '다운로드 대기'로 남긴다
    for (const rf of remoteNotes) {
      if (known.has(rf.id) || remoteTrashed(rf)) continue;
      const parent = await this.localParentOf(ctx, rf);
      if (parent === undefined) continue; // 메모장 밖의 파일은 들이지 않는다
      const wanted = rf.appProperties?.id;
      const id = wanted && !usedIds.has(wanted) ? wanted : uid();
      usedIds.add(id);
      const note: Note = {
        id,
        owner: ctx.account,
        folderId: parent,
        title: readName(rf.appProperties),
        body: '',
        createdAt: Date.parse(rf.createdTime ?? rf.modifiedTime),
        modifiedAt: Date.parse(rf.modifiedTime),
        trashed: false,
        rev: 0,
        ackRev: 0,
        driveId: rf.id,
        driveCreated: true,
        downloadPending: true,
        importSrc: rf.appProperties?.src
      };
      await this.store.db.put('notes', note);
      locals.push(note);
    }

    for (const observed of locals) {
      try {
        const fresh = await this.store.getNote(observed.id);
        if (fresh && fresh.owner === ctx.account) await this.syncNote(ctx, fresh);
      } catch (e) {
        if (e instanceof DriveError && (e.kind === 'auth' || e.kind === 'quota' || e.kind === 'network' || e.kind === 'rate')) throw e;
        // 한 메모의 오류로 나머지 동기화를 멈추지 않는다
        console.warn('note sync failed', observed.id, e);
      }
    }
  }

  private async createRemoteNote(ctx: Ctx, n: Note): Promise<DriveFile> {
    const parent = await this.driveParentOf(ctx, n.folderId);
    try {
      return await ctx.drive.create(
        {
          id: n.driveId,
          name: this.uniqueName(ctx, parent, noteFileBase(n.title, n.body), '.txt'),
          mimeType: TEXT_MIME,
          parents: [parent],
          appProperties: {
            [KIND_KEY]: 'memo',
            id: n.id,
            fv: FORMAT_VERSION,
            ...withoutNulls(chunkName(n.title)),
            ...(n.importSrc ? { src: n.importSrc } : {})
          }
        },
        fromLf(n.body, n.eol)
      );
    } catch (e) {
      if (!(e instanceof DriveError && e.kind === 'exists')) throw e;
      const existing = await ctx.drive.get(n.driveId!);
      if (!existing) throw e;
      return existing;
    }
  }

  private async syncNote(ctx: Ctx, observed: Note): Promise<void> {
    const { drive } = ctx;
    let n = observed;
    if (n.conflict) return; // 사용자가 고를 때까지 기다린다
    if (n.pendingRemote) {
      // 편집 중에 받은 새 버전. 편집기를 떠났는데 그사이 더 고치지 않았으면 조용히 반영하고, 고쳤으면 두 버전 확인으로
      if (this.activeNoteId === n.id) return;
      const pr = n.pendingRemote;
      if (n.title === pr.localTitle && n.body === pr.localBody) {
        await this.patchNote(n.id, (cur) => ({
          ...cur,
          title: pr.title,
          body: pr.body,
          pendingRemote: undefined,
          modifiedAt: Date.parse(pr.modifiedTime) || cur.modifiedAt,
          ackRev: cur.base && cur.folderId === cur.base.parentId && cur.trashed === cur.base.trashed ? cur.rev : cur.ackRev
        }));
      } else {
        await this.patchNote(n.id, (cur) => ({ ...cur, conflict: { ...pr, localTitle: undefined, localBody: undefined }, pendingRemote: undefined }));
      }
      return;
    }

    if (n.downloadPending) {
      const rf = ctx.remote.get(n.driveId!);
      if (!rf) return;
      const { body, eol } = await this.downloadBody(ctx, rf.id);
      const title = this.remoteNoteTitle(rf, body);
      const parentId = (await this.localParentOf(ctx, rf)) ?? null;
      const base = this.noteBase(rf, { title, body, folderId: parentId, trashed: remoteTrashed(rf) });
      await this.patchNote(n.id, (cur) => ({ ...cur, body, title, eol, folderId: parentId, downloadPending: false, base, ackRev: cur.rev }));
      return;
    }

    let rf: DriveFile | null | undefined;
    if (!n.driveCreated) {
      if (!n.title.trim() && !n.body.trim()) return; // 빈 새 메모는 Drive에 만들지 않는다
      if (n.trashed || n.outside) return;
      if (!n.driveId) {
        const [id] = await drive.generateIds(1);
        n = { ...n, driveId: id };
        await this.patchNote(n.id, (cur) => ({ ...cur, driveId: id }));
      } else {
        rf = await drive.get(n.driveId); // 지난 생성 응답이 끊겼을 수 있다
      }
      if (!rf) {
        rf = await this.createRemoteNote(ctx, n);
        ctx.remote.set(rf.id, rf);
        const folderId = rf.parents?.[0] === ctx.root ? null : n.folderId;
        await this.commitNote(n, { title: n.title, body: n.body, folderId: n.folderId, trashed: false }, this.noteBase(rf, { title: n.title, body: n.body, folderId, trashed: false }));
        return;
      }
      // 이미 Drive에 있었다(응답 유실): 원격 내용을 기준으로 삼아 일반 비교
      ctx.remote.set(rf.id, rf);
      await this.patchNote(n.id, (cur) => ({ ...cur, driveCreated: true }));
      n = { ...n, driveCreated: true, base: undefined };
    } else {
      rf = ctx.remote.get(n.driveId!) ?? (await drive.get(n.driveId!)); // 목록에 없으면 ID로 다시 확인한다
    }

    if (!rf) {
      // Drive에서 영구 삭제됨(404). 기기에서 고친 글이면 새 파일로 다시 올린다
      const edited = !n.base || n.title !== n.base.name || n.body !== (n.base.body ?? '');
      if (edited && !n.trashed) {
        await this.patchNote(n.id, (cur) => ({ ...cur, driveId: undefined, driveCreated: false, base: undefined }));
        this.store.notify({ kind: 'reuploaded', text: 'Drive에서 삭제된 메모를 다시 올렸어요.', targetId: n.id });
        const fresh = await this.store.getNote(n.id);
        if (fresh) await this.syncNote(ctx, fresh);
      } else {
        await this.patchNote(n.id, (cur) => ({ ...cur, trashed: true, trashedAt: Date.now(), driveId: undefined, driveCreated: false, base: undefined, ackRev: cur.rev }));
      }
      return;
    }
    ctx.remote.set(rf.id, rf);

    // 기준이 없는 경우(응답 유실 후 재확인) 원격 내용을 기준으로 삼는다
    let base = n.base;
    let fetched: { body: string; eol: '\n' | '\r\n' } | undefined;
    if (!base) {
      fetched = await this.downloadBody(ctx, rf.id);
      base = this.noteBase(rf, {
        title: this.remoteNoteTitle(rf, fetched.body),
        body: fetched.body,
        folderId: (await this.localParentOf(ctx, rf)) ?? null,
        trashed: remoteTrashed(rf)
      });
    }

    const remoteChanged = rf.version !== base.driveVersion;
    const b: NoteValues = { title: base.name, body: base.body ?? '', folderId: base.parentId, trashed: base.trashed };
    let r: NoteValues = { ...b };
    let eol = n.eol;
    if (remoteChanged) {
      const parent = await this.localParentOf(ctx, rf);
      if (parent === undefined && !remoteTrashed(rf)) {
        // Drive에서 메모장 밖으로 옮겨짐: 목록에서 빼고 앱 휴지통에 표시. Drive 파일은 건드리지 않는다
        await this.patchNote(n.id, (cur) => ({
          ...cur,
          outside: true,
          base: { ...base!, driveVersion: rf!.version, driveModifiedTime: rf!.modifiedTime, parentId: OUTSIDE, fileName: rf!.name }
        }));
        return;
      }
      let body = b.body;
      if (!rf.md5Checksum || rf.md5Checksum !== base.md5) {
        fetched ??= await this.downloadBody(ctx, rf.id);
        body = fetched.body;
        eol = fetched.eol;
      }
      r = { title: this.remoteNoteTitle(rf, body, base), body, folderId: parent ?? null, trashed: remoteTrashed(rf) };
    } else if (n.outside) {
      return; // 사용자가 복원할 때까지 그대로 둔다
    }
    const l: NoteValues = { title: n.title, body: n.body, folderId: n.folderId, trashed: n.trashed };
    const lc = { title: l.title !== b.title, body: l.body !== b.body, folderId: l.folderId !== b.folderId, trashed: l.trashed !== b.trashed };
    const rc = { title: r.title !== b.title, body: r.body !== b.body, folderId: r.folderId !== b.folderId, trashed: r.trashed !== b.trashed };

    const bodyConflict = lc.body && rc.body && l.body !== r.body;
    const titleConflict = lc.title && rc.title && l.title !== r.title;
    const folderConflict = lc.folderId && rc.folderId && l.folderId !== r.folderId;

    // P: Drive에 둘 값(= 새 기준본), A: 기기에 둘 값
    const P: NoteValues = {
      title: titleConflict ? r.title : lc.title ? l.title : r.title,
      body: bodyConflict ? r.body : lc.body ? l.body : r.body,
      folderId: folderConflict ? r.folderId : lc.folderId ? l.folderId : r.folderId,
      trashed: lc.trashed ? l.trashed : r.trashed
    };
    const A: NoteValues = { ...P, title: titleConflict && bodyConflict ? l.title : P.title, body: bodyConflict ? l.body : P.body };

    // 편집 중인 글은 내용을 갑자기 바꾸지 않는다: 합친 결과는 Drive에 올리되, 편집기에는 알림만 띄운다
    const holdForEditor = !bodyConflict && this.activeNoteId === n.id && !P.trashed && (A.title !== l.title || A.body !== l.body);
    if (holdForEditor) {
      A.title = l.title;
      A.body = l.body;
    }

    if (titleConflict && !bodyConflict)
      this.store.notify({
        kind: 'title-conflict',
        text: `다른 기기에서 제목을 '${r.title || '(제목 없음)'}'(으)로 바꿨어요.`,
        targetId: n.id,
        value: l.title,
        action: '이 기기 제목으로 바꾸기'
      });
    if (folderConflict)
      this.store.notify({ kind: 'move-conflict', text: '다른 기기에서 다른 폴더로 옮겼어요.', targetId: n.id, value: l.folderId, action: '원래 옮긴 폴더로' });
    // 한쪽 삭제 + 반대쪽 수정 → 수정본을 복구 사본으로 남기고 삭제 상태를 반영
    if (rc.trashed && r.trashed && (lc.title || lc.body)) await this.store.addRecovery(n, 'deleted-edit');
    if (lc.trashed && l.trashed && (rc.title || rc.body))
      await this.store.addRecovery({ ...n, title: r.title, body: r.body, folderId: r.folderId, modifiedAt: Date.parse(rf.modifiedTime) }, 'deleted-edit', '다른 기기');

    let result = rf;
    let baseFolder = P.folderId;
    const propsStale = readName(rf.appProperties) !== storableName(P.title);
    if (P.title !== r.title || P.body !== r.body || P.folderId !== r.folderId || P.trashed !== r.trashed || propsStale) {
      // 업로드 직전에 원격 버전을 다시 확인한다
      const fresh = await drive.get(rf.id);
      if (!fresh || fresh.version !== rf.version) {
        this.again = true;
        return;
      }
      const newParent = await this.driveParentOf(ctx, P.folderId);
      if (newParent === ctx.root) baseFolder = null;
      const oldParent = rf.parents?.[0];
      const textChanged = P.title !== r.title || P.body !== r.body;
      const wantName = noteFileBase(P.title, P.body);
      const nameOff = stripFileName(rf.name) !== stripFileName(wantName);
      result = await drive.update(
        rf.id,
        {
          // 파일명은 제목·본문을 올리는 같은 요청에서 맞춘다 (기획서 8장 6번)
          ...((textChanged && nameOff) || oldParent !== newParent ? { name: this.uniqueName(ctx, newParent, wantName, '.txt', rf.id) } : {}),
          trashed: P.trashed,
          appProperties: chunkName(P.title)
        },
        oldParent !== newParent ? { addParents: newParent, removeParents: oldParent } : {},
        P.body !== r.body ? fromLf(P.body, eol) : undefined
      );
      // 완료 후 원격 내용을 검증한다: 거의 동시에 다른 기기가 덮어썼으면 이 기기 글을 복구 사본으로 남긴다
      const after = await drive.get(rf.id);
      if (after && after.version !== result.version && after.md5Checksum !== result.md5Checksum) {
        await this.store.addRecovery({ ...n, ...P }, 'overwritten');
        this.again = true;
      }
      ctx.remote.set(result.id, result);
    }
    const newBase = this.noteBase(result, { ...P, folderId: baseFolder });
    const pending = holdForEditor ? { ...this.remoteVersion(result, P), localTitle: l.title, localBody: l.body } : undefined;
    await this.commitNote(n, A, newBase, bodyConflict ? this.remoteVersion(result, r) : undefined, eol, pending);
  }

  private remoteVersion(rf: DriveFile, v: NoteValues): RemoteVersion {
    return { ...v, modifiedTime: rf.modifiedTime, driveVersion: rf.version, md5: rf.md5Checksum, fileName: rf.name };
  }

  private noteBase(rf: DriveFile, v: NoteValues): SyncBase {
    return {
      driveVersion: rf.version,
      driveModifiedTime: rf.modifiedTime,
      name: v.title,
      parentId: v.folderId,
      trashed: v.trashed,
      md5: rf.md5Checksum,
      body: v.body,
      fileName: rf.name
    };
  }

  private async patchNote(id: string, fn: (n: Note) => Note) {
    const tx = this.store.db.transaction('notes', 'readwrite');
    const cur = await tx.store.get(id);
    if (cur) await tx.store.put(fn(cur));
    await tx.done;
  }

  /**
   * 동기화 결과를 기기에 기록한다. 동기화 도중 사용자가 다시 바꾼 항목은 그대로 두고,
   * 그 경우 전송 확인 번호를 올리지 않아 다음 동기화에서 이어서 보낸다.
   */
  private async commitNote(
    observed: Note,
    A: NoteValues,
    base: SyncBase,
    conflict?: RemoteVersion,
    eol?: '\n' | '\r\n',
    pendingRemote?: RemoteVersion
  ) {
    const tx = this.store.db.transaction('notes', 'readwrite');
    const cur = await tx.store.get(observed.id);
    if (cur) {
      const next: Note = { ...cur, base, driveCreated: true, driveId: observed.driveId ?? cur.driveId, pendingRemote, outside: undefined };
      if (eol) next.eol = eol;
      if (conflict) next.conflict = conflict;
      if (cur.title === observed.title) next.title = A.title;
      if (cur.body === observed.body) next.body = A.body;
      if (cur.folderId === observed.folderId) next.folderId = A.folderId;
      if (cur.trashed === observed.trashed) {
        if (A.trashed && !cur.trashed) next.trashedAt = Date.now();
        if (!A.trashed) next.trashedAt = undefined;
        next.trashed = A.trashed;
      }
      if (next.title !== cur.title || next.body !== cur.body) next.modifiedAt = Date.parse(base.driveModifiedTime) || next.modifiedAt;
      const synced =
        !conflict && !pendingRemote && next.title === base.name && next.body === base.body && next.folderId === base.parentId && next.trashed === base.trashed;
      if (synced) next.ackRev = cur.rev;
      await tx.store.put(next);
    }
    await tx.done;
  }

  // ------------------------- 파일명 정리 · 영구 삭제 -------------------------

  /**
   * 두 기기가 동시에 같은 이름을 만들어 겹치면, createdTime이 늦은 파일에 번호를 붙인다.
   * 어느 기기가 해도 결과가 같다 (기획서 8장 5번).
   */
  private async fixDuplicateNames(ctx: Ctx) {
    const groups = new Map<string, DriveFile[]>();
    for (const f of ctx.remote.values()) {
      if (f.trashed || !f.parents?.[0]) continue;
      const key = `${f.parents[0]}\u0000${f.name.toLowerCase()}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(f);
    }
    for (const files of groups.values()) {
      if (files.length < 2) continue;
      files.sort((a, b) => (a.createdTime ?? '').localeCompare(b.createdTime ?? '') || a.id.localeCompare(b.id));
      for (const f of files.slice(1)) {
        const isNote = kindOf(f) === 'memo';
        const ext = isNote ? '.txt' : '';
        const base = isNote ? f.name.replace(/\.txt$/i, '') : f.name;
        const fresh = await ctx.drive.get(f.id);
        if (!fresh || fresh.version !== f.version) continue;
        const renamed = await ctx.drive.update(f.id, { name: this.uniqueName(ctx, f.parents![0], base, ext, f.id) });
        ctx.remote.set(f.id, renamed);
        // 이 기기의 기준본도 함께 맞춰, 이름 변경을 다른 변경으로 오해하지 않게 한다
        const items = (await this.store.db.getAllFromIndex(isNote ? 'notes' : 'folders', 'owner', ctx.account)) as (Note | Folder)[];
        const item = items.find((x) => x.driveId === f.id);
        if (item?.base && item.base.driveVersion === f.version) {
          const nextBase = { ...item.base, driveVersion: renamed.version, driveModifiedTime: renamed.modifiedTime, fileName: renamed.name };
          if (isNote) await this.patchNote(item.id, (c) => ({ ...c, base: nextBase }));
          else await this.patchFolder(item.id, (c) => ({ ...c, base: nextBase }));
        }
      }
    }
  }

  private async runPurges(ctx: Ctx) {
    const keys = await this.store.db.getAllKeys('kv');
    for (const key of keys) {
      if (typeof key !== 'string' || !key.startsWith('purge:')) continue;
      const item = (await this.store.db.get('kv', key)) as { driveId: string; owner: string };
      if (item.owner !== ctx.account) continue;
      await ctx.drive.remove(item.driveId);
      ctx.remote.delete(item.driveId);
      await this.store.db.delete('kv', key);
    }
  }

  // ---------------------------- 충돌 해결 ----------------------------

  /**
   * '두 버전 확인' 또는 편집 중 들어온 원격 변경에 대한 사용자 선택을 반영한다.
   * - local: 기기본을 남기고 Drive본은 복구 사본으로 보관
   * - remote: Drive본을 쓰고 기기본은 복구 사본으로 보관
   * - both: 기기본을 별도 메모로 분리하고 원래 메모는 Drive본으로
   */
  async resolve(noteId: string, choice: 'local' | 'remote' | 'both'): Promise<void> {
    await this.store.flush();
    const n = await this.store.getNote(noteId);
    const remote = n?.conflict ?? n?.pendingRemote;
    if (!n || !remote) return;
    const remoteBase: SyncBase = {
      driveVersion: remote.driveVersion,
      driveModifiedTime: remote.modifiedTime,
      name: remote.title,
      parentId: remote.folderId,
      trashed: remote.trashed,
      md5: remote.md5,
      body: remote.body,
      fileName: remote.fileName ?? n.base?.fileName ?? ''
    };
    const isConflict = !!n.conflict;
    if (choice === 'local') {
      await this.store.addRecovery({ ...n, title: remote.title, body: remote.body, modifiedAt: Date.parse(remote.modifiedTime) }, 'conflict-remote', '다른 기기');
      await this.patchNote(n.id, (cur) => ({ ...cur, base: remoteBase, conflict: undefined, pendingRemote: undefined, rev: cur.rev + 1 }));
    } else {
      if (choice === 'both') {
        const copy = await this.store.createNote(n.folderId);
        await this.store.saveContent(copy.id, { title: n.title, body: n.body });
      } else {
        await this.store.addRecovery(n, isConflict ? 'conflict-local' : 'replaced');
      }
      await this.patchNote(n.id, (cur) => ({
        ...cur,
        title: remote.title,
        body: remote.body,
        base: remoteBase,
        conflict: undefined,
        pendingRemote: undefined,
        modifiedAt: Date.parse(remote.modifiedTime) || cur.modifiedAt,
        rev: cur.rev + 1,
        ackRev: cur.folderId === remoteBase.parentId && cur.trashed === remoteBase.trashed ? cur.rev + 1 : cur.ackRev
      }));
    }
    this.store.emit();
    this.schedule(0);
  }
}
