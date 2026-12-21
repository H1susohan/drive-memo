export const TITLE_MAX = 100;

/** 화면에 보이는 이름: 입력한 제목 → 본문의 처음 비어 있지 않은 줄 → '제목 없음' */
export function displayTitle(title: string, body: string): string {
  const t = title.trim();
  if (t) return t;
  const first = body.split('\n').find((l) => l.trim() !== '');
  if (first) return [...first.trim()].slice(0, 100).join('');
  return '제목 없음';
}

export function preview(title: string, body: string): string {
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  // 제목이 비어 첫 줄을 제목으로 쓴 경우 미리보기는 그다음 줄부터
  const rest = title.trim() ? lines : lines.slice(1);
  return rest.join(' ').slice(0, 120);
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function graphemes(s: string): string[] {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
  if (Seg) return Array.from(new Seg('ko', { granularity: 'grapheme' }).segment(s), (x) => x.segment);
  return [...s];
}

/**
 * 기획서 8장 파일명 규칙 (확장자 제외).
 * 금지 문자·제어 문자·줄바꿈·탭 → '_', 공백 정리, 끝 마침표 제거, 예약어 뒤 '_', 80자(글자 경계) 제한.
 */
export function safeFileBase(name: string): string {
  // eslint-disable-next-line no-control-regex
  let s = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
  s = s.replace(/ {2,}/g, ' ').trim().replace(/[. ]+$/, '').trim();
  if (!s) s = '제목 없음';
  if (RESERVED.test(s)) s += '_';
  const g = graphemes(s);
  if (g.length > 80) s = g.slice(0, 80).join('').replace(/[. ]+$/, '') || '제목 없음';
  return s;
}

/** 같은 폴더에 같은 이름이 있으면 ' (2)', ' (3)'… 을 확장자 앞에 붙인다 */
export function dedupeName(base: string, ext: string, taken: Set<string>): string {
  let candidate = base + ext;
  for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = `${base} (${i})${ext}`;
  return candidate;
}

export function noteFileBase(title: string, body: string): string {
  return safeFileBase(displayTitle(title, body));
}

export function noteFileName(title: string, body: string): string {
  return noteFileBase(title, body) + '.txt';
}

/** 파일명에서 확장자와 ' (n)' 꼬리표를 뗀 이름 (사용자가 Drive에서 이름을 바꿨는지 비교할 때 사용) */
export function stripFileName(name: string): string {
  return name.replace(/\.txt$/i, '').replace(/ \(\d+\)$/, '');
}
