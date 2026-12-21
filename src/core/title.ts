/** 화면에 보이는 제목: 입력한 제목 → 본문 첫 줄 → '제목 없음' */
export function displayTitle(title: string, body: string): string {
  const t = title.trim();
  if (t) return t;
  const first = body.split('\n').find((l) => l.trim() !== '');
  if (first) return first.trim().slice(0, 80);
  return '제목 없음';
}

export function preview(title: string, body: string): string {
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  // 제목이 비어 첫 줄을 제목으로 쓴 경우 미리보기는 그다음 줄부터
  const rest = title.trim() ? lines : lines.slice(1);
  return rest.join(' ').slice(0, 120);
}

const FORBIDDEN = /[\\/:*?"<>|\u0000-\u001f]/g;

/** 파일 시스템에 안전한 이름 (확장자 제외) */
export function safeFileBase(name: string): string {
  let s = name.replace(FORBIDDEN, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!s) s = '제목 없음';
  return [...s].slice(0, 80).join('');
}

/** 같은 폴더에 같은 이름이 있으면 (2), (3)… 을 붙인다 */
export function dedupeName(base: string, ext: string, taken: Set<string>): string {
  let candidate = base + ext;
  for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = `${base} (${i})${ext}`;
  return candidate;
}

export function noteFileName(title: string, body: string): string {
  return safeFileBase(displayTitle(title, body)) + '.txt';
}
