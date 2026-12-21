/**
 * Drive appProperties는 키+값이 124바이트로 제한된다.
 * 제목·폴더 이름(앱 기준 이름)을 여러 키(t0, t1, …)로 나눠 저장한다.
 * 파일명은 사람이 Drive에서 알아보기 위한 참고용이고, 앱은 항상 이 값을 읽는다.
 */
export const APP_KEY = 'memoApp';
const MAX_CHUNKS = 8;
const CHUNK_BYTES = 118;
const enc = new TextEncoder();

export function chunkName(name: string, prefix: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const chunks: string[] = [];
  let cur = '';
  let curBytes = 0;
  for (const ch of name) {
    const b = enc.encode(ch).length;
    if (curBytes + b > CHUNK_BYTES) {
      chunks.push(cur);
      cur = '';
      curBytes = 0;
      if (chunks.length >= MAX_CHUNKS) break;
    }
    cur += ch;
    curBytes += b;
  }
  if (chunks.length < MAX_CHUNKS && cur) chunks.push(cur);
  for (let i = 0; i < MAX_CHUNKS; i++) out[`${prefix}${i}`] = i < chunks.length ? chunks[i] : null;
  out[`${prefix}n`] = String(chunks.length);
  return out;
}

export function readName(props: Record<string, string> | undefined, prefix: string): string | undefined {
  if (!props || props[`${prefix}n`] === undefined) return undefined;
  const n = Number(props[`${prefix}n`]) || 0;
  let s = '';
  for (let i = 0; i < n; i++) s += props[`${prefix}${i}`] ?? '';
  return s;
}

/** 생성 시에는 null 값을 빼고 보낸다 */
export function withoutNulls(p: Record<string, string | null>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) if (v !== null) out[k] = v;
  return out;
}
