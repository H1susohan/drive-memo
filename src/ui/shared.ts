import { useEffect, useState } from 'preact/hooks';
import type { App } from '../app';
import { LOCAL_OWNER, type Folder, type Note, type RecoveryCopy, type SaveState } from '../core/types';
import type { SyncState } from '../sync/engine';

export interface Data {
  notes: Note[];
  folders: Folder[];
  folderMap: Map<string, Folder>;
  recovery: RecoveryCopy[];
}

export function useData(app: App): Data {
  const [data, setData] = useState<Data>({ notes: [], folders: [], folderMap: new Map(), recovery: [] });
  useEffect(() => {
    let alive = true;
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      await Promise.resolve();
      pending = false;
      const [notes, folders, recovery] = await Promise.all([app.store.allNotes(), app.store.allFolders(), app.store.listRecovery()]);
      if (alive) setData({ notes, folders, folderMap: new Map(folders.map((f) => [f.id, f])), recovery });
    };
    void load();
    const un = app.subscribe(load);
    return () => {
      alive = false;
      un();
    };
  }, [app]);
  return data;
}

export function useRerender(app: App) {
  const [, set] = useState(0);
  useEffect(() => app.subscribe(() => set((x) => x + 1)), [app]);
}

const fmt = new Intl.DateTimeFormat('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtYear = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'numeric', day: 'numeric' });

/** UTC로 저장한 시각을 현지 시각으로 표시 */
export function when(ms: number): string {
  const d = new Date(ms);
  return d.getFullYear() === new Date().getFullYear() ? fmt.format(d) : fmtYear.format(d);
}

export type StatusKind = 'saving' | 'pending' | 'done' | 'local' | 'auth' | 'quota' | 'conflict' | 'failed' | 'download';

export function noteStatus(n: Note, save: SaveState | undefined, sync: SyncState): { kind: StatusKind; text: string } {
  if (save === 'failed') return { kind: 'failed', text: '기기 저장 실패' };
  if (save === 'saving') return { kind: 'saving', text: '기기에 저장 중' };
  if (n.conflict) return { kind: 'conflict', text: '두 버전 확인' };
  if (n.downloadPending) return { kind: 'download', text: '다운로드 대기' };
  if (n.owner === LOCAL_OWNER) return { kind: 'local', text: '기기에 저장됨 · 이 기기 전용' };
  if (n.outside) return { kind: 'local', text: 'Drive에서 메모장 밖으로 옮겨짐' };
  const empty = !n.title.trim() && !n.body.trim() && !n.driveCreated;
  if (empty) return { kind: 'local', text: '기기에 저장됨' };
  const pending = n.rev > n.ackRev || !n.driveCreated;
  if (!pending) return { kind: 'done', text: 'Drive 저장 완료' };
  if (sync.problem === 'auth') return { kind: 'auth', text: '기기에 저장됨 · 다시 연결 필요' };
  // 토큰을 조용히 다시 받는 동안에도 '동기화 대기'를 유지한다
  if (sync.problem === 'quota') return { kind: 'quota', text: '기기에 저장됨 · Drive 공간 부족' };
  return { kind: 'pending', text: '기기에 저장됨 · 동기화 대기' };
}

/** 폴더 트리 순서(상위 → 하위)로 정렬하고 깊이를 붙인다 */
export function folderTree(folders: Folder[], includeTrashed = false): { folder: Folder; depth: number; label: string }[] {
  const out: { folder: Folder; depth: number; label: string }[] = [];
  const byParent = new Map<string | null, Folder[]>();
  const ids = new Set(folders.map((f) => f.id));
  for (const f of folders) {
    if (!includeTrashed && f.trashed) continue;
    const p = f.parentId && ids.has(f.parentId) ? f.parentId : null;
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p)!.push(f);
  }
  const walk = (p: string | null, depth: number) => {
    const kids = (byParent.get(p) ?? []).sort((a, b) => a.name.localeCompare(b.name, 'ko') || a.createdAt - b.createdAt);
    const seen = new Map<string, number>();
    for (const f of kids) {
      // 같은 위치에 같은 이름이 둘이면 나중에 만든 쪽 옆에 (2)를 덧붙여 표시한다 (저장된 이름은 그대로)
      const k = f.name.toLowerCase();
      const nth = (seen.get(k) ?? 0) + 1;
      seen.set(k, nth);
      out.push({ folder: f, depth, label: nth > 1 ? `${f.name} (${nth})` : f.name });
      if (depth < 50) walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
