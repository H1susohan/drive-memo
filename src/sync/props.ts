/**
 * Drive appProperties 구성 (기획서 6장)
 *   k   : memo | folder | root
 *   id  : 메모·폴더 고유 ID
 *   fv  : 저장 형식 버전
 *   t0~t3: 제목 또는 폴더 이름. 키+값 124바이트 제한 때문에 UTF-8 120바이트 이하로 글자 경계에서 나눈다.
 *   src : 가져온 메모의 원본 파일 ID
 * 파일명은 사람이 Drive에서 알아보기 위한 참고용이고, 앱은 이 값을 기준으로 읽는다.
 */
export const KIND_KEY = 'k';
export const FORMAT_VERSION = '1';
const MAX_CHUNKS = 4;
const CHUNK_BYTES = 120;
const enc = new TextEncoder();

export function chunkName(name: string): Record<string, string | null> {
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
  for (let i = 0; i < MAX_CHUNKS; i++) out[`t${i}`] = i < chunks.length ? chunks[i] : null;
  return out;
}

export function readName(props: Record<string, string> | undefined): string {
  if (!props) return '';
  let s = '';
  for (let i = 0; i < MAX_CHUNKS; i++) s += props[`t${i}`] ?? '';
  return s;
}

/** 생성 시에는 null 값을 빼고 보낸다 */
export function withoutNulls(p: Record<string, string | null>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) if (v !== null) out[k] = v;
  return out;
}

/** 4묶음에 담을 수 있는 만큼으로 자른 이름 */
export function storableName(name: string): string {
  return readName(withoutNulls(chunkName(name)));
}
