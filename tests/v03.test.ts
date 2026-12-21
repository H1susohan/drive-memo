import { describe, expect, it } from 'vitest';
import { getMeta, openMemoDB, putMeta } from '../src/core/db';
import { Store } from '../src/core/store';
import type { Notice } from '../src/core/types';
import { safeFileBase } from '../src/core/title';
import { SyncEngine } from '../src/sync/engine';
import { FakeDrive } from './fakeDrive';

let seq = 0;
async function device(drive: FakeDrive) {
  const db = await openMemoDB(`v03-${++seq}`);
  const meta = await getMeta(db);
  meta.currentAccount = 'acc1';
  meta.accounts.acc1 = { id: 'acc1', email: 'a@example.com' };
  await putMeta(db, meta);
  const store = await Store.open(db);
  const engine = new SyncEngine(store, () => drive.api());
  const notices: Notice[] = [];
  store.onNotice((n) => notices.push(n));
  return { store, engine, notices };
}

async function pair() {
  const drive = new FakeDrive();
  return { drive, a: await device(drive), b: await device(drive) };
}

async function shared(a: Awaited<ReturnType<typeof device>>, b: Awaited<ReturnType<typeof device>>, body = '본문', folderId: string | null = null) {
  const n = await a.store.createNote(folderId);
  await a.store.saveContent(n.id, { body });
  await a.engine.syncNow();
  await b.engine.syncNow();
  const bn = await b.store.getNote(n.id); // 같은 고유 ID를 쓴다
  expect(bn).toBeDefined();
  return n.id;
}

describe('필드별 병합 (v0.3)', () => {
  it('위치만 옮긴 쪽과 본문만 고친 쪽은 합쳐진다', async () => {
    const { a, b } = await pair();
    const f = await a.store.createFolder(null, '쇼츠');
    const id = await shared(a, b);
    await a.store.moveNote(id, f.id);
    await b.store.saveContent(id, { body: 'PC에서 고친 본문' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.engine.syncNow();
    for (const d of [a, b]) {
      const n = (await d.store.getNote(id))!;
      expect(n.body).toBe('PC에서 고친 본문');
      expect((await d.store.getFolder(n.folderId!))?.name).toBe('쇼츠');
      expect(n.conflict).toBeUndefined();
    }
  });

  it('제목을 양쪽에서 다르게 바꾸면 Drive 제목을 쓰고 기기 제목으로 되돌릴 수 있게 알린다', async () => {
    const { a, b } = await pair();
    const id = await shared(a, b);
    await a.store.saveContent(id, { title: '기울어진 네더' });
    await b.store.saveContent(id, { title: '기울어진 월드' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const n = (await b.store.getNote(id))!;
    expect(n.title).toBe('기울어진 네더');
    expect(n.conflict).toBeUndefined();
    const notice = b.notices.find((x) => x.kind === 'title-conflict')!;
    expect(notice.value).toBe('기울어진 월드');
    await b.store.saveContent(id, { title: notice.value! });
    await b.engine.syncNow();
    await a.engine.syncNow();
    expect((await a.store.getNote(id))?.title).toBe('기울어진 월드');
  });

  it('본문과 제목이 함께 충돌하면 두 버전 확인에서 제목도 같이 고른다', async () => {
    const { a, b } = await pair();
    const id = await shared(a, b);
    await a.store.saveContent(id, { title: 'A 제목', body: 'A 본문' });
    await b.store.saveContent(id, { title: 'B 제목', body: 'B 본문' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const n = (await b.store.getNote(id))!;
    expect(n.conflict?.title).toBe('A 제목');
    expect(n.title).toBe('B 제목');
    await b.engine.resolve(id, 'local');
    await b.engine.syncNow();
    await a.engine.syncNow();
    const an = (await a.store.getNote(id))!;
    expect([an.title, an.body]).toEqual(['B 제목', 'B 본문']);
  });

  it('위치를 양쪽에서 다르게 옮기면 Drive 위치를 쓰고 알린다', async () => {
    const { a, b } = await pair();
    const f1 = await a.store.createFolder(null, '하나');
    const f2 = await a.store.createFolder(null, '둘');
    const id = await shared(a, b);
    await a.store.moveNote(id, f1.id);
    await b.store.moveNote(id, (await b.store.allFolders()).find((f) => f.name === '둘')!.id);
    void f2;
    await a.engine.syncNow();
    await b.engine.syncNow();
    expect((await b.store.getNote(id))?.folderId).toBe(f1.id);
    expect(b.notices.some((x) => x.kind === 'move-conflict')).toBe(true);
  });
});

describe('폴더 충돌 (v0.3)', () => {
  it('이름 변경 vs 삭제: 삭제를 유지하고 복원하면 새 이름으로 돌아온다', async () => {
    const { a, b } = await pair();
    const f = await a.store.createFolder(null, '유튜브');
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.store.renameFolder(f.id, '영상');
    await b.store.trashFolder(f.id);
    await b.engine.syncNow();
    await a.engine.syncNow();
    let af = (await a.store.getFolder(f.id))!;
    expect(af.trashed).toBe(true);
    expect(af.name).toBe('영상');
    await a.store.restoreFolder(f.id);
    await a.engine.syncNow();
    await b.engine.syncNow();
    const bf = (await b.store.getFolder(f.id))!;
    expect([bf.trashed, bf.name]).toEqual([false, '영상']);
  });

  it('폴더 안 메모 수정 vs 폴더 삭제: 고친 메모와 폴더만 복원하고 나머지는 휴지통', async () => {
    const { a, b } = await pair();
    const f = await a.store.createFolder(null, '유튜브');
    const keep = await a.store.createNote(f.id);
    await a.store.saveContent(keep.id, { body: '고칠 메모' });
    const other = await a.store.createNote(f.id);
    await a.store.saveContent(other.id, { body: '그대로인 메모' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    await b.store.trashFolder(f.id);
    await a.store.saveContent(keep.id, { body: '폰에서 고친 메모' });
    await b.engine.syncNow();
    await a.engine.syncNow();
    expect(a.notices.some((x) => x.kind === 'folder-partial-restore')).toBe(true);
    await b.engine.syncNow();
    for (const d of [a, b]) {
      expect((await d.store.getFolder(f.id))?.trashed).toBe(false);
      expect((await d.store.getNote(keep.id))?.trashed).toBe(false);
      expect((await d.store.getNote(keep.id))?.body).toBe('폰에서 고친 메모');
      expect((await d.store.getNote(other.id))?.trashed).toBe(true);
    }
  });

  it('A를 B 안으로, B를 A 안으로 옮겨도 순환이 생기지 않는다', async () => {
    const { a, b } = await pair();
    const A = await a.store.createFolder(null, 'A');
    const B = await a.store.createFolder(null, 'B');
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.store.moveFolder(A.id, B.id);
    await b.store.moveFolder(B.id, A.id);
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.engine.syncNow();
    expect(b.notices.some((x) => x.kind === 'cycle-cancelled')).toBe(true);
    for (const d of [a, b]) {
      const fa = (await d.store.getFolder(A.id))!;
      const fb = (await d.store.getFolder(B.id))!;
      expect(fa.parentId).toBe(B.id);
      expect(fb.parentId).toBeNull();
    }
  });

  it('같은 이름 폴더를 각자 만들면 둘 다 유지하고 Drive 이름에만 (2)를 붙인다', async () => {
    const { drive, a, b } = await pair();
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.store.createFolder(null, '아이디어');
    await b.store.createFolder(null, '아이디어');
    await a.engine.syncNow();
    await b.engine.syncNow();
    expect(drive.folders().map((f) => f.name).sort()).toEqual(['아이디어', '아이디어 (2)']);
    await a.engine.syncNow();
    expect((await a.store.allFolders()).map((f) => f.name)).toEqual(['아이디어', '아이디어']);
  });
});

describe('휴지통 복원과 원래 폴더 (v0.3)', () => {
  it('원래 폴더도 휴지통이면 폴더와 함께 복원하고 다른 항목은 휴지통에 둔다', async () => {
    const { a } = await pair();
    const f = await a.store.createFolder(null, '유튜브');
    const n1 = await a.store.createNote(f.id);
    await a.store.saveContent(n1.id, { body: '1' });
    const n2 = await a.store.createNote(f.id);
    await a.store.saveContent(n2.id, { body: '2' });
    await a.store.trashNote(n1.id);
    await a.store.trashFolder(f.id);
    await a.store.restoreNote(n1.id);
    const folders = new Map((await a.store.allFolders()).map((x) => [x.id, x]));
    expect(folders.get(f.id)?.trashed).toBe(false);
    expect((await a.store.getNote(n1.id))?.trashed).toBe(false);
    expect((await a.store.getNote(n2.id))?.trashed).toBe(true);
  });

  it('원래 폴더가 없으면 기본 폴더로 복원하고 알린다', async () => {
    const { a } = await pair();
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: 'x' });
    await a.store.moveNote(n.id, 'missing-folder');
    await a.store.trashNote(n.id);
    await a.store.restoreNote(n.id);
    expect((await a.store.getNote(n.id))?.folderId).toBeNull();
    expect(a.notices.some((x) => x.kind === 'restored-to-default')).toBe(true);
  });
});

describe('Drive 웹에서 직접 고친 경우 (v0.3)', () => {
  it('내용 수정과 파일 이름 변경을 본문·제목 변경으로 받는다', async () => {
    const { drive, a, b } = await pair();
    const id = await shared(a, b, '첫 줄\n둘째 줄');
    const file = drive.notes()[0];
    drive.webEdit(file.id, { content: '웹에서 고친 첫 줄\n둘째 줄' });
    await a.engine.syncNow();
    let n = (await a.store.getNote(id))!;
    expect(n.body).toBe('웹에서 고친 첫 줄\n둘째 줄');
    expect(n.title).toBe(''); // 첫 줄이 바뀐 것은 이름 변경이 아니다
    drive.webEdit(file.id, { name: '아이디어 모음.txt' });
    await a.engine.syncNow();
    n = (await a.store.getNote(id))!;
    expect(n.title).toBe('아이디어 모음');
    // appProperties도 새 제목으로 맞춰졌다
    await b.engine.syncNow();
    expect((await b.store.getNote(id))?.title).toBe('아이디어 모음');
  });

  it('메모장 밖으로 옮기면 앱 휴지통에 두고, 복원하면 원래 폴더로 되돌린다', async () => {
    const { drive, a, b } = await pair();
    const f = await a.store.createFolder(null, '쇼츠');
    const id = await shared(a, b, '대본', f.id);
    const file = drive.notes()[0];
    const elsewhere = drive.create({ name: '내 문서', mimeType: 'application/vnd.google-apps.folder' });
    drive.webEdit(file.id, { parent: elsewhere.id });
    await a.engine.syncNow();
    expect((await a.store.getNote(id))?.outside).toBe(true);
    expect(drive.files.get(file.id)!.parents![0]).toBe(elsewhere.id); // Drive 파일은 건드리지 않음
    await a.store.restoreNote(id);
    await a.engine.syncNow();
    const n = (await a.store.getNote(id))!;
    expect(n.outside).toBeFalsy();
    expect(n.folderId).toBe(f.id);
    expect(drive.files.get(file.id)!.parents![0]).toBe(drive.folders()[0].id);
  });

  it('Drive에서 영구 삭제된 메모를 기기에서 고쳤으면 다시 올린다', async () => {
    const { drive, a, b } = await pair();
    const id = await shared(a, b, '원본');
    drive.files.delete(drive.notes()[0].id);
    await a.store.saveContent(id, { body: '고친 글' });
    await a.engine.syncNow();
    expect(a.notices.some((x) => x.kind === 'reuploaded')).toBe(true);
    expect(drive.notes()).toHaveLength(1);
    expect(drive.notes()[0].content).toBe('고친 글');
  });
});

describe('파일명 규칙과 줄바꿈 (v0.3)', () => {
  it('제목 없는 메모는 첫 줄을, 제목이 있으면 제목을 파일명으로 쓴다', async () => {
    const { drive, a } = await pair();
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: '\n\n  첫 줄입니다  \n다음' });
    await a.engine.syncNow();
    expect(drive.notes()[0].name).toBe('첫 줄입니다.txt');
    await a.store.saveContent(n.id, { body: '바뀐 첫 줄\n다음' });
    await a.engine.syncNow();
    expect(drive.notes()[0].name).toBe('바뀐 첫 줄.txt');
    await a.store.saveContent(n.id, { title: '대본' });
    await a.engine.syncNow();
    expect(drive.notes()[0].name).toBe('대본.txt');
  });

  it('금지 문자와 아주 긴 제목도 실패하지 않는다', async () => {
    expect(safeFileBase('a/b:c?d*e"f<g>h|i\\j')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(safeFileBase('줄\n바꿈\t탭')).toBe('줄_바꿈_탭');
    expect(safeFileBase('  끝에 마침표...  ')).toBe('끝에 마침표');
    expect(safeFileBase('CON')).toBe('CON_');
    expect(safeFileBase('...')).toBe('제목 없음');
    const long = '가'.repeat(150) + '👨‍👩‍👧';
    expect([...safeFileBase(long)].length).toBeLessThanOrEqual(80);
    const emoji = '😀'.repeat(100);
    expect(safeFileBase(emoji)).toBe('😀'.repeat(80));

    const { drive, a, b } = await pair();
    const n = await a.store.createNote(null);
    const title = '/:?*"<>|\\ '.repeat(3) + '제목'.repeat(60);
    await a.store.saveContent(n.id, { title: title.slice(0, 100), body: '본문' });
    await a.engine.syncNow();
    expect(a.engine.state.problem).toBeNull();
    await b.engine.syncNow();
    expect((await b.store.getNote(n.id))?.title).toBe(title.slice(0, 100));
    expect(drive.notes()[0].name.endsWith('.txt')).toBe(true);
  });

  it('두 기기가 오프라인으로 같은 제목을 만들면 나중 파일에 (2)가 붙고 앱 제목은 그대로다', async () => {
    const { drive, a, b } = await pair();
    await a.engine.syncNow();
    await b.engine.syncNow();
    const na = await a.store.createNote(null);
    await a.store.saveContent(na.id, { title: '대본', body: 'A' });
    const nb = await b.store.createNote(null);
    await b.store.saveContent(nb.id, { title: '대본', body: 'B' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const byContent = new Map(drive.notes().map((f) => [f.content, f.name]));
    expect(byContent.get('A')).toBe('대본.txt');
    expect(byContent.get('B')).toBe('대본 (2).txt');
    await a.engine.syncNow();
    expect((await a.store.allNotes()).map((n) => n.title)).toEqual(['대본', '대본']);
  });

  it('CRLF 파일의 줄바꿈 방식을 그대로 보존한다', async () => {
    const { drive, a, b } = await pair();
    const id = await shared(a, b, '한 줄\n두 줄');
    const file = drive.notes()[0];
    drive.webEdit(file.id, { content: '한 줄\r\n두 줄\r\n세 줄' });
    await a.engine.syncNow();
    expect((await a.store.getNote(id))?.body).toBe('한 줄\n두 줄\n세 줄');
    await a.store.saveContent(id, { body: '한 줄\n두 줄\n세 줄\n네 줄' });
    await a.engine.syncNow();
    expect(drive.files.get(file.id)!.content).toBe('한 줄\r\n두 줄\r\n세 줄\r\n네 줄');
  });
});
