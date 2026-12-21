import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { App } from '../app';
import { exportText } from '../app';
import type { Folder, Note, ViewState } from '../core/types';
import { displayTitle, preview, safeFileBase } from '../core/title';
import { Editor } from './Editor';
import { askText, chooseDialog, confirmDialog, toast } from './dialog';
import { folderTree, noteStatus, useData, useRerender, when, type Data } from './shared';

type ListTarget = string | null | 'all' | 'trash' | 'recovery';

function useNarrow() {
  const q = '(max-width: 760px)';
  const [narrow, setNarrow] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setNarrow(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
}

export function Main({ app }: { app: App }) {
  useRerender(app);
  const data = useData(app);
  const narrow = useNarrow();
  const [drawer, setDrawer] = useState(false);
  const view = app.view;

  const listTarget: ListTarget = view.kind === 'list' ? view.folderId : view.from.folderId;

  // 안드로이드 뒤로 가기·브라우저 뒤로 가기: 편집기에서 원래 목록으로
  useEffect(() => {
    if (view.kind === 'edit' && history.state?.editing !== view.noteId) history.pushState({ editing: view.noteId }, '');
    const onPop = () => {
      if (app.view.kind === 'edit') void app.navigate({ kind: 'list', folderId: app.view.from.folderId, scroll: app.view.from.scroll });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [view.kind === 'edit' ? view.noteId : null]);

  const openList = (folderId: ListTarget) => {
    setDrawer(false);
    void app.navigate({ kind: 'list', folderId, scroll: 0 });
  };
  const back = () => {
    if (history.state?.editing) history.back();
    else if (app.view.kind === 'edit') void app.navigate({ kind: 'list', folderId: app.view.from.folderId, scroll: app.view.from.scroll });
  };

  const showSidebar = !narrow || drawer;
  const showList = !narrow || view.kind === 'list';
  const showEditor = view.kind === 'edit' || !narrow;

  return (
    <div class={`layout ${narrow ? 'narrow' : 'wide'}`}>
      {showSidebar && (
        <Sidebar app={app} data={data} current={listTarget} onOpen={openList} onClose={narrow ? () => setDrawer(false) : undefined} />
      )}
      {showList && (
        <ListPane app={app} data={data} target={listTarget} narrow={narrow} onMenu={() => setDrawer(true)} />
      )}
      {showEditor &&
        (view.kind === 'edit' ? (
          <Editor key={view.noteId} app={app} data={data} noteId={view.noteId} cursor={view.cursor} scroll={view.scroll} onBack={back} showBack={narrow} />
        ) : (
          <section class="editor empty-state">
            <p>메모를 고르거나 새 메모를 시작하세요.</p>
          </section>
        ))}
    </div>
  );
}

// ---------------------------------------------------------------------------

function Sidebar({ app, data, current, onOpen, onClose }: { app: App; data: Data; current: ListTarget; onOpen: (t: ListTarget) => void; onClose?: () => void }) {
  const tree = folderTree(data.folders);
  const sync = app.engine.state;
  const counts = useMemo(() => {
    const c = new Map<string | null, number>();
    for (const n of data.notes) if (!n.trashed) c.set(n.folderId, (c.get(n.folderId) ?? 0) + 1);
    return c;
  }, [data.notes]);
  const conflicts = data.notes.filter((n) => n.conflict).length;

  const folderMenu = async (f: Folder) => {
    const action = await chooseDialog(f.name, [
      { label: '하위 폴더 만들기', value: 'sub' },
      { label: '이름 변경', value: 'rename' },
      { label: '이동', value: 'move' },
      { label: '삭제', value: 'delete' }
    ]);
    if (action === 'sub') {
      const name = await askText('새 하위 폴더 이름', '', '만들기');
      if (name) await app.store.createFolder(f.id, name);
    } else if (action === 'rename') {
      const name = await askText('폴더 이름 변경', f.name, '변경');
      if (name) await app.store.renameFolder(f.id, name);
    } else if (action === 'move') {
      const choices = [
        { label: '최상위', value: '' },
        ...folderTree(data.folders.filter((x) => x.owner === f.owner)).filter(({ folder }) => folder.id !== f.id).map(({ folder, depth }) => ({ label: `${'　'.repeat(depth)}${folder.name}`, value: folder.id }))
      ];
      const to = await chooseDialog('어디로 옮길까요?', choices);
      if (to === null) return;
      try {
        await app.store.moveFolder(f.id, to || null);
      } catch (e) {
        toast((e as Error).message);
        return;
      }
    } else if (action === 'delete') {
      const count = await app.store.countNotesIn(f.id);
      const ok = await confirmDialog('폴더 삭제', `'${f.name}' 폴더와 안에 있는 메모 ${count}개를 휴지통으로 옮길까요? 휴지통에서 함께 복원할 수 있어요.`, '삭제', true);
      if (!ok) return;
      await app.store.trashFolder(f.id);
      if (current === f.id) onOpen('all');
    } else return;
    app.engine.schedule(1000);
  };

  const newFolder = async () => {
    const parent = typeof current === 'string' && data.folderMap.has(current) ? current : null;
    const name = await askText(parent ? `'${data.folderMap.get(parent)!.name}' 안에 새 폴더` : '새 폴더 이름', '', '만들기');
    if (!name) return;
    await app.store.createFolder(parent, name);
    app.engine.schedule(1000);
  };

  return (
    <>
      {onClose && <div class="drawer-backdrop" onClick={onClose} />}
      <nav class={`sidebar ${onClose ? 'drawer' : ''}`}>
        <div class="brand">메모장</div>
        <button class={`nav-item ${current === 'all' ? 'active' : ''}`} onClick={() => onOpen('all')}>
          전체 메모 <span class="count">{data.notes.filter((n) => !n.trashed && !app.store.isFolderHidden(data.folderMap, n.folderId)).length}</span>
        </button>
        <button class={`nav-item ${current === null ? 'active' : ''}`} onClick={() => onOpen(null)}>
          기본 폴더 <span class="count">{counts.get(null) ?? 0}</span>
        </button>
        <div class="nav-section">
          <span>폴더</span>
          <button class="icon-btn small" onClick={newFolder} title="새 폴더">＋</button>
        </div>
        {tree.map(({ folder, depth }) => (
          <div class={`nav-item folder ${current === folder.id ? 'active' : ''}`} style={{ paddingLeft: `${12 + depth * 14}px` }}>
            <button class="folder-name" onClick={() => onOpen(folder.id)}>
              {folder.name} <span class="count">{counts.get(folder.id) ?? 0}</span>
            </button>
            <button class="icon-btn small" onClick={() => folderMenu(folder)} aria-label={`${folder.name} 메뉴`}>⋯</button>
          </div>
        ))}
        <div class="nav-section" />
        <button class={`nav-item ${current === 'trash' ? 'active' : ''}`} onClick={() => onOpen('trash')}>휴지통</button>
        {data.recovery.length > 0 && (
          <button class={`nav-item ${current === 'recovery' ? 'active' : ''}`} onClick={() => onOpen('recovery')}>
            복구 사본 <span class="count">{data.recovery.length}</span>
          </button>
        )}
        <AccountBox app={app} sync={sync} conflicts={conflicts} current={current} />
      </nav>
    </>
  );
}

function AccountBox({ app, sync, conflicts, current }: { app: App; sync: App['engine']['state']; conflicts: number; current: ListTarget }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const folderForImport = typeof current === 'string' && !['all', 'trash', 'recovery'].includes(current) ? current : null;

  const connect = async (switchAccount = false) => {
    try {
      const prev = app.account?.id;
      await app.connect(switchAccount);
      const local = await app.localOnlyCount();
      if (local > 0 && app.account && app.account.id !== prev) {
        const ok = await confirmDialog(
          '이 기기 전용 메모',
          `로그인 전에 쓴 메모 ${local}개가 있어요. ${app.account.email} 계정의 Drive에 올릴까요? 올리지 않으면 이 기기에만 남아요.`,
          '올리기'
        );
        if (ok) await app.adoptLocal();
      }
      await app.engine.syncNow();
    } catch (e) {
      toast(`연결하지 못했어요: ${(e as Error).message}`);
    }
  };

  const importLocal = async (files: FileList | null) => {
    if (!files?.length) return;
    const n = await app.importFiles(files, folderForImport);
    toast(`메모 ${n}개를 가져왔어요`);
    app.engine.schedule(1000);
  };

  const importDrive = async () => {
    try {
      const n = await app.importFromDrive(folderForImport);
      if (n) toast(`Drive에서 메모 ${n}개를 가져왔어요`);
      app.engine.schedule(1000);
    } catch (e) {
      toast(`가져오지 못했어요: ${(e as Error).message}`);
    }
  };

  const syncLabel = !app.account
    ? '이 기기에만 저장 중'
    : sync.running
      ? '동기화 중…'
      : sync.problem === 'auth'
        ? '다시 연결 필요'
        : sync.problem === 'quota'
          ? 'Drive 공간 부족'
          : sync.problem === 'network'
            ? '오프라인 · 연결되면 다시 시도'
            : sync.problem === 'error'
              ? '동기화 오류 · 다시 시도 예정'
              : sync.lastSyncAt
                ? `동기화 ${when(sync.lastSyncAt)}`
                : '동기화 대기';

  return (
    <div class="account">
      <div class="sync-line">{syncLabel}</div>
      {conflicts > 0 && <div class="sync-line warn">두 버전 확인이 필요한 메모 {conflicts}개</div>}
      {app.account ? (
        <>
          <div class="email">{app.account.email}</div>
          <div class="account-actions">
            {sync.problem === 'auth' ? (
              <button class="primary" onClick={() => connect()}>다시 연결</button>
            ) : (
              <button onClick={() => app.engine.syncNow()} disabled={sync.running}>지금 동기화</button>
            )}
            <button onClick={importDrive}>Drive에서 가져오기</button>
            <button onClick={() => fileRef.current?.click()}>파일 가져오기</button>
            <button onClick={() => connect(true)}>계정 변경</button>
            <button
              onClick={async () => {
                if (await confirmDialog('연결 해제', '이 계정의 메모는 기기에 남고, 다시 연결하면 이어서 동기화해요.', '해제')) await app.disconnect();
              }}
            >
              연결 해제
            </button>
          </div>
        </>
      ) : (
        <div class="account-actions">
          <button class="primary" onClick={() => connect()} disabled={!app.configured} title={app.configured ? '' : 'OAuth 클라이언트 ID 설정 필요'}>
            Google Drive 연결
          </button>
          <button onClick={() => fileRef.current?.click()}>파일 가져오기</button>
          {!app.configured && <small class="muted">Drive 연결은 OAuth 클라이언트 ID를 설정하면 켜져요.</small>}
        </div>
      )}
      <input ref={fileRef} type="file" accept=".txt,text/plain" multiple hidden onChange={(e) => importLocal((e.target as HTMLInputElement).files)} />
    </div>
  );
}

// ---------------------------------------------------------------------------

function ListPane({ app, data, target, narrow, onMenu }: { app: App; data: Data; target: ListTarget; narrow: boolean; onMenu: () => void }) {
  const [query, setQuery] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const view = app.view;

  // 목록 스크롤 위치 복구
  useEffect(() => {
    if (view.kind === 'list' && scrollRef.current) scrollRef.current.scrollTop = view.scroll;
  }, [target, data.notes.length > 0]);

  const title =
    target === 'all' ? '전체 메모' : target === null ? '기본 폴더' : target === 'trash' ? '휴지통' : target === 'recovery' ? '복구 사본' : (data.folderMap.get(target)?.name ?? '폴더');

  if (target === 'trash') return <TrashPane app={app} data={data} narrow={narrow} onMenu={onMenu} />;
  if (target === 'recovery') return <RecoveryPane app={app} data={data} narrow={narrow} onMenu={onMenu} />;

  const q = query.trim().toLowerCase();
  const visible = data.notes.filter((n) => !n.trashed && !app.store.isFolderHidden(data.folderMap, n.folderId));
  const notes = (q
    ? visible.filter((n) => n.title.toLowerCase().includes(q) || n.body.toLowerCase().includes(q))
    : target === 'all'
      ? visible
      : visible.filter((n) => n.folderId === target)
  ).sort((a, b) => b.modifiedAt - a.modifiedAt);
  const subfolders = !q && target !== 'all' ? folderTree(data.folders).filter(({ folder }) => folder.parentId === target) : [];
  const parent = typeof target === 'string' && target !== 'all' ? data.folderMap.get(target)?.parentId : undefined;
  const activeId = view.kind === 'edit' ? view.noteId : null;

  const open = (n: Note) => {
    const from = { folderId: target as string | null | 'all', scroll: scrollRef.current?.scrollTop ?? 0 };
    void app.navigate({ kind: 'edit', noteId: n.id, cursor: n.body.length, scroll: 0, from });
  };
  const newNote = () => app.newNote(target === 'all' ? null : (target as string | null));

  return (
    <section class="list-pane">
      <header class="list-head">
        {narrow && <button class="icon-btn" onClick={onMenu} aria-label="폴더">☰</button>}
        <h2>{title}</h2>
        <span class="spacer" />
        <button class="primary new-btn" onClick={newNote}>＋ 새 메모</button>
      </header>
      <input class="search" type="search" placeholder="제목과 본문 검색" value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
      <div class="list-scroll" ref={scrollRef} onScroll={() => void app.rememberPosition({ scroll: scrollRef.current!.scrollTop })}>
        {narrow && parent !== undefined && (
          <button class="folder-row" onClick={() => app.navigate({ kind: 'list', folderId: parent ?? null, scroll: 0 })}>↑ 상위 폴더</button>
        )}
        {subfolders.map(({ folder }) => (
          <button class="folder-row" onClick={() => app.navigate({ kind: 'list', folderId: folder.id, scroll: 0 })}>📁 {folder.name}</button>
        ))}
        {notes.length === 0 && <p class="muted pad">{q ? '검색 결과가 없어요.' : '메모가 없어요.'}</p>}
        {notes.map((n) => {
          const st = noteStatus(n, undefined, app.engine.state);
          return (
            <button class={`note-row ${activeId === n.id ? 'active' : ''}`} onClick={() => open(n)}>
              <div class="note-title">
                {displayTitle(n.title, n.body)}
                {st.kind !== 'done' && st.kind !== 'local' && <span class={`dot status-${st.kind}`} title={st.text} />}
              </div>
              <div class="note-preview">{n.downloadPending ? '다운로드 대기' : preview(n.title, n.body)}</div>
              <div class="note-meta">
                {when(n.modifiedAt)}
                {(q || target === 'all') && n.folderId && data.folderMap.get(n.folderId) ? ` · ${data.folderMap.get(n.folderId)!.name}` : ''}
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function TrashPane({ app, data, narrow, onMenu }: { app: App; data: Data; narrow: boolean; onMenu: () => void }) {
  const folders = data.folders.filter((f) => f.trashed);
  const notes = data.notes.filter((n) => n.trashed).sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
  const inFolder = (f: Folder) => {
    const ids = new Set([f.id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const x of data.folders) if (x.parentId && ids.has(x.parentId) && !ids.has(x.id)) (ids.add(x.id), (grew = true));
    }
    return data.notes.filter((n) => !n.trashed && n.folderId && ids.has(n.folderId)).length;
  };
  return (
    <section class="list-pane">
      <header class="list-head">
        {narrow && <button class="icon-btn" onClick={onMenu}>☰</button>}
        <h2>휴지통</h2>
      </header>
      <div class="list-scroll">
        {!folders.length && !notes.length && <p class="muted pad">휴지통이 비었어요.</p>}
        {folders.map((f) => (
          <div class="trash-row">
            <div>
              <div class="note-title">📁 {f.name}</div>
              <div class="note-meta">메모 {inFolder(f)}개 포함 · {f.trashedAt ? when(f.trashedAt) : ''}</div>
            </div>
            <button
              onClick={async () => {
                await app.store.restoreFolder(f.id);
                app.engine.schedule(500);
                toast('폴더와 안의 메모를 복원했어요');
              }}
            >
              복원
            </button>
          </div>
        ))}
        {notes.map((n) => (
          <div class="trash-row">
            <div>
              <div class="note-title">{displayTitle(n.title, n.body)}</div>
              <div class="note-preview">{preview(n.title, n.body)}</div>
            </div>
            <div class="row-actions">
              <button
                onClick={async () => {
                  await app.store.restoreNote(n.id);
                  // 원래 폴더가 휴지통에 있으면 기본 폴더로 복원
                  if (n.folderId && app.store.isFolderHidden(data.folderMap, n.folderId)) await app.store.moveNote(n.id, null);
                  app.engine.schedule(500);
                  toast('복원했어요');
                }}
              >
                복원
              </button>
              <button
                class="danger"
                onClick={async () => {
                  if (await confirmDialog('영구 삭제', '이 메모를 완전히 지울까요? Drive에서도 지워져요.', '영구 삭제', true)) {
                    await app.store.purgeNote(n.id);
                    app.engine.schedule(500);
                  }
                }}
              >
                영구 삭제
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

const REASON: Record<string, string> = {
  'conflict-local': '충돌 해결 때 남긴 이 기기 버전',
  'conflict-remote': '충돌 해결 때 남긴 Drive 버전',
  'deleted-edit': '다른 쪽에서 삭제된 글의 수정본',
  replaced: '새 버전으로 바꾸기 전 글',
  overwritten: '동시에 저장돼 덮어써진 글'
};

function RecoveryPane({ app, data, narrow, onMenu }: { app: App; data: Data; narrow: boolean; onMenu: () => void }) {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <section class="list-pane">
      <header class="list-head">
        {narrow && <button class="icon-btn" onClick={onMenu}>☰</button>}
        <h2>복구 사본</h2>
      </header>
      <div class="list-scroll">
        {data.recovery.length === 0 && <p class="muted pad">복구 사본이 없어요.</p>}
        {data.recovery.map((r) => (
          <div class="recovery-row">
            <button class="note-row" onClick={() => setOpenId(openId === r.id ? null : r.id)}>
              <div class="note-title">{r.title}</div>
              <div class="note-meta">
                {REASON[r.reason]} · {r.device} · {when(r.modifiedAt)} · {r.folderPath}
              </div>
            </button>
            {openId === r.id && <pre class="recovery-body">{r.body}</pre>}
            <div class="row-actions">
              <button
                onClick={async () => {
                  const n = await app.store.restoreRecoveryAsNote(r.id);
                  if (n) {
                    toast('별도 메모로 복원했어요');
                    app.engine.schedule(1000);
                    void app.navigate({ kind: 'edit', noteId: n.id, cursor: 0, scroll: 0, from: { folderId: n.folderId, scroll: 0 } });
                  }
                }}
              >
                별도 메모로 복원
              </button>
              <button onClick={() => exportText(`${safeFileBase(r.title)}.txt`, r.body)}>TXT 내보내기</button>
              <button
                class="danger"
                onClick={async () => {
                  if (await confirmDialog('복구 사본 삭제', '이 사본을 지울까요?', '삭제', true)) await app.store.deleteRecovery(r.id);
                }}
              >
                삭제
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export type { ViewState };
