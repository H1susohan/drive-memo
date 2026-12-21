import { useEffect, useRef, useState } from 'preact/hooks';
import type { App } from '../app';
import type { Note, SaveState } from '../core/types';
import { displayTitle, TITLE_MAX } from '../core/title';
import { noteStatus, when, type Data } from './shared';
import { chooseDialog, confirmDialog, toast } from './dialog';
import { folderTree } from './shared';
import { journalClear, journalWrite } from '../core/journal';

interface Props {
  app: App;
  data: Data;
  noteId: string;
  cursor: number;
  scroll: number;
  onBack: () => void;
  showBack: boolean;
}

export function Editor({ app, data, noteId, cursor, scroll, onBack, showBack }: Props) {
  const [note, setNote] = useState<Note | null>(null);
  const [save, setSave] = useState<SaveState | undefined>(undefined);
  const [epoch, setEpoch] = useState(0); // 충돌 해결 등으로 내용이 바뀌면 편집기를 다시 채운다
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const pendingSaves = useRef(0);
  const lastFailed = useRef<{ title: string; body: string } | null>(null);
  const posTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 메모 메타데이터(충돌, 동기화 상태)는 저장소 변경 때마다 다시 읽는다
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const n = await app.store.getNote(noteId);
      if (alive) setNote(n ?? null);
    };
    void load();
    const un = app.store.subscribe(load);
    return () => {
      alive = false;
      un();
    };
  }, [app, noteId]);

  // 본문을 내려받는 중에 열었으면, 받은 뒤 편집기를 채운다
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && note && !note.downloadPending) setEpoch((e) => e + 1);
    wasPending.current = !!note?.downloadPending;
  }, [note?.downloadPending]);

  // 편집기 내용은 처음 열 때(또는 사용자가 다른 버전을 고른 뒤)에만 채운다. 입력 중 값은 건드리지 않는다
  const filledFor = useRef<string>('');
  useEffect(() => {
    const key = `${noteId}:${epoch}`;
    if (!note || filledFor.current === key) return;
    filledFor.current = key;
    const ta = bodyRef.current!;
    titleRef.current!.value = note.title;
    ta.value = note.body;
    const c = Math.min(cursor, ta.value.length); // 커서가 본문 길이를 넘으면 끝으로
    if (!note.downloadPending) {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(c, c);
    }
    ta.scrollTop = scroll;
  }, [note, noteId, epoch]);

  const dirty = useRef(false);
  const persist = () => {
    dirty.current = true;
    const title = titleRef.current!.value;
    const body = bodyRef.current!.value;
    pendingSaves.current++;
    setSave('saving');
    journalWrite(noteId, title, body);
    app.store
      .saveContent(noteId, { title, body })
      .then((saved) => {
        if (saved) journalClear(noteId, saved.title, saved.body);
        lastFailed.current = null;
        if (--pendingSaves.current === 0) setSave('saved');
      })
      .catch(() => {
        pendingSaves.current--;
        lastFailed.current = { title, body };
        setSave('failed');
      });
    // 입력이 2초 멈추면 Drive로 전송 (기기 저장은 이미 끝났거나 진행 중)
    app.engine.schedule(2000);
    rememberPos();
  };

  const rememberPos = (immediate = false) => {
    const ta = bodyRef.current;
    if (!ta) return;
    const run = () => void app.rememberPosition({ cursor: ta.selectionStart, scroll: ta.scrollTop });
    if (posTimer.current) clearTimeout(posTimer.current);
    if (immediate) run();
    else posTimer.current = setTimeout(run, 150);
  };

  // 화면 이동, 앱 전환, 화면 잠금: 남은 입력과 위치를 즉시 기록
  useEffect(() => {
    // 조합이 끝나기를 기다리지 않고 편집기의 현재 문자열을 저장한다
    const flushNow = () => {
      const ta = bodyRef.current;
      const ti = titleRef.current;
      if (ta && ti && dirty.current) {
        journalWrite(noteId, ti.value, ta.value);
        void app.store.saveContent(noteId, { title: ti.value, body: ta.value });
      }
      rememberPos(true);
    };
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushNow();
    };
    const onPageHide = () => flushNow();
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (lastFailed.current || pendingSaves.current > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    const onSel = () => {
      if (document.activeElement === bodyRef.current) rememberPos();
    };
    document.addEventListener('selectionchange', onSel);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      rememberPos(true);
      document.removeEventListener('selectionchange', onSel);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [noteId]);

  if (!note) {
    return (
      <section class="editor empty-state">
        {showBack && <button class="icon-btn" onClick={onBack}>← 목록</button>}
        <p>메모를 찾을 수 없어요.</p>
      </section>
    );
  }

  const status = noteStatus(note, save, app.engine.state);
  const resolve = async (choice: 'local' | 'remote' | 'both') => {
    await app.engine.resolve(noteId, choice);
    setEpoch((e) => e + 1);
    toast(choice === 'both' ? '두 버전을 모두 남겼어요' : '선택한 버전으로 바꿨어요. 다른 버전은 복구 사본에 있어요.');
  };

  const move = async () => {
    const choices = [
      { label: '기본 폴더', value: '' },
      ...folderTree(data.folders.filter((f) => f.owner === note.owner)).map(({ folder, depth }) => ({
        label: `${'　'.repeat(depth)}${folder.name}`,
        value: folder.id
      }))
    ];
    const v = await chooseDialog('어디로 옮길까요?', choices);
    if (v === null) return;
    await app.store.moveNote(noteId, v || null);
    app.engine.schedule(2000);
    toast('옮겼어요');
  };

  const remove = async () => {
    await app.store.flush();
    await app.store.trashNote(noteId);
    app.engine.schedule(500);
    toast('휴지통으로 옮겼어요');
    onBack();
  };

  const retry = () => persist();
  const copyBody = async () => {
    try {
      await navigator.clipboard.writeText(bodyRef.current!.value);
      toast('본문을 복사했어요');
    } catch {
      bodyRef.current!.select();
      toast('본문을 선택했어요. 복사해 주세요.');
    }
  };

  const remote = note.conflict ?? note.pendingRemote;
  const folderName = note.folderId ? (data.folderMap.get(note.folderId)?.name ?? '기본 폴더') : '기본 폴더';

  return (
    <section class="editor">
      <header class="editor-bar">
        {showBack && (
          <button class="icon-btn" onClick={onBack} aria-label="목록으로">
            ←
          </button>
        )}
        <span class={`status status-${status.kind}`} title={app.engine.state.message ?? ''}>
          {status.text}
        </span>
        {status.kind === 'auth' && (
          <button class="link-btn" data-auth-button onClick={() => app.connect(true).then(() => app.engine.syncNow()).catch(() => toast('연결하지 못했어요'))}>
            다시 연결
          </button>
        )}
        {status.kind === 'failed' && (
          <>
            <button class="link-btn" onClick={retry}>다시 시도</button>
            <button class="link-btn" onClick={copyBody}>본문 복사</button>
          </>
        )}
        <span class="spacer" />
        <button class="icon-btn" onClick={move} title="폴더 이동">📁 {folderName}</button>
        <button class="icon-btn" onClick={() => app.exportNote({ title: titleRef.current!.value, body: bodyRef.current!.value, eol: note.eol })} title="TXT 내보내기">
          ⤓
        </button>
        <button class="icon-btn" onClick={remove} title="휴지통으로">🗑</button>
      </header>

      {note.conflict && (
        <ConflictPanel note={note} onResolve={resolve} />
      )}
      {!note.conflict && note.pendingRemote && (
        <div class="banner">
          다른 기기에서 이 글이 바뀌었어요 ({when(Date.parse(note.pendingRemote.modifiedTime))}).
          <button onClick={() => resolve('remote')}>새 버전 불러오기</button>
          <button onClick={() => resolve('local')}>지금 글 유지</button>
        </div>
      )}
      {note.downloadPending && <div class="banner">아직 Drive에서 본문을 받지 못했어요. 연결되면 자동으로 받아요.</div>}

      <input
        ref={titleRef}
        class="title-input"
        placeholder={displayTitle('', bodyRef.current?.value ?? note.body) === '제목 없음' ? '제목 (선택)' : displayTitle('', bodyRef.current?.value ?? note.body)}
        onInput={persist}
        maxLength={TITLE_MAX}
        disabled={note.downloadPending || !!remote && !!note.conflict}
        aria-label="제목"
      />
      <textarea
        ref={bodyRef}
        class="body-input"
        placeholder="여기에 적어요"
        onInput={persist}
        onKeyUp={() => rememberPos()}
        onClick={() => rememberPos()}
        onScroll={() => rememberPos()}
        onBlur={() => rememberPos(true)}
        disabled={note.downloadPending}
        readOnly={!!note.conflict}
        aria-label="본문"
        spellcheck={false}
      />
    </section>
  );
}

function ConflictPanel({ note, onResolve }: { note: Note; onResolve: (c: 'local' | 'remote' | 'both') => void }) {
  const remote = note.conflict!;
  const local = { title: note.title, body: note.body, time: note.modifiedAt, label: '이 기기' };
  const other = { title: remote.title, body: remote.body, time: Date.parse(remote.modifiedTime), label: 'Drive' };
  // 수정 일시가 늦은 쪽을 먼저 보여 준다 (시계가 어긋나도 둘 다 열 수 있다)
  const ordered = other.time >= local.time ? [other, local] : [local, other];
  return (
    <div class="conflict">
      <p>
        <strong>두 버전 확인</strong> · 이 기기와 다른 기기에서 같은 글을 다르게 고쳤어요. 고르기 전까지 어느 쪽도 덮어쓰지 않아요.
      </p>
      <div class="conflict-cols">
        {ordered.map((v) => (
          <div class="conflict-col">
            <div class="conflict-head">
              {v.label} · {when(v.time)}
            </div>
            <div class="conflict-title">{displayTitle(v.title, v.body)}</div>
            <pre>{v.body}</pre>
          </div>
        ))}
      </div>
      <div class="conflict-actions">
        <button onClick={() => onResolve('local')}>기기본 사용</button>
        <button onClick={() => onResolve('remote')}>Drive본 사용</button>
        <button class="primary" onClick={() => onResolve('both')}>둘 다 유지</button>
      </div>
    </div>
  );
}

export async function confirmLeaveFailed(): Promise<boolean> {
  return confirmDialog('기기 저장 실패', '마지막 입력을 아직 저장하지 못했어요. 그래도 닫을까요?', '닫기', true);
}
