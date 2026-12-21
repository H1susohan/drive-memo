import type { Store } from './store';

/**
 * 입력 직후 앱이 종료돼도 마지막 글자가 남도록, IndexedDB 기록이 끝나기 전까지
 * 최신 편집 내용을 동기식 저장소(localStorage)에 한 벌 더 적어 둔다.
 * IndexedDB 기록이 확인되면 지운다. 앱을 다시 열 때 남아 있으면 먼저 반영한다.
 */
const PREFIX = 'journal:';

interface Entry {
  title: string;
  body: string;
  at: number;
}

function ls(): Storage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function journalWrite(noteId: string, title: string, body: string): void {
  try {
    ls()?.setItem(PREFIX + noteId, JSON.stringify({ title, body, at: Date.now() } satisfies Entry));
  } catch {
    /* 용량 초과 등: IndexedDB 저장만으로 진행 */
  }
}

export function journalClear(noteId: string, title: string, body: string): void {
  const s = ls();
  const raw = s?.getItem(PREFIX + noteId);
  if (!raw) return;
  try {
    const e = JSON.parse(raw) as Entry;
    // 그사이 더 새로운 입력이 적혔으면 남겨 둔다
    if (e.title === title && e.body === body) s!.removeItem(PREFIX + noteId);
  } catch {
    s!.removeItem(PREFIX + noteId);
  }
}

/** 앱 시작 시 기록이 끝나지 않은 입력을 반영한다 */
export async function journalReplay(store: Store): Promise<number> {
  const s = ls();
  if (!s) return 0;
  let applied = 0;
  const keys: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k?.startsWith(PREFIX)) keys.push(k);
  }
  for (const k of keys) {
    const id = k.slice(PREFIX.length);
    try {
      const e = JSON.parse(s.getItem(k) ?? '') as Entry;
      const note = await store.getNote(id);
      if (note && (note.title !== e.title || note.body !== e.body)) {
        await store.saveContent(id, { title: e.title, body: e.body });
        applied++;
      }
    } catch {
      /* 손상된 항목은 버린다 */
    }
    s.removeItem(k);
  }
  return applied;
}
