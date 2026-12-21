import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Folder, Meta, Note, RecoveryCopy, ViewState } from './types';

interface MemoDB extends DBSchema {
  notes: { key: string; value: Note; indexes: { owner: string } };
  folders: { key: string; value: Folder; indexes: { owner: string } };
  recovery: { key: string; value: RecoveryCopy; indexes: { owner: string } };
  kv: { key: string; value: unknown };
}

export type DB = IDBPDatabase<MemoDB>;

export async function openMemoDB(name = 'drive-memo'): Promise<DB> {
  const db = await openDB<MemoDB>(name, 1, {
    upgrade(db) {
      db.createObjectStore('notes', { keyPath: 'id' }).createIndex('owner', 'owner');
      db.createObjectStore('folders', { keyPath: 'id' }).createIndex('owner', 'owner');
      db.createObjectStore('recovery', { keyPath: 'id' }).createIndex('owner', 'owner');
      db.createObjectStore('kv');
    }
  });
  // 브라우저가 저장소를 임의로 비우지 않도록 요청 (지원 시)
  try {
    await (navigator as Navigator | undefined)?.storage?.persist?.();
  } catch {
    /* ignore */
  }
  return db;
}

export function uid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export async function getMeta(db: DB): Promise<Meta> {
  let meta = (await db.get('kv', 'meta')) as Meta | undefined;
  if (!meta) {
    meta = { deviceId: uid(), deviceName: guessDeviceName(), accounts: {} };
    await db.put('kv', meta, 'meta');
  }
  return meta;
}

export async function putMeta(db: DB, meta: Meta): Promise<void> {
  await db.put('kv', meta, 'meta');
}

/** 마지막 화면·커서 위치. 종료 직전에도 남도록 동기식 저장소에 먼저 적는다 */
export async function getView(db: DB): Promise<ViewState | undefined> {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('view') : null;
    if (raw) return JSON.parse(raw) as ViewState;
  } catch {
    /* ignore */
  }
  return (await db.get('kv', 'view')) as ViewState | undefined;
}

export function putViewSync(view: ViewState): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem('view', JSON.stringify(view));
  } catch {
    /* ignore */
  }
}

export async function putView(db: DB, view: ViewState): Promise<void> {
  putViewSync(view);
  await db.put('kv', view, 'view');
}

function guessDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Android/i.test(ua)) return '안드로이드';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Mac/i.test(ua)) return 'Mac';
  return '이 기기';
}
