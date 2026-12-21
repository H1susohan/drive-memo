import { getMeta, getView, openMemoDB, putMeta, putView, putViewSync } from './core/db';
import { Store } from './core/store';
import { journalReplay } from './core/journal';
import { LOCAL_OWNER, type Note, type ViewState } from './core/types';
import { displayTitle, noteFileName, TITLE_MAX } from './core/title';
import { readConfig, StaticTokenProvider, testToken, WebTokenProvider, type TokenProvider } from './auth/google';
import { pickDriveTextFiles } from './auth/picker';
import { isNative, NativeTokenProvider } from './auth/native';
import { decodeTextStrict, DriveError, RestDrive } from './sync/drive';
import { SyncEngine } from './sync/engine';

export const IMPORT_MAX_BYTES = 1024 * 1024;

export interface ImportResult {
  imported: number;
  skipped: { name: string; reason: string }[];
  openNoteId?: string;
}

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
    const fixed = testToken();
    const provider: TokenProvider =
      auth ?? (fixed ? new StaticTokenProvider(fixed) : isNative() ? new NativeTokenProvider() : new WebTokenProvider(cfg.clientId));
    const drive = new RestDrive(
      () => provider.token(),
      () => provider.invalidate()
    );
    const engine = new SyncEngine(store, (acc) => (acc === store.owner ? drive : null));
    const app = new App(store, engine, provider);
    // 조용히 다시 받을 수 있으면 '동기화 대기'로 두고 다음 클릭을 기다린다. 실패한 뒤에만 '다시 연결'
    engine.onAuthError = () => (provider.trySilentRefresh && provider.hint && !app.silentFailed ? 'auth-refresh' : 'auth');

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
    // 토큰 갱신이 필요하면 다음 클릭(목록, 폴더, 버튼, 편집기) 안에서 조용히 다시 받는다. 타자 중에는 하지 않는다
    document.addEventListener('pointerdown', (e) => void app.maybeRefresh(e), true);
    return app;
  }

  silentFailed = false;
  private refreshing = false;

  async maybeRefresh(e?: Event) {
    const p = this.auth;
    if (!this.account || p.ready || !p.trySilentRefresh || !p.hint || this.refreshing || this.silentFailed) return;
    if (e?.target instanceof Element && e.target.closest('[data-auth-button]')) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    this.refreshing = true;
    // 재발급 창이 닫힌 뒤 편집기 포커스와 커서를 원래대로 돌려 놓는다
    const active = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null;
    const sel = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
    try {
      const ok = await p.trySilentRefresh();
      if (ok) {
        void this.engine.syncNow();
      } else {
        this.silentFailed = true;
        this.engine.setState({ problem: 'auth' });
      }
    } finally {
      this.refreshing = false;
      if (active && document.contains(active)) {
        active.focus({ preventScroll: true });
        if (sel && sel[0] !== null) active.setSelectionRange(sel[0], sel[1]);
      }
    }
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
    return isNative() || !!this.config.clientId || !!testToken();
  }

  /** 웹 Picker는 WebView에서 열 수 없다. 안드로이드는 시스템 파일 선택기(Drive 포함)로 가져온다 */
  get canUseWebPicker() {
    return !isNative();
  }

  async connect(switchAccount = false) {
    await this.auth.connect({ switchAccount, hint: this.account?.email });
    this.silentFailed = false;
    const drive = new RestDrive(() => this.auth.token());
    const me = await drive.about();
    const meta = await getMeta(this.store.db);
    meta.accounts[me.permissionId] = { ...(meta.accounts[me.permissionId] ?? {}), id: me.permissionId, email: me.emailAddress };
    meta.currentAccount = me.permissionId;
    await putMeta(this.store.db, meta);
    this.auth.setHint?.(me.emailAddress);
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

  // ---------- 가져오기·내보내기 (기획서 9장) ----------

  /** 기기의 txt 파일 가져오기 */
  async importFiles(files: FileList | File[], folderId: string | null): Promise<ImportResult> {
    const result: ImportResult = { imported: 0, skipped: [] };
    for (const file of Array.from(files)) {
      if (file.size > IMPORT_MAX_BYTES) {
        result.skipped.push({ name: file.name, reason: '1MB를 넘어요' });
        continue;
      }
      const text = decodeTextStrict(await file.arrayBuffer());
      if (text === null) {
        result.skipped.push({ name: file.name, reason: '글자 인코딩을 알 수 없어요' });
        continue;
      }
      await this.createImported(file.name, text, folderId);
      result.imported++;
    }
    return result;
  }

  /**
   * Picker로 고른 Drive txt를 복사해 새 메모로 만든다. 원본은 옮기거나 고치지 않는다.
   * 이미 가져온 원본이면 askDuplicate로 '열기' 또는 '사본으로 다시 가져오기'를 묻는다.
   */
  async importFromDrive(
    folderId: string | null,
    askDuplicate: (name: string, existing: Note) => Promise<'open' | 'copy' | 'skip'>
  ): Promise<ImportResult> {
    if (!this.account) throw new DriveError('auth', 'Drive에 연결해 주세요');
    let token: string;
    try {
      token = await this.auth.token();
    } catch {
      token = await this.auth.connect({ hint: this.account.email });
    }
    const picked = await pickDriveTextFiles(token, this.config);
    const drive = new RestDrive(() => this.auth.token());
    const result: ImportResult = { imported: 0, skipped: [] };
    const notes = await this.store.allNotes();
    for (const f of picked) {
      const existing = notes.find((n) => n.importSrc === f.id && !n.trashed);
      if (existing) {
        const choice = await askDuplicate(f.name, existing);
        if (choice === 'open') {
          result.openNoteId = existing.id;
          continue;
        }
        if (choice === 'skip') continue;
      }
      try {
        const meta = await drive.get(f.id);
        if (meta?.size && Number(meta.size) > IMPORT_MAX_BYTES) {
          result.skipped.push({ name: f.name, reason: '1MB를 넘어요' });
          continue;
        }
        const text = decodeTextStrict(await drive.downloadBytes(f.id));
        if (text === null) {
          result.skipped.push({ name: f.name, reason: '글자 인코딩을 알 수 없어요' });
          continue;
        }
        await this.createImported(f.name, text, folderId, f.id);
        result.imported++;
      } catch (e) {
        result.skipped.push({ name: f.name, reason: e instanceof Error ? e.message : '읽지 못했어요' });
      }
    }
    return result;
  }

  private async createImported(fileName: string, raw: string, folderId: string | null, src?: string) {
    const n = await this.store.createNote(folderId);
    const title = [...fileName.replace(/\.txt$/i, '').trim()].slice(0, TITLE_MAX).join('');
    const eol: '\n' | '\r\n' = /\r\n/.test(raw) ? '\r\n' : '\n';
    await this.store.db.put('notes', { ...n, importSrc: src, eol });
    await this.store.saveContent(n.id, { title, body: raw.replace(/\r\n?/g, '\n') });
  }

  async exportNote(note: Pick<Note, 'title' | 'body' | 'eol'>) {
    await exportText(noteFileName(note.title, note.body), note.eol === '\r\n' ? note.body.replace(/\n/g, '\r\n') : note.body);
  }
}

export async function exportText(fileName: string, body: string) {
  if (isNative()) {
    // 안드로이드: 앱 캐시에 파일을 만들고 공유 시트로 저장 위치(파일, Drive 등)를 고르게 한다
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
    const { Share } = await import('@capacitor/share');
    const res = await Filesystem.writeFile({ path: fileName, data: body, directory: Directory.Cache, encoding: Encoding.UTF8 });
    await Share.share({ title: fileName, files: [res.uri] });
    return;
  }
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
