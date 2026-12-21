/** 계정에 아직 연결되지 않은 기기 전용 데이터의 소유자 값 */
export const LOCAL_OWNER = 'local';

/** 마지막으로 Drive와 일치를 확인한 상태(3방향 비교의 기준점) */
export interface SyncBase {
  driveVersion: string;
  driveModifiedTime: string; // RFC3339, UTC
  name: string; // 메모 제목 또는 폴더 이름 (appProperties 기준)
  parentId: string | null; // 로컬 폴더 ID (null = 기본 폴더)
  trashed: boolean;
  md5?: string; // 메모 본문의 md5 (폴더는 없음)
  body?: string; // 메모 본문 (병합 판단용, 줄바꿈은 \n으로 정리한 값)
  fileName: string; // 마지막으로 확인한 Drive 파일명 (Drive 웹에서 이름을 바꿨는지 판단)
}

export interface Note {
  id: string; // 기기 내 고유 ID
  owner: string; // 계정 ID 또는 LOCAL_OWNER
  folderId: string | null; // null = 기본 폴더
  title: string; // 사용자가 입력한 제목 (비어 있으면 첫 줄 표시)
  body: string;
  createdAt: number; // UTC ms
  modifiedAt: number; // 사용자가 마지막으로 내용을 바꾼 시각 (UTC ms)
  trashed: boolean;
  trashedAt?: number;
  rev: number; // 현재 변경 번호
  ackRev: number; // Drive가 확인한 마지막 변경 번호
  driveId?: string; // Drive 파일 ID (미리 발급받아 기록)
  driveCreated?: boolean; // 생성 요청이 확인되었는지
  base?: SyncBase;
  /** 다운로드 대기: 본문을 아직 받지 못한 원격 메모 */
  downloadPending?: boolean;
  /** 양쪽 수정 충돌: 사용자가 선택하기 전까지 원격본을 보관 */
  conflict?: RemoteVersion;
  /** 편집 중인 글에 들어온 원격 변경 (사용자가 불러오기 전까지 보관) */
  pendingRemote?: RemoteVersion;
  /** 파일의 줄바꿈 방식. 업로드할 때 그대로 되돌린다 */
  eol?: '\n' | '\r\n';
  /** Drive에서 메모장 폴더 밖으로 옮겨진 메모 (앱 휴지통에 표시, 복원하면 원래 폴더로) */
  outside?: boolean;
  /** 가져오기로 만든 메모의 원본 파일 ID */
  importSrc?: string;
}

export interface Folder {
  id: string;
  owner: string;
  parentId: string | null; // null = 최상위
  name: string;
  createdAt: number;
  modifiedAt: number;
  trashed: boolean;
  trashedAt?: number;
  rev: number;
  ackRev: number;
  driveId?: string;
  driveCreated?: boolean;
  base?: SyncBase;
}

export interface RemoteVersion {
  fileName?: string;
  /** 편집 중 수신: 알림을 띄운 시점의 기기 제목·본문 (그 뒤로 사용자가 더 고쳤는지 판단) */
  localTitle?: string;
  localBody?: string;
  title: string;
  body: string;
  folderId: string | null;
  trashed: boolean;
  modifiedTime: string;
  driveVersion: string;
  md5?: string;
}

export type RecoveryReason =
  | 'conflict-local' // 충돌 해결 시 버린 기기본
  | 'conflict-remote' // 충돌 해결 시 버린 Drive본
  | 'deleted-edit' // 다른 쪽에서 삭제된 글의 수정본
  | 'replaced' // 원격본으로 교체되기 직전의 글
  | 'overwritten'; // 업로드 후 검증에서 다른 기기가 덮어쓴 것이 확인된 글

export interface RecoveryCopy {
  id: string;
  owner: string;
  noteId: string;
  title: string;
  body: string;
  folderPath: string;
  device: string;
  modifiedAt: number;
  createdAt: number;
  reason: RecoveryReason;
}

export type ViewState =
  | { kind: 'list'; folderId: string | null | 'all' | 'trash' | 'recovery'; scroll: number; query?: string }
  | { kind: 'edit'; noteId: string; cursor: number; scroll: number; from: { folderId: string | null | 'all'; scroll: number } };

export interface Account {
  id: string; // Drive permissionId
  email: string;
  rootDriveId?: string; // '메모장' 폴더 ID
  lastSyncAt?: number;
}

export interface Meta {
  deviceId: string;
  deviceName: string;
  currentAccount?: string;
  accounts: Record<string, Account>;
}

export type SaveState = 'saving' | 'saved' | 'failed';

/** auth-refresh: 토큰을 조용히 다시 받는 중(다음 클릭에서 시도). auth: 재발급 실패 → '다시 연결' */
export type SyncProblem = null | 'auth-refresh' | 'auth' | 'quota' | 'network' | 'error';

export type NoticeKind = 'title-conflict' | 'move-conflict' | 'folder-name-conflict' | 'folder-partial-restore' | 'cycle-cancelled' | 'reuploaded' | 'restored-to-default';

/** 자동으로 처리하고 알리기만 하는 일 (잠깐 보이는 알림) */
export interface Notice {
  id: string;
  kind: NoticeKind;
  text: string;
  targetId?: string;
  value?: string | null; // 되돌릴 때 쓸 값 (기기 제목, 원래 옮긴 폴더 등)
  action?: string; // 버튼 이름
}
