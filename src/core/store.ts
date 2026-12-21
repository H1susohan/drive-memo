import { getMeta, uid, type DB } from './db';
import { LOCAL_OWNER, type Folder, type Note, type Notice, type RecoveryCopy, type RecoveryReason } from './types';
import { displayTitle } from './title';

type Listener = () => void;

/**
 * 기기 저장소. 모든 변경은 한 번의 IndexedDB 트랜잭션으로 내용·변경 번호·수정 시각을 함께 기록한다.
 * 같은 메모의 저장은 순서대로 처리해 늦게 끝난 과거 저장이 최신 입력을 덮지 않게 한다.
 */
export class Store {
  private listeners = new Set<Listener>();
  private queues = new Map<string, Promise<unknown>>();
  owner: string = LOCAL_OWNER;
  now: () => number = () => Date.now();

  constructor(readonly db: DB) {}

  static async open(db: DB): Promise<Store> {
    const s = new Store(db);
    const meta = await getMeta(db);
    s.owner = meta.currentAccount ?? LOCAL_OWNER;
    return s;
  }

  private noticeListeners = new Set<(n: Notice) => void>();

  /** 자동 처리 후 잠깐 보여 줄 알림 */
  notify(n: Omit<Notice, 'id'>): void {
    const notice = { ...n, id: uid() };
    for (const l of this.noticeListeners) l(notice);
  }

  onNotice(fn: (n: Notice) => void): () => void {
    this.noticeListeners.add(fn);
    return () => this.noticeListeners.delete(fn);
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(): void {
    for (const l of this.listeners) l();
  }

  /** 지금 화면에 보여 줄 소유자: 현재 계정 + 아직 어느 계정에도 올리지 않은 기기 전용 글 */
  visibleOwners(): string[] {
    return this.owner === LOCAL_OWNER ? [LOCAL_OWNER] : [this.owner, LOCAL_OWNER];
  }

  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.queues.set(key, next);
    next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    }).catch(() => undefined);
    return next;
  }

  /** 대기 중인 모든 기기 저장이 끝날 때까지 기다린다 */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.queues.values()]);
  }

  // ---------- 조회 ----------

  async allNotes(): Promise<Note[]> {
    const out: Note[] = [];
    for (const o of this.visibleOwners()) out.push(...(await this.db.getAllFromIndex('notes', 'owner', o)));
    return out;
  }

  async allFolders(): Promise<Folder[]> {
    const out: Folder[] = [];
    for (const o of this.visibleOwners()) out.push(...(await this.db.getAllFromIndex('folders', 'owner', o)));
    return out;
  }

  getNote(id: string): Promise<Note | undefined> {
    return this.db.get('notes', id);
  }

  getFolder(id: string): Promise<Folder | undefined> {
    return this.db.get('folders', id);
  }

  /** 폴더 자신 또는 상위 폴더가 휴지통에 있는지 */
  isFolderHidden(folders: Map<string, Folder>, id: string | null): boolean {
    for (let cur = id, guard = 0; cur && guard < 100; guard++) {
      const f = folders.get(cur);
      if (!f) return false;
      if (f.trashed) return true;
      cur = f.parentId;
    }
    return false;
  }

  async folderPath(id: string | null): Promise<string> {
    const parts: string[] = [];
    for (let cur = id, guard = 0; cur && guard < 100; guard++) {
      const f = await this.getFolder(cur);
      if (!f) break;
      parts.unshift(f.name);
      cur = f.parentId;
    }
    return parts.length ? parts.join(' > ') : '기본 폴더';
  }

  // ---------- 메모 ----------

  async createNote(folderId: string | null): Promise<Note> {
    const t = this.now();
    const folder = folderId ? await this.getFolder(folderId) : undefined;
    const note: Note = {
      id: uid(),
      owner: folder?.owner ?? this.owner,
      folderId,
      title: '',
      body: '',
      createdAt: t,
      modifiedAt: t,
      trashed: false,
      rev: 0,
      ackRev: 0
    };
    await this.db.put('notes', note);
    this.emit();
    return note;
  }

  private pendingPatch = new Map<string, { patch: { title?: string; body?: string }; promise: Promise<Note | undefined> }>();

  /**
   * 입력이 바뀔 때마다 호출. 2초 대기 없이 바로 기기에 기록한다.
   * 앞선 저장이 진행 중이면 대기 중인 저장 한 건에 최신 값을 모아 기록한다(늦은 과거 저장이 최신을 덮지 않음).
   */
  saveContent(id: string, patch: { title?: string; body?: string }): Promise<Note | undefined> {
    const waiting = this.pendingPatch.get(id);
    if (waiting) {
      Object.assign(waiting.patch, patch);
      return waiting.promise;
    }
    const entry = { patch: { ...patch }, promise: undefined as unknown as Promise<Note | undefined> };
    this.pendingPatch.set(id, entry);
    entry.promise = this.serial(id, async () => {
      if (this.pendingPatch.get(id) === entry) this.pendingPatch.delete(id);
      const p = entry.patch;
      const tx = this.db.transaction('notes', 'readwrite');
      const note = await tx.store.get(id);
      if (!note) {
        await tx.done;
        return undefined;
      }
      const title = p.title ?? note.title;
      const body = p.body ?? note.body;
      if (title === note.title && body === note.body) {
        await tx.done;
        return note;
      }
      const updated: Note = { ...note, title, body, rev: note.rev + 1, modifiedAt: this.now() };
      await tx.store.put(updated);
      await tx.done;
      this.emit();
      return updated;
    });
    return entry.promise;
  }

  private mutateNote(id: string, fn: (n: Note) => Note | null): Promise<Note | undefined> {
    return this.serial(id, async () => {
      const tx = this.db.transaction('notes', 'readwrite');
      const note = await tx.store.get(id);
      if (!note) {
        await tx.done;
        return undefined;
      }
      const updated = fn(note);
      if (updated) await tx.store.put(updated);
      else await tx.store.delete(id);
      await tx.done;
      this.emit();
      return updated ?? undefined;
    });
  }

  moveNote(id: string, folderId: string | null) {
    return this.mutateNote(id, (n) =>
      n.folderId === folderId ? n : { ...n, folderId, rev: n.rev + 1, modifiedAt: this.now() }
    );
  }

  trashNote(id: string) {
    return this.mutateNote(id, (n) => ({ ...n, trashed: true, trashedAt: this.now(), rev: n.rev + 1 }));
  }

  /**
   * 휴지통 복원 (기획서 4장 '휴지통 복원과 원래 폴더')
   * - 원래 폴더가 있으면 그곳으로
   * - 원래 폴더도 휴지통이면 그 폴더(와 상위)를 함께 복원하고, 그 안의 다른 항목은 휴지통에 둔다
   * - 원래 폴더를 찾을 수 없으면 기본 폴더로 복원하고 알린다
   */
  async restoreNote(id: string) {
    const n = await this.getNote(id);
    if (!n) return undefined;
    let folderId = n.folderId;
    if (folderId) {
      const f = await this.getFolder(folderId);
      if (!f) {
        folderId = null;
        this.notify({ kind: 'restored-to-default', text: '원래 폴더가 없어 기본 폴더로 복원했어요.' });
      } else {
        await this.restoreChainOnly(folderId, { noteId: id });
      }
    }
    return this.mutateNote(id, (cur) => ({
      ...cur,
      trashed: false,
      outside: undefined,
      trashedAt: undefined,
      folderId,
      rev: cur.rev + 1
    }));
  }

  /**
   * folderId와 그 상위 중 휴지통에 있는 폴더만 꺼낸다. 꺼낸 폴더 안의 다른 항목(keep 제외)은
   * 개별적으로 휴지통에 넣어, 함께 딸려 나오지 않게 한다.
   */
  async restoreChainOnly(folderId: string, keep: { noteId?: string; folderId?: string }) {
    const chain: Folder[] = [];
    for (let cur: string | null = folderId, guard = 0; cur && guard < 100; guard++) {
      const f = await this.getFolder(cur);
      if (!f) break;
      chain.push(f);
      cur = f.parentId;
    }
    const restoring = chain.filter((f) => f.trashed);
    if (!restoring.length) return;
    const chainIds = new Set(chain.map((f) => f.id));
    const t = this.now();
    const allFolders = await this.db.getAllFromIndex('folders', 'owner', chain[0].owner);
    const allNotes = await this.db.getAllFromIndex('notes', 'owner', chain[0].owner);
    const tx = this.db.transaction(['folders', 'notes'], 'readwrite');
    for (const f of restoring) {
      // 꺼내는 폴더 안의 다른 항목은 휴지통에 남긴다
      for (const sub of allFolders) {
        if (sub.parentId === f.id && !chainIds.has(sub.id) && sub.id !== keep.folderId && !sub.trashed)
          await tx.objectStore('folders').put({ ...sub, trashed: true, trashedAt: t, rev: sub.rev + 1 });
      }
      for (const n of allNotes) {
        if (n.folderId === f.id && n.id !== keep.noteId && !n.trashed)
          await tx.objectStore('notes').put({ ...n, trashed: true, trashedAt: t, rev: n.rev + 1 });
      }
      await tx.objectStore('folders').put({ ...f, trashed: false, trashedAt: undefined, rev: f.rev + 1 });
    }
    await tx.done;
    this.emit();
  }

  /** 휴지통의 메모를 영구 삭제. Drive에 있던 파일은 동기화 때 지운다. */
  async purgeNote(id: string) {
    const n = await this.getNote(id);
    if (!n) return;
    if (n.driveId && n.owner !== LOCAL_OWNER) {
      await this.db.put('kv', { driveId: n.driveId, owner: n.owner }, `purge:${n.driveId}`);
    }
    await this.mutateNote(id, () => null);
  }

  /** 제목과 본문이 모두 빈, 한 번도 Drive에 올리지 않은 새 메모는 남기지 않는다 */
  async discardIfEmpty(id: string): Promise<boolean> {
    let removed = false;
    await this.mutateNote(id, (n) => {
      if (!n.title.trim() && !n.body.trim() && !n.driveId && !n.conflict) {
        removed = true;
        return null;
      }
      return n;
    });
    return removed;
  }

  // ---------- 폴더 ----------

  async createFolder(parentId: string | null, name: string): Promise<Folder> {
    const t = this.now();
    const parent = parentId ? await this.getFolder(parentId) : undefined;
    const f: Folder = {
      id: uid(),
      owner: parent?.owner ?? this.owner,
      parentId,
      name: name.trim().slice(0, 100) || '새 폴더',
      createdAt: t,
      modifiedAt: t,
      trashed: false,
      rev: 1,
      ackRev: 0
    };
    await this.db.put('folders', f);
    this.emit();
    return f;
  }

  private async mutateFolder(id: string, fn: (f: Folder) => Folder) {
    const tx = this.db.transaction('folders', 'readwrite');
    const f = await tx.store.get(id);
    if (f) await tx.store.put(fn(f));
    await tx.done;
    this.emit();
  }

  renameFolder(id: string, name: string) {
    return this.mutateFolder(id, (f) => ({ ...f, name: name.trim().slice(0, 100) || f.name, rev: f.rev + 1, modifiedAt: this.now() }));
  }

  async moveFolder(id: string, parentId: string | null) {
    // 자기 자신이나 하위 폴더 안으로는 옮기지 않는다
    for (let cur = parentId, guard = 0; cur && guard < 100; guard++) {
      if (cur === id) throw new Error('폴더를 자기 하위 폴더로 옮길 수 없어요.');
      cur = (await this.getFolder(cur))?.parentId ?? null;
    }
    return this.mutateFolder(id, (f) => ({ ...f, parentId, rev: f.rev + 1, modifiedAt: this.now() }));
  }

  /** 폴더 삭제 전 표시할, 하위 폴더까지 포함한 메모 수 */
  async countNotesIn(folderId: string): Promise<number> {
    const folders = await this.allFolders();
    const ids = new Set([folderId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of folders) {
        if (f.parentId && ids.has(f.parentId) && !ids.has(f.id) && !f.trashed) {
          ids.add(f.id);
          grew = true;
        }
      }
    }
    const notes = await this.allNotes();
    return notes.filter((n) => !n.trashed && n.folderId && ids.has(n.folderId)).length;
  }

  trashFolder(id: string) {
    return this.mutateFolder(id, (f) => ({ ...f, trashed: true, trashedAt: this.now(), rev: f.rev + 1 }));
  }

  async restoreFolder(id: string) {
    const f = await this.getFolder(id);
    if (f?.parentId) {
      const parent = await this.getFolder(f.parentId);
      if (!parent) await this.mutateFolder(id, (x) => ({ ...x, parentId: null, rev: x.rev + 1 }));
      else await this.restoreChainOnly(f.parentId, { folderId: id });
    }
    return this.mutateFolder(id, (x) => ({ ...x, trashed: false, trashedAt: undefined, rev: x.rev + 1 }));
  }

  // ---------- 복구 사본 ----------

  async addRecovery(
    note: Pick<Note, 'id' | 'owner' | 'title' | 'body' | 'folderId' | 'modifiedAt'>,
    reason: RecoveryReason,
    device?: string
  ): Promise<RecoveryCopy> {
    const meta = await getMeta(this.db);
    const copy: RecoveryCopy = {
      id: uid(),
      owner: note.owner,
      noteId: note.id,
      title: displayTitle(note.title, note.body),
      body: note.body,
      folderPath: await this.folderPath(note.folderId),
      device: device ?? meta.deviceName,
      modifiedAt: note.modifiedAt,
      createdAt: this.now(),
      reason
    };
    await this.db.put('recovery', copy);
    this.emit();
    return copy;
  }

  async listRecovery(): Promise<RecoveryCopy[]> {
    const out: RecoveryCopy[] = [];
    for (const o of this.visibleOwners()) out.push(...(await this.db.getAllFromIndex('recovery', 'owner', o)));
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  async deleteRecovery(id: string) {
    await this.db.delete('recovery', id);
    this.emit();
  }

  /** 복구 사본을 별도 메모로 복원 */
  async restoreRecoveryAsNote(id: string): Promise<Note | undefined> {
    const copy = await this.db.get('recovery', id);
    if (!copy) return undefined;
    const original = await this.getNote(copy.noteId);
    const folderId = original && !original.trashed ? original.folderId : null;
    const note = await this.createNote(folderId);
    const t = copy.title === '제목 없음' ? '' : copy.title;
    // 제목이 첫 줄에서 온 것이라면 제목 칸은 비워 둔다
    const firstLine = copy.body.split('\n').find((l) => l.trim())?.trim();
    await this.saveContent(note.id, { title: firstLine === t ? '' : t, body: copy.body });
    return this.getNote(note.id);
  }

  /** 다른 계정 소유 글은 건드리지 않고, 기기 전용 글을 지정 계정으로 옮긴다 */
  async adoptLocalData(account: string): Promise<number> {
    const tx = this.db.transaction(['notes', 'folders', 'recovery'], 'readwrite');
    let count = 0;
    for (const store of ['notes', 'folders', 'recovery'] as const) {
      const items = await tx.objectStore(store).index('owner').getAll(LOCAL_OWNER);
      for (const it of items) {
        await tx.objectStore(store).put({ ...it, owner: account } as never);
        if (store === 'notes') count++;
      }
    }
    await tx.done;
    this.emit();
    return count;
  }
}
