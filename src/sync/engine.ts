import { getMeta, putMeta, uid } from '../core/db';
import type { Store } from '../core/store';
import { LOCAL_OWNER, type Folder, type Note, type RemoteVersion, type SyncBase, type SyncProblem } from '../core/types';
import { dedupeName, noteFileName, safeFileBase } from '../core/title';
import { DriveError, FOLDER_MIME, TEXT_MIME, type DriveApi, type DriveFile } from './drive';
import { APP_KEY, chunkName, readName, withoutNulls } from './props';

export interface SyncState {
  running: boolean;
  problem: SyncProblem;
  message?: string;
  lastSyncAt?: number;
}

const normalize = (s: string) => s.replace(/\r\n?/g, '\n');
const stripTxt = (name: string) => name.replace(/\.txt$/i, '');
const remoteTrashed = (f: DriveFile) => f.explicitlyTrashed ?? f.trashed;

interface NoteValues {
  title: string;
  body: string;
  folderId: string | null;
  trashed: boolean;
}

/**
 * 기기 저장소와 Drive를 맞추는 엔진.
 * 마지막으로 일치를 확인한 기준(base)과 양쪽을 비교하는 3방향 방식으로,
 * 한쪽만 바뀐 항목은 자동 반영하고 같은 항목이 양쪽에서 다르게 바뀌면 사용자가 고르게 한다.
 * 수정 시각이 늦다는 이유만으로 덮어쓰지 않는다.
 */
export class SyncEngine {
  state: SyncState = { running: false, problem: null };
  activeNoteId: string | null = null;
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

  private set(patch: Partial<SyncState>) {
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
        do {
          this.again = false;
          await this.runOnce();
        } while (this.again);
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
      this.set({ problem: 'auth' });
      return;
    }
    this.set({ running: true });
    try {
      const run = () => this.syncAccount(account, drive);
      const locks = (globalThis.navigator as Navigator | undefined)?.locks;
      if (locks) await locks.request(`drive-memo-sync-${account}`, run);
      else await run();
      this.retryDelay = 0;
      this.set({ running: false, problem: null, message: undefined, lastSyncAt: Date.now() });
    } catch (e) {
      const kind = e instanceof DriveError ? e.kind : 'other';
      const problem: SyncProblem = kind === 'auth' ? 'auth' : kind === 'quota' ? 'quota' : kind === 'network' || kind === 'rate' ? 'network' : 'error';
      this.set({ running: false, problem, message: e instanceof Error ? e.message : String(e) });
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
    const [remoteFolders, remoteNotes] = await Promise.all([
      drive.list(`appProperties has { key='${APP_KEY}' and value='folder' }`),
      drive.list(`appProperties has { key='${APP_KEY}' and value='note' }`)
    ]);
    await this.syncFolders(account, drive, root, remoteFolders);
    await this.syncNotes(account, drive, root, remoteFolders, remoteNotes);
    await this.runPurges(account, drive);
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
    const found = (await drive.list(`appProperties has { key='${APP_KEY}' and value='root' } and trashed=false`)).sort((a, b) =>
      a.modifiedTime.localeCompare(b.modifiedTime)
    );
    const root = found[0] ?? (await drive.create({ name: '메모장', mimeType: FOLDER_MIME, appProperties: { [APP_KEY]: 'root' } }));
    acc.rootDriveId = root.id;
    meta.accounts[account] = acc;
    await putMeta(this.store.db, meta);
    return root.id;
  }

  private async ownedFolders(account: string): Promise<Folder[]> {
    return this.store.db.getAllFromIndex('folders', 'owner', account);
  }

  private async ownedNotes(account: string): Promise<Note[]> {
    return this.store.db.getAllFromIndex('notes', 'owner', account);
  }

  // ---------------------------- 폴더 ----------------------------

  private async syncFolders(account: string, drive: DriveApi, root: string, remote: DriveFile[]) {
    const remoteById = new Map(remote.map((f) => [f.id, f]));
    let locals = await this.ownedFolders(account);
    const byDrive = new Map(locals.filter((f) => f.driveId).map((f) => [f.driveId!, f]));

    const remoteName = (f: DriveFile) => readName(f.appProperties, 'n') ?? f.name;
    const parentLocal = (f: DriveFile): string | null => {
      const p = f.parents?.[0];
      if (!p || p === root) return null;
      return byDrive.get(p)?.id ?? null;
    };

    // 1) 처음 보는 원격 폴더를 상위부터 기기에 만든다
    let pending = remote.filter((f) => !byDrive.has(f.id) && !remoteTrashed(f));
    for (let progress = true; pending.length && progress; ) {
      progress = false;
      for (const f of [...pending]) {
        const p = f.parents?.[0];
        const ready = !p || p === root || byDrive.has(p) || !remoteById.has(p) || pending.length === 1;
        if (!ready) continue;
        const parentId = parentLocal(f);
        const local: Folder = {
          id: uid(),
          owner: account,
          parentId,
          name: remoteName(f),
          createdAt: Date.parse(f.modifiedTime),
          modifiedAt: Date.parse(f.modifiedTime),
          trashed: false,
          rev: 0,
          ackRev: 0,
          driveId: f.id,
          driveCreated: true,
          base: { driveVersion: f.version, driveModifiedTime: f.modifiedTime, name: remoteName(f), parentId, trashed: false }
        };
        await this.store.db.put('folders', local);
        byDrive.set(f.id, local);
        pending = pending.filter((x) => x !== f);
        progress = true;
      }
    }

    // 2) 기기 폴더를 상위부터 반영한다
    locals = await this.ownedFolders(account);
    const localById = new Map(locals.map((f) => [f.id, f]));
    const depth = (f: Folder) => {
      let d = 0;
      for (let cur = f.parentId; cur && d < 100; d++) cur = localById.get(cur)?.parentId ?? null;
      return d;
    };
    locals.sort((a, b) => depth(a) - depth(b));

    const driveParentOf = async (parentId: string | null): Promise<string> => {
      if (!parentId) return root;
      const p = await this.store.getFolder(parentId);
      return p?.driveCreated && p.driveId ? p.driveId : root;
    };

    for (const observed of locals) {
      let f = observed;
      let rf: DriveFile | null | undefined;
      if (!f.driveCreated) {
        if (f.trashed) continue;
        if (!f.driveId) {
          const [id] = await drive.generateIds(1);
          f = { ...f, driveId: id };
          await this.patchFolder(f.id, { driveId: id });
        } else {
          rf = await drive.get(f.driveId); // 지난번 생성 응답이 끊겼는지 확인
        }
        if (!rf) {
          try {
            rf = await drive.create(
              {
                id: f.driveId,
                name: safeFileBase(f.name),
                mimeType: FOLDER_MIME,
                parents: [await driveParentOf(f.parentId)],
                appProperties: { [APP_KEY]: 'folder', ...withoutNulls(chunkName(f.name, 'n')) }
              },
              undefined
            );
          } catch (e) {
            if (!(e instanceof DriveError && e.kind === 'exists')) throw e;
            rf = await drive.get(f.driveId!);
            if (!rf) throw e;
          }
          await this.patchFolder(f.id, {
            driveCreated: true,
            base: { driveVersion: rf.version, driveModifiedTime: rf.modifiedTime, name: remoteName(rf), parentId: parentLocal(rf) ?? f.parentId, trashed: false },
            ackRev: f.rev
          });
          byDrive.set(rf.id, { ...f, driveCreated: true });
          continue;
        }
        // 이미 만들어져 있었으면 아래의 일반 비교로 처리
        await this.patchFolder(f.id, { driveCreated: true });
        f = { ...f, driveCreated: true, base: f.base ?? this.folderBase(rf, remoteName(rf), parentLocal(rf)) };
      } else {
        rf = remoteById.get(f.driveId!) ?? null;
      }

      if (!rf) {
        // Drive에서 완전히 삭제됨: 기기에서는 휴지통으로 옮기고 연결을 끊어 복원 시 다시 만든다
        await this.patchFolder(f.id, { trashed: true, trashedAt: Date.now(), driveId: undefined, driveCreated: false, base: undefined });
        continue;
      }

      const base: SyncBase = f.base ?? this.folderBase(rf, remoteName(rf), parentLocal(rf));
      const remoteChanged = rf.version !== base.driveVersion;
      const r = remoteChanged
        ? { name: remoteName(rf), parentId: parentLocal(rf), trashed: remoteTrashed(rf) }
        : { name: base.name, parentId: base.parentId, trashed: base.trashed };
      const l = { name: f.name, parentId: f.parentId, trashed: f.trashed };
      const localNewer = f.modifiedAt >= Date.parse(rf.modifiedTime);
      const pick = <K extends keyof typeof l>(k: K) => {
        const lc = l[k] !== (k === 'parentId' ? base.parentId : base[k as 'name' | 'trashed']);
        const rc = r[k] !== (k === 'parentId' ? base.parentId : base[k as 'name' | 'trashed']);
        if (lc && rc && l[k] !== r[k]) return localNewer ? l[k] : r[k];
        return lc ? l[k] : r[k];
      };
      const m = { name: pick('name'), parentId: pick('parentId'), trashed: pick('trashed') };

      let result = rf;
      if (m.name !== r.name || m.parentId !== r.parentId || m.trashed !== r.trashed) {
        const newParent = await driveParentOf(m.parentId);
        const oldParent = rf.parents?.[0];
        result = await drive.update(
          rf.id,
          { name: safeFileBase(m.name), trashed: m.trashed, appProperties: chunkName(m.name, 'n') },
          oldParent !== newParent ? { addParents: newParent, removeParents: oldParent } : {}
        );
      }
      const newBase: SyncBase = { driveVersion: result.version, driveModifiedTime: result.modifiedTime, name: m.name, parentId: m.parentId, trashed: m.trashed };
      await this.commitFolder(f, m, newBase);
    }
  }

  private folderBase(rf: DriveFile, name: string, parentId: string | null): SyncBase {
    return { driveVersion: rf.version, driveModifiedTime: rf.modifiedTime, name, parentId, trashed: remoteTrashed(rf) };
  }

  private async patchFolder(id: string, patch: Partial<Folder>) {
    const tx = this.store.db.transaction('folders', 'readwrite');
    const cur = await tx.store.get(id);
    if (cur) await tx.store.put({ ...cur, ...patch });
    await tx.done;
  }

  /** 사용자가 동기화 중에 다시 바꾼 항목은 덮어쓰지 않는다 */
  private async commitFolder(observed: Folder, m: { name: string; parentId: string | null; trashed: boolean }, base: SyncBase) {
    const tx = this.store.db.transaction('folders', 'readwrite');
    const cur = await tx.store.get(observed.id);
    if (cur) {
      const next: Folder = { ...cur, base };
      if (cur.name === observed.name) next.name = m.name;
      if (cur.parentId === observed.parentId) next.parentId = m.parentId;
      if (cur.trashed === observed.trashed) {
        next.trashed = m.trashed;
        if (!m.trashed) next.trashedAt = undefined;
        else if (!cur.trashed) next.trashedAt = Date.now();
      }
      if (next.name === base.name && next.parentId === base.parentId && next.trashed === base.trashed) next.ackRev = cur.rev;
      await tx.store.put(next);
    }
    await tx.done;
  }

  // ---------------------------- 메모 ----------------------------

  private async syncNotes(account: string, drive: DriveApi, root: string, remoteFolders: DriveFile[], remote: DriveFile[]) {
    const folders = await this.ownedFolders(account);
    const folderByDrive = new Map(folders.filter((f) => f.driveId && f.driveCreated).map((f) => [f.driveId!, f]));
    const remoteById = new Map(remote.map((f) => [f.id, f]));
    void remoteFolders;

    const parentLocal = (f: DriveFile): string | null => {
      const p = f.parents?.[0];
      if (!p || p === root) return null;
      return folderByDrive.get(p)?.id ?? null;
    };
    const driveParentOf = async (folderId: string | null): Promise<string> => {
      if (!folderId) return root;
      const p = await this.store.getFolder(folderId);
      return p?.driveCreated && p.driveId && p.owner === account ? p.driveId : root;
    };
    const remoteTitle = (f: DriveFile) => readName(f.appProperties, 't') ?? stripTxt(f.name);
    /** Drive 파일명은 참고용: 같은 폴더에 같은 이름이 있으면 (2)를 붙인다 */
    const fileNameFor = (v: NoteValues, parent: string, selfId?: string) => {
      const taken = new Set(
        remote.filter((x) => x.id !== selfId && x.parents?.[0] === parent && !x.trashed).map((x) => x.name.toLowerCase())
      );
      const base = noteFileName(v.title, v.body).replace(/\.txt$/, '');
      const name = dedupeName(base, '.txt', taken);
      return name;
    };

    const locals = await this.ownedNotes(account);
    const known = new Set(locals.filter((n) => n.driveId).map((n) => n.driveId!));

    // 1) 처음 보는 원격 메모: 목록을 먼저 만들고 본문을 내려받는다. 못 받은 글은 '다운로드 대기'로 남긴다
    for (const rf of remote) {
      if (known.has(rf.id) || remoteTrashed(rf)) continue;
      const folderId = parentLocal(rf);
      const title = remoteTitle(rf);
      const note: Note = {
        id: uid(),
        owner: account,
        folderId,
        title,
        body: '',
        createdAt: Date.parse(rf.modifiedTime),
        modifiedAt: Date.parse(rf.modifiedTime),
        trashed: false,
        rev: 0,
        ackRev: 0,
        driveId: rf.id,
        driveCreated: true,
        downloadPending: true
      };
      await this.store.db.put('notes', note);
      locals.push(note);
    }

    for (const observed of locals) {
      try {
        await this.syncNote(observed, drive, root, remoteById, parentLocal, driveParentOf, remoteTitle, fileNameFor);
      } catch (e) {
        if (e instanceof DriveError && (e.kind === 'auth' || e.kind === 'quota' || e.kind === 'network')) throw e;
        // 한 메모의 오류로 나머지 동기화를 멈추지 않는다
        console.warn('note sync failed', observed.id, e);
      }
    }
  }

  private async syncNote(
    observed: Note,
    drive: DriveApi,
    root: string,
    remoteById: Map<string, DriveFile>,
    parentLocal: (f: DriveFile) => string | null,
    driveParentOf: (folderId: string | null) => Promise<string>,
    remoteTitle: (f: DriveFile) => string,
    fileNameFor: (v: NoteValues, parent: string, selfId?: string) => string
  ): Promise<void> {
    let n = observed;
    if (n.conflict) return; // 사용자가 고를 때까지 기다린다

    if (n.downloadPending) {
      const rf = remoteById.get(n.driveId!);
      if (!rf) return;
      const body = normalize(await drive.download(rf.id));
      const base = this.noteBase(rf, remoteTitle(rf), body, parentLocal(rf));
      await this.patchNote(n.id, (cur) => ({ ...cur, body, title: base.name, folderId: base.parentId, downloadPending: false, base, ackRev: cur.rev }));
      return;
    }

    let rf: DriveFile | null | undefined;
    if (!n.driveCreated) {
      if (!n.title.trim() && !n.body.trim()) return; // 빈 새 메모는 Drive에 만들지 않는다
      if (n.trashed) return;
      if (!n.driveId) {
        const [id] = await drive.generateIds(1);
        n = { ...n, driveId: id };
        await this.patchNote(n.id, (cur) => ({ ...cur, driveId: id }));
      } else {
        rf = await drive.get(n.driveId); // 지난 생성 응답이 끊겼을 수 있다
      }
      if (!rf) {
        const parent = await driveParentOf(n.folderId);
        const v: NoteValues = { title: n.title, body: n.body, folderId: n.folderId, trashed: false };
        try {
          rf = await drive.create(
            {
              id: n.driveId,
              name: fileNameFor(v, parent),
              mimeType: TEXT_MIME,
              parents: [parent],
              appProperties: { [APP_KEY]: 'note', ...withoutNulls(chunkName(n.title, 't')) }
            },
            n.body
          );
        } catch (e) {
          if (!(e instanceof DriveError && e.kind === 'exists')) throw e;
          rf = await drive.get(n.driveId!);
          if (!rf) throw e;
          remoteById.set(rf.id, rf);
          await this.patchNote(n.id, (cur) => ({ ...cur, driveCreated: true }));
          n = { ...n, driveCreated: true, base: undefined };
          return this.syncNote(n, drive, root, remoteById, parentLocal, driveParentOf, remoteTitle, fileNameFor);
        }
        remoteById.set(rf.id, rf);
        const base = this.noteBase(rf, n.title, n.body, parent === root ? null : n.folderId);
        await this.commitNote(n, v, base);
        return;
      }
      // 이미 Drive에 있었다: 기준이 없으므로 원격 내용을 기준으로 삼아 일반 비교
      remoteById.set(rf.id, rf);
      await this.patchNote(n.id, (cur) => ({ ...cur, driveCreated: true }));
      n = { ...n, driveCreated: true };
    } else {
      rf = remoteById.get(n.driveId!) ?? null;
    }

    if (!rf) {
      // Drive에서 완전히 삭제됨. 기기 쪽 수정이 있으면 복구 사본을 남긴다.
      if (n.base && (n.title !== n.base.name || n.body !== n.base.body)) await this.store.addRecovery(n, 'deleted-edit');
      await this.patchNote(n.id, (cur) => ({
        ...cur,
        trashed: true,
        trashedAt: Date.now(),
        driveId: undefined,
        driveCreated: false,
        base: undefined,
        ackRev: cur.rev
      }));
      return;
    }

    // 기준이 없는 경우(응답 유실 후 재확인) 원격 내용을 기준으로 삼는다
    let base = n.base;
    if (!base) {
      const body = normalize(await drive.download(rf.id));
      base = this.noteBase(rf, remoteTitle(rf), body, parentLocal(rf));
    }

    const remoteChanged = rf.version !== base.driveVersion;
    let r: NoteValues = { title: base.name, body: base.body ?? '', folderId: base.parentId, trashed: base.trashed };
    if (remoteChanged) {
      const body = rf.md5Checksum && rf.md5Checksum === base.md5 ? (base.body ?? '') : normalize(await drive.download(rf.id));
      r = { title: remoteTitle(rf), body, folderId: parentLocal(rf), trashed: remoteTrashed(rf) };
    }
    const b: NoteValues = { title: base.name, body: base.body ?? '', folderId: base.parentId, trashed: base.trashed };
    const l: NoteValues = { title: n.title, body: n.body, folderId: n.folderId, trashed: n.trashed };
    const keys = ['title', 'body', 'folderId', 'trashed'] as const;
    const lc = Object.fromEntries(keys.map((k) => [k, l[k] !== b[k]])) as Record<(typeof keys)[number], boolean>;
    const rc = Object.fromEntries(keys.map((k) => [k, r[k] !== b[k]])) as Record<(typeof keys)[number], boolean>;

    const remoteVersion: RemoteVersion = {
      ...r,
      modifiedTime: rf.modifiedTime,
      driveVersion: rf.version,
      md5: rf.md5Checksum
    };

    // 같은 항목이 양쪽에서 다르게 바뀜 → 두 버전 확인
    const conflicting = (['title', 'body', 'folderId'] as const).filter((k) => lc[k] && rc[k] && l[k] !== r[k]);
    if (conflicting.length) {
      await this.patchNote(n.id, (cur) => ({ ...cur, conflict: remoteVersion, pendingRemote: undefined }));
      return;
    }

    // 한쪽 삭제 + 반대쪽 수정 → 수정본을 복구 사본으로 남기고 삭제 상태를 반영
    if (rc.trashed && r.trashed && (lc.title || lc.body)) await this.store.addRecovery(n, 'deleted-edit');
    if (lc.trashed && l.trashed && (rc.title || rc.body))
      await this.store.addRecovery({ ...n, title: r.title, body: r.body, folderId: r.folderId, modifiedAt: Date.parse(rf.modifiedTime) }, 'deleted-edit', '다른 기기');

    // 편집 중인 글은 내용을 갑자기 바꾸지 않는다: 알림만 띄우고 사용자가 불러오게 한다
    const takesRemoteText = (rc.title && !lc.title && r.title !== l.title) || (rc.body && !lc.body && r.body !== l.body);
    if (takesRemoteText && this.activeNoteId === n.id && !r.trashed) {
      if (n.pendingRemote?.driveVersion !== rf.version) await this.patchNote(n.id, (cur) => ({ ...cur, pendingRemote: remoteVersion }));
      return;
    }

    const m: NoteValues = {
      title: lc.title ? l.title : r.title,
      body: lc.body ? l.body : r.body,
      folderId: lc.folderId ? l.folderId : r.folderId,
      trashed: lc.trashed ? l.trashed : r.trashed
    };

    let result = rf;
    let baseParent = m.folderId;
    if (m.title !== r.title || m.body !== r.body || m.folderId !== r.folderId || m.trashed !== r.trashed) {
      // 업로드 직전에 원격 버전을 다시 확인한다
      const fresh = await drive.get(rf.id);
      if (!fresh || fresh.version !== rf.version) {
        this.again = true;
        return;
      }
      const newParent = await driveParentOf(m.folderId);
      if (newParent === root) baseParent = null;
      const oldParent = rf.parents?.[0];
      const textChanged = m.title !== r.title || m.body !== r.body;
      result = await drive.update(
        rf.id,
        {
          ...(textChanged || oldParent !== newParent ? { name: fileNameFor(m, newParent, rf.id) } : {}),
          trashed: m.trashed,
          appProperties: chunkName(m.title, 't')
        },
        oldParent !== newParent ? { addParents: newParent, removeParents: oldParent } : {},
        m.body !== r.body ? m.body : undefined
      );
      // 완료 후 원격 내용을 검증한다: 거의 동시에 다른 기기가 덮어썼으면 우리 글을 복구 사본으로 남긴다
      const after = await drive.get(rf.id);
      if (after && after.version !== result.version && after.md5Checksum !== result.md5Checksum) {
        await this.store.addRecovery({ ...n, ...m }, 'overwritten');
        this.again = true;
      }
      remoteById.set(rf.id, result);
    }
    const newBase = this.noteBase(result, m.title, m.body, baseParent);
    newBase.trashed = m.trashed;
    await this.commitNote(n, m, newBase);
  }

  private noteBase(rf: DriveFile, title: string, body: string, parentId: string | null): SyncBase {
    return {
      driveVersion: rf.version,
      driveModifiedTime: rf.modifiedTime,
      name: title,
      parentId,
      trashed: remoteTrashed(rf),
      md5: rf.md5Checksum,
      body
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
  private async commitNote(observed: Note, m: NoteValues, base: SyncBase) {
    const tx = this.store.db.transaction('notes', 'readwrite');
    const cur = await tx.store.get(observed.id);
    if (cur) {
      const next: Note = { ...cur, base, driveCreated: true, driveId: observed.driveId ?? cur.driveId, pendingRemote: undefined };
      if (cur.title === observed.title) next.title = m.title;
      if (cur.body === observed.body) next.body = m.body;
      if (cur.folderId === observed.folderId) next.folderId = m.folderId;
      if (cur.trashed === observed.trashed) {
        if (m.trashed && !cur.trashed) next.trashedAt = Date.now();
        if (!m.trashed) next.trashedAt = undefined;
        next.trashed = m.trashed;
      }
      const synced = next.title === base.name && next.body === base.body && next.folderId === base.parentId && next.trashed === base.trashed;
      if (synced) next.ackRev = cur.rev;
      await tx.store.put(next);
    }
    await tx.done;
  }

  private async runPurges(account: string, drive: DriveApi) {
    const keys = await this.store.db.getAllKeys('kv');
    for (const key of keys) {
      if (typeof key !== 'string' || !key.startsWith('purge:')) continue;
      const item = (await this.store.db.get('kv', key)) as { driveId: string; owner: string };
      if (item.owner !== account) continue;
      await drive.remove(item.driveId);
      await this.store.db.delete('kv', key);
    }
  }

  // ---------------------------- 충돌 해결 ----------------------------

  /**
   * 두 버전 확인에서 사용자가 고른 결과를 반영한다.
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
      body: remote.body
    };
    const isConflict = !!n.conflict;
    if (choice === 'local') {
      await this.store.addRecovery(
        { ...n, title: remote.title, body: remote.body, folderId: remote.folderId, modifiedAt: Date.parse(remote.modifiedTime) },
        'conflict-remote',
        '다른 기기'
      );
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
        folderId: remote.folderId,
        trashed: remote.trashed,
        base: remoteBase,
        conflict: undefined,
        pendingRemote: undefined,
        rev: cur.rev + 1,
        ackRev: cur.rev + 1
      }));
    }
    this.store.emit();
    this.schedule(0);
  }
}
