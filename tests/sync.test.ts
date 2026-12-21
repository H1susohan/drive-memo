import { describe, expect, it } from 'vitest';
import { getMeta, openMemoDB, putMeta } from '../src/core/db';
import { Store } from '../src/core/store';
import { LOCAL_OWNER } from '../src/core/types';
import { DriveError } from '../src/sync/drive';
import { SyncEngine } from '../src/sync/engine';
import { FakeDrive } from './fakeDrive';

let dbSeq = 0;

async function device(drive: FakeDrive | null, account = 'acc1', dbName = `dev-${++dbSeq}`) {
  const db = await openMemoDB(dbName);
  const meta = await getMeta(db);
  if (drive) {
    meta.currentAccount = account;
    meta.accounts[account] = { id: account, email: `${account}@example.com` };
    await putMeta(db, meta);
  }
  const store = await Store.open(db);
  const engine = new SyncEngine(store, () => drive?.api() ?? null);
  return { db, store, engine, dbName };
}

const live = (notes: { trashed: boolean }[]) => notes.filter((n) => !n.trashed);

describe('기기 저장', () => {
  it('오프라인에서 쓴 글이 재실행 후에도 남는다', async () => {
    const a = await device(null);
    const n = await a.store.createNote(null);
    a.store.saveContent(n.id, { body: '네더' });
    a.store.saveContent(n.id, { body: '네더도 옆으로' });
    await a.store.saveContent(n.id, { body: '네더도 옆으로 누우면 용암은 어디로 흐를까?' });
    a.db.close();
    const reopened = await Store.open(await openMemoDB(a.dbName));
    const got = await reopened.getNote(n.id);
    expect(got?.body).toBe('네더도 옆으로 누우면 용암은 어디로 흐를까?');
    expect(got!.rev).toBeGreaterThanOrEqual(1);
    expect(got?.owner).toBe(LOCAL_OWNER);
  });

  it('빈 새 메모는 남기지 않는다', async () => {
    const a = await device(null);
    const n = await a.store.createNote(null);
    expect(await a.store.discardIfEmpty(n.id)).toBe(true);
    expect(await a.store.getNote(n.id)).toBeUndefined();
  });
});

describe('동기화', () => {
  it('폰에서 쓴 한글·이모지·빈 줄이 PC에 그대로 나타난다', async () => {
    const drive = new FakeDrive();
    const phone = await device(drive);
    const pc = await device(drive);
    const body = '첫 줄\n\n둘째 단락 🐉🔥\n  들여쓴 줄\n';
    const n = await phone.store.createNote(null);
    await phone.store.saveContent(n.id, { body });
    await phone.engine.syncNow();
    expect(phone.engine.state.problem).toBeNull();
    const synced = await phone.store.getNote(n.id);
    expect(synced?.ackRev).toBe(synced?.rev);

    // 빈 메모는 Drive에 만들지 않았다
    expect(drive.notes()).toHaveLength(1);
    expect(drive.notes()[0].name).toBe('첫 줄.txt');

    await pc.engine.syncNow();
    const pcNotes = await pc.store.allNotes();
    expect(pcNotes).toHaveLength(1);
    expect(pcNotes[0].body).toBe(body);
    expect(pcNotes[0].downloadPending).toBe(false);

    // 반대 방향
    await pc.store.saveContent(pcNotes[0].id, { title: '기울어진 월드' });
    await pc.engine.syncNow();
    await phone.engine.syncNow();
    expect((await phone.store.getNote(n.id))?.title).toBe('기울어진 월드');
    expect(drive.notes()[0].name).toBe('기울어진 월드.txt');
  });

  it('긴 제목도 appProperties에 나눠 저장한다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const b = await device(drive);
    const title = '아주 긴 제목 '.repeat(20).trim();
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { title, body: '본문' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    expect((await b.store.allNotes())[0].title).toBe(title);
  });

  it('오프라인에서 하위 폴더를 만들고 옮기고 이름을 바꿔도 한 번만 나타난다', async () => {
    const drive = new FakeDrive();
    const phone = await device(drive);
    const pc = await device(drive);
    const n = await phone.store.createNote(null);
    await phone.store.saveContent(n.id, { body: '대본' });
    await phone.engine.syncNow();
    await pc.engine.syncNow();

    // 폰 오프라인 작업
    const yt = await phone.store.createFolder(null, '유튜브');
    const shorts = await phone.store.createFolder(yt.id, '숏');
    await phone.store.moveNote(n.id, shorts.id);
    await phone.store.renameFolder(shorts.id, '쇼츠');
    await phone.engine.syncNow();

    expect(drive.folders()).toHaveLength(2);
    await pc.engine.syncNow();
    const folders = await pc.store.allFolders();
    expect(folders.map((f) => f.name).sort()).toEqual(['쇼츠', '유튜브']);
    const pcNote = (await pc.store.allNotes())[0];
    const pcShorts = folders.find((f) => f.name === '쇼츠')!;
    expect(pcNote.folderId).toBe(pcShorts.id);
    expect(pcShorts.parentId).toBe(folders.find((f) => f.name === '유튜브')!.id);
    expect(await pc.store.allNotes()).toHaveLength(1);
  });

  it('한쪽은 제목, 다른 쪽은 본문을 고치면 충돌 없이 합친다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const b = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: '원래 본문' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const bn = (await b.store.allNotes())[0];
    await a.store.saveContent(n.id, { title: '새 제목' });
    await b.store.saveContent(bn.id, { body: '고친 본문' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.engine.syncNow();
    const an = await a.store.getNote(n.id);
    const bn2 = await b.store.getNote(bn.id);
    for (const x of [an!, bn2!]) {
      expect(x.title).toBe('새 제목');
      expect(x.body).toBe('고친 본문');
      expect(x.conflict).toBeUndefined();
    }
  });

  it('양쪽에서 본문을 다르게 고치면 두 버전을 보존하고 고르게 한다 (연결 순서·시계와 무관)', async () => {
    for (const order of ['ab', 'ba'] as const) {
      const drive = new FakeDrive();
      const a = await device(drive);
      const b = await device(drive);
      const n = await a.store.createNote(null);
      await a.store.saveContent(n.id, { body: '대본 v1' });
      await a.engine.syncNow();
      await b.engine.syncNow();
      const bn = (await b.store.allNotes())[0];
      // 시계가 어긋난 기기
      b.store.now = () => Date.parse('2001-01-01T00:00:00Z');
      await a.store.saveContent(n.id, { body: '폰에서 고침' });
      await b.store.saveContent(bn.id, { body: 'PC에서 고침' });
      const [first, second] = order === 'ab' ? [a, b] : [b, a];
      await first.engine.syncNow();
      await second.engine.syncNow();
      const loserId = second === a ? n.id : bn.id;
      const loser = await second.store.getNote(loserId);
      expect(loser?.conflict).toBeDefined();
      // 선택 전까지 원본을 덮지 않는다
      expect(loser?.body).toBe(second === a ? '폰에서 고침' : 'PC에서 고침');
      expect(loser?.conflict?.body).toBe(first === a ? '폰에서 고침' : 'PC에서 고침');

      await second.engine.resolve(loserId, 'both');
      await second.engine.syncNow();
      await first.engine.syncNow();
      const bodies = (await first.store.allNotes()).map((x) => x.body).sort();
      expect(bodies).toEqual(['PC에서 고침', '폰에서 고침']);
      expect(drive.notes()).toHaveLength(2);
    }
  });

  it('충돌에서 Drive본을 고르면 기기본은 복구 사본으로 남는다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const b = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: 'v1' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const bn = (await b.store.allNotes())[0];
    await a.store.saveContent(n.id, { body: 'A' });
    await b.store.saveContent(bn.id, { body: 'B' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    await b.engine.resolve(bn.id, 'remote');
    expect((await b.store.getNote(bn.id))?.body).toBe('A');
    const rec = await b.store.listRecovery();
    expect(rec.map((r) => r.body)).toEqual(['B']);
    await b.engine.syncNow();
    expect((await b.store.getNote(bn.id))?.ackRev).toBe((await b.store.getNote(bn.id))?.rev);
  });

  it('한쪽에서 삭제하고 다른 쪽에서 수정하면 수정본이 남는다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const b = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: '원본' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const bn = (await b.store.allNotes())[0];
    await a.store.trashNote(n.id);
    await b.store.saveContent(bn.id, { body: '수정본' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const rec = await b.store.listRecovery();
    expect(rec).toHaveLength(1);
    expect(rec[0].body).toBe('수정본');
    expect((await b.store.getNote(bn.id))?.trashed).toBe(true);
    // 별도 메모로 복원
    const restored = await b.store.restoreRecoveryAsNote(rec[0].id);
    expect(restored?.body).toBe('수정본');
    expect(restored?.trashed).toBe(false);
  });

  it('폴더를 지우면 포함된 메모 수를 알려 주고 복원하면 함께 돌아온다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const b = await device(drive);
    const f = await a.store.createFolder(null, '유튜브');
    const sub = await a.store.createFolder(f.id, '쇼츠');
    for (const [folder, body] of [[f.id, '1'], [sub.id, '2']] as const) {
      const n = await a.store.createNote(folder);
      await a.store.saveContent(n.id, { body });
    }
    expect(await a.store.countNotesIn(f.id)).toBe(2);
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.store.trashFolder(f.id);
    await a.engine.syncNow();
    await b.engine.syncNow();
    const bFolders = await b.store.allFolders();
    const bMap = new Map(bFolders.map((x) => [x.id, x]));
    const bNotes = await b.store.allNotes();
    expect(bNotes.every((n) => b.store.isFolderHidden(bMap, n.folderId))).toBe(true);

    const bTop = bFolders.find((x) => x.name === '유튜브')!;
    await b.store.restoreFolder(bTop.id);
    await b.engine.syncNow();
    await a.engine.syncNow();
    const aFolders = await a.store.allFolders();
    const aMap = new Map(aFolders.map((x) => [x.id, x]));
    expect((await a.store.allNotes()).filter((n) => !a.store.isFolderHidden(aMap, n.folderId))).toHaveLength(2);
  });

  it('전송 중 추가 입력은 다음 전송으로 남는다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: '7번' });
    const api = drive.api();
    const realCreate = api.create;
    let typed = false;
    const engine = new SyncEngine(a.store, () => ({
      ...api,
      create: async (meta, content) => {
        const r = await realCreate(meta, content);
        if (!typed && meta.mimeType === 'text/plain') {
          typed = true;
          await a.store.saveContent(n.id, { body: '8번' });
        }
        return r;
      }
    }));
    await engine.syncNow();
    let cur = await a.store.getNote(n.id);
    expect(cur?.body).toBe('8번');
    expect(cur!.ackRev).toBeLessThan(cur!.rev);
    await engine.syncNow();
    cur = await a.store.getNote(n.id);
    expect(cur!.ackRev).toBe(cur!.rev);
    expect(drive.notes()[0].content).toBe('8번');
  });

  it('생성 응답이 유실돼도 중복 생성하지 않는다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: '한 번만' });
    drive.failNext = { op: 'create', afterApply: true };
    await a.engine.syncNow();
    expect(a.engine.state.problem).toBe('network');
    await a.engine.syncNow();
    expect(drive.notes()).toHaveLength(1);
    const cur = await a.store.getNote(n.id);
    expect(cur?.ackRev).toBe(cur?.rev);
  });

  it('수정 응답이 유실돼도 다음 동기화에서 일치를 확인한다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: 'v1' });
    await a.engine.syncNow();
    await a.store.saveContent(n.id, { body: 'v2' });
    drive.failNext = { op: 'update', afterApply: true };
    await a.engine.syncNow();
    await a.engine.syncNow();
    const cur = await a.store.getNote(n.id);
    // 원격은 이미 v2인데 기준은 v1 → 양쪽이 같은 값으로 바뀐 것이므로 충돌이 아니다
    expect(cur?.conflict).toBeUndefined();
    expect(cur?.ackRev).toBe(cur?.rev);
    expect(drive.notes()).toHaveLength(1);
  });

  it('인증 만료와 용량 부족에도 글은 남고 해결 후 반영된다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: '중요한 글' });
    drive.failNext = { op: 'list', error: new DriveError('auth', 'expired', 401) };
    await a.engine.syncNow();
    expect(a.engine.state.problem).toBe('auth');
    drive.failNext = { op: 'create', error: new DriveError('quota', 'full', 403) };
    await a.engine.syncNow();
    expect(a.engine.state.problem).toBe('quota');
    expect((await a.store.getNote(n.id))?.body).toBe('중요한 글');
    await a.engine.syncNow();
    expect(a.engine.state.problem).toBeNull();
    expect(drive.notes()).toHaveLength(1);
  });

  it('편집 중인 글에 원격 변경이 오면 바꾸지 않고 알린다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const b = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: '처음' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const bn = (await b.store.allNotes())[0];
    await a.store.saveContent(n.id, { body: '다른 기기에서 고침' });
    await a.engine.syncNow();
    b.engine.activeNoteId = bn.id;
    await b.engine.syncNow();
    let cur = await b.store.getNote(bn.id);
    expect(cur?.body).toBe('처음');
    expect(cur?.pendingRemote?.body).toBe('다른 기기에서 고침');
    await b.engine.resolve(bn.id, 'remote');
    cur = await b.store.getNote(bn.id);
    expect(cur?.body).toBe('다른 기기에서 고침');
    expect((await b.store.listRecovery())[0].reason).toBe('replaced');
  });

  it('편집 중에도 이 기기의 제목 변경은 올리고, 편집기를 떠나면 받은 본문을 반영한다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    const b = await device(drive);
    const n = await a.store.createNote(null);
    await a.store.saveContent(n.id, { body: '처음' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.store.saveContent(n.id, { body: 'PC 본문' });
    await a.engine.syncNow();
    b.engine.activeNoteId = n.id;
    await b.store.saveContent(n.id, { title: '폰 제목' });
    await b.engine.syncNow();
    let cur = (await b.store.getNote(n.id))!;
    expect([cur.title, cur.body]).toEqual(['폰 제목', '처음']); // 편집기 내용은 그대로
    expect(cur.pendingRemote?.body).toBe('PC 본문');
    await a.engine.syncNow();
    expect((await a.store.getNote(n.id))?.title).toBe('폰 제목'); // 제목은 이미 올라감
    b.engine.activeNoteId = null;
    await b.engine.syncNow();
    cur = (await b.store.getNote(n.id))!;
    expect([cur.title, cur.body, cur.pendingRemote, cur.ackRev === cur.rev]).toEqual(['폰 제목', 'PC 본문', undefined, true]);
  });

  it('계정을 바꿔도 다른 계정에 글이 섞이지 않는다', async () => {
    const d1 = new FakeDrive('acc1');
    const d2 = new FakeDrive('acc2');
    const db = await openMemoDB(`dev-${++dbSeq}`);
    const meta = await getMeta(db);
    meta.currentAccount = 'acc1';
    meta.accounts = { acc1: { id: 'acc1', email: '' }, acc2: { id: 'acc2', email: '' } };
    await putMeta(db, meta);
    const store = await Store.open(db);
    const engine = new SyncEngine(store, (acc) => (acc === 'acc1' ? d1 : d2).api());
    const n = await store.createNote(null);
    await store.saveContent(n.id, { body: 'acc1의 글' });
    // 동기화 전에 계정 전환
    store.owner = 'acc2';
    await engine.syncNow();
    expect(d2.notes()).toHaveLength(0);
    expect(live(await store.allNotes())).toHaveLength(0);
    store.owner = 'acc1';
    await engine.syncNow();
    expect(d1.notes()).toHaveLength(1);
    expect(d1.notes()[0].content).toBe('acc1의 글');
  });

  it('같은 제목은 파일명에 (2)를 붙인다', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    for (let i = 0; i < 2; i++) {
      const n = await a.store.createNote(null);
      await a.store.saveContent(n.id, { title: '대본', body: String(i) });
      await a.engine.syncNow();
    }
    expect(drive.notes().map((f) => f.name).sort()).toEqual(['대본 (2).txt', '대본.txt']);
  });
});
