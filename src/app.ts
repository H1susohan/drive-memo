import { getMeta, getView, openMemoDB, putMeta, putView, putViewSync } from './core/db';
import { Store } from './core/store';
import { journalReplay } from './core/journal';
import { LOCAL_OWNER, type Note, type ViewState } from './core/types';
import { displayTitle, noteFileName } from './core/title';
import { readConfig, WebTokenProvider, type TokenProvider } from './auth/google';
import { pickDriveTextFiles } from './auth/picker';
import { decodeText, DriveError, RestDrive } from './sync/drive';
import { SyncEngine } from './sync/engine';

export interface AccountInfo {
  id: string;
  email: string;
}

/** 화면과 저장소·동기화·인증을 잇는 앱 컨트롤러 */
export class App {
  view: ViewState = { kind: 'list', folderId: 'all', scroll: 0 };
  account: AccountInfo | null = null;
  private listeners = new Set<() => void>();
  readonly config = readConfig();

  private constructor(
    readonly store: Store,
    readonly engine: SyncEngine,
    readonly auth: TokenProvider
  ) {}

  static async start(auth?: TokenProvider): Promise<App> {
    const db = await openMemoDB();
    const store = await Store.open(db);
    const cfg = readConfig();
    const provider = auth ?? new WebTokenProvider(cfg.clientId);
    const drive = new RestDrive(() => provider.token());
    const engine = new SyncEngine(store, (acc) => (acc === store.owner ? drive : null));
    const app = new App(store, engine, provider);

    // 1) 기기에서 마지막 화면을 먼저 복구한다 (로그인·동기화를 기다리지 않는다)
    await journalReplay(store);
    const meta = await getMeta(db);
    if (meta.currentAccount) {
      const acc = meta.accounts[meta.currentAccount];
      app.account = { id: acc.id, email: acc.email };
    }
    const saved = await getView(db);
    if (saved) {
      if (saved.kind === 'edit') {
        const n = await store.getNote(saved.noteId);
        app.view = n && store.visibleOwners().includes(n.owner) ? saved : { kind: 'list', folderId: saved.from.folderId, scroll: saved.from.scroll };
      } else app.view = { ...saved, query: undefined };
    }
    if (app.view.kind === 'edit') engine.activeNoteId = app.view.noteId;

    store.subscribe(() => app.emit());
    engine.subscribe(() => app.emit());

    // 2) 그다음 동기화
    const kick = () => {
      if (app.account) void engine.syncNow();
    };
    setTimeout(kick, 0);
    window.addEventListener('online', kick);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') kick();
    });
    // 토큰이 만료된 상태에서 사용자가 클릭하면 그 동작 안에서 조용히 재발급을 시도한다
    document.addEventListener(
      'pointerdown',
      () => {
        if (app.account && !provider.ready && provider.trySilentRefresh && engine.state.problem === 'auth') {
          void provider.trySilentRefresh().then((ok) => ok && kick());
        }
      },
      true
    );
    return app;
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const l of this.listeners) l();
  }

  // ---------- 화면 이동 ----------

  async navigate(view: ViewState) {
    const prev = this.view;
    if (prev.kind === 'edit' && (view.kind !== 'edit' || view.noteId !== prev.noteId)) {
      await this.store.flush();
      await this.store.discardIfEmpty(prev.noteId);
      void this.engine.syncNow();
    }
    this.view = view;
    this.engine.activeNoteId = view.kind === 'edit' ? view.noteId : null;
    await putView(this.store.db, view);
    this.emit();
  }

  /** 커서·스크롤처럼 자주 바뀌는 값은 화면을 다시 그리지 않고 기록만 한다 */
  async rememberPosition(patch: { cursor?: number; scroll?: number }) {
    if (this.view.kind === 'edit') this.view = { ...this.view, ...patch };
    else if (patch.scroll !== undefined) this.view = { ...this.view, scroll: patch.scroll };
    putViewSync(this.view);
    if (this.posTimer) clearTimeout(this.posTimer);
    this.posTimer = setTimeout(() => void putView(this.store.db, this.view), 500);
  }
  private posTimer: ReturnType<typeof setTimeout> | null = null;

  async newNote(folderId: string | null) {
    const n = await this.store.createNote(folderId);
    const from = this.view.kind === 'list' && (typeof this.view.folderId !== 'string' || !['trash', 'recovery'].includes(this.view.folderId))
      ? { folderId: this.view.folderId as string | null | 'all', scroll: this.view.scroll }
      : { folderId: folderId as string | null | 'all', scroll: 0 };
    await this.navigate({ kind: 'edit', noteId: n.id, cursor: 0, scroll: 0, from });
    return n;
  }

  // ---------- 계정 ----------

  get configured() {
    return !!this.config.clientId;
  }

  async connect(switchAccount = false) {
    await this.auth.connect({ switchAccount, hint: this.account?.email });
    const drive = new RestDrive(() => this.auth.token());
    const me = await drive.about();
    const meta = await getMeta(this.store.db);
    meta.accounts[me.permissionId] = { ...(meta.accounts[me.permissionId] ?? {}), id: me.permissionId, email: me.emailAddress };
    meta.currentAccount = me.permissionId;
    await putMeta(this.store.db, meta);
    if (this.auth instanceof WebTokenProvider) this.auth.setHint(me.emailAddress);
    this.account = { id: me.permissionId, email: me.emailAddress };
    this.store.owner = me.permissionId;
    this.emit();
    return me;
  }

  async localOnlyCount(): Promise<number> {
    const notes = await this.store.db.getAllFromIndex('notes', 'owner', LOCAL_OWNER);
    return notes.filter((n) => n.title.trim() || n.body.trim()).length;
  }

  async adoptLocal() {
    if (!this.account) return 0;
    const count = await this.store.adoptLocalData(this.account.id);
    void this.engine.syncNow();
    return count;
  }

  /** 계정 연결 해제: 이 계정의 글과 대기 작업은 기기에 남고, 다시 연결하면 이어서 처리한다 */
  async disconnect() {
    await this.auth.disconnect();
    const meta = await getMeta(this.store.db);
    meta.currentAccount = undefined;
    await putMeta(this.store.db, meta);
    this.account = null;
    this.store.owner = LOCAL_OWNER;
    if (this.view.kind === 'edit') await this.navigate({ kind: 'list', folderId: 'all', scroll: 0 });
    this.emit();
  }

  // ---------- 가져오기·내보내기 ----------

  async importFiles(files: FileList | File[], folderId: string | null): Promise<number> {
    let count = 0;
    for (const file of Array.from(files)) {
      const body = decodeText(await file.arrayBuffer()).replace(/\r\n?/g, '\n');
      await this.createImported(file.name, body, folderId);
      count++;
    }
    return count;
  }

  async importFromDrive(folderId: string | null): Promise<number> {
    if (!this.account) throw new DriveError('auth', 'Drive에 연결해 주세요');
    let token: string;
    try {
      token = await this.auth.token();
    } catch {
      token = await this.auth.connect({ hint: this.account.email });
    }
    const picked = await pickDriveTextFiles(token, this.config);
    const drive = new RestDrive(() => this.auth.token());
    let count = 0;
    for (const f of picked) {
      const body = (await drive.download(f.id)).replace(/\r\n?/g, '\n');
      await this.createImported(f.name, body, folderId);
      count++;
    }
    return count;
  }

  private async createImported(fileName: string, body: string, folderId: string | null) {
    const n = await this.store.createNote(folderId);
    const base = fileName.replace(/\.txt$/i, '').trim();
    const firstLine = body.split('\n').find((l) => l.trim())?.trim() ?? '';
    // 파일명이 첫 줄과 같으면 제목 칸은 비워 '첫 줄 = 제목' 규칙을 따른다
    await this.store.saveContent(n.id, { title: base === firstLine ? '' : base, body });
  }

  async exportNote(note: Pick<Note, 'title' | 'body'>) {
    await exportText(noteFileName(note.title, note.body), note.body);
  }
}

export async function exportText(fileName: string, body: string) {
  const blob = new Blob([body], { type: 'text/plain;charset=utf-8' });
  const file = new File([blob], fileName, { type: 'text/plain' });
  const nav = navigator as Navigator & { canShare?: (d: unknown) => boolean };
  if (/Android/i.test(navigator.userAgent) && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: fileName });
      return;
    } catch {
      /* 다운로드로 대체 */
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export { displayTitle };
