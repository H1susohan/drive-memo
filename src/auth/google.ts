import { DriveError } from '../sync/drive';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export interface Config {
  clientId: string;
  apiKey: string; // Picker 전용
  appId: string; // Cloud 프로젝트 번호 (Picker 전용)
}

export function testToken(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem('cfg.testToken') : null;
  } catch {
    return null;
  }
}

export function readConfig(): Config {
  const env = import.meta.env;
  const ls = typeof localStorage !== 'undefined' ? localStorage : undefined;
  return {
    clientId: ls?.getItem('cfg.clientId') || env.VITE_GOOGLE_CLIENT_ID || '',
    apiKey: ls?.getItem('cfg.apiKey') || env.VITE_GOOGLE_API_KEY || '',
    appId: ls?.getItem('cfg.appId') || env.VITE_GOOGLE_APP_ID || ''
  };
}

/** 계정별 액세스 토큰 공급자. 웹과 안드로이드 구현이 이 형태를 따른다. */
export interface TokenProvider {
  /** 유효한 토큰. 없으면 DriveError('auth') */
  token(): Promise<string>;
  /** 사용자가 누른 버튼에서 호출: 로그인/권한 창을 띄운다 */
  connect(opts?: { switchAccount?: boolean; hint?: string }): Promise<string>;
  /** 사용자 동작(클릭) 중에 조용히 재발급을 시도 (웹) */
  trySilentRefresh?(): Promise<boolean>;
  /** 401을 받았을 때 현재 토큰을 버린다 */
  invalidate(): void;
  disconnect(): Promise<void>;
  /** 토큰이 충분히 남아 있는지 */
  readonly ready: boolean;
  /** 조용히 다시 받을 수 있는 계정 정보가 있는지 */
  readonly hint?: string;
  setHint?(email: string | null): void;
}

interface Cached {
  token: string;
  expiresAt: number;
}

const HINT_KEY = 'auth.hint';

declare global {
  interface Window {
    google?: any;
    gapi?: any;
  }
}

export function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) {
      const check = () => resolve();
      setTimeout(check, 0);
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new DriveError('network', `${src} 로드 실패`));
    document.head.appendChild(s);
  });
}

/**
 * 브라우저용 Google Identity Services 토큰 모델 (기획서 6장 'PC 웹 토큰 만료').
 * - 토큰과 만료 시각은 메모리에만 둔다. 기기에는 계정 힌트(이메일)만 남긴다.
 * - 만료 5분 전부터 '갱신 필요'. 다음 클릭에서 prompt='' + login_hint로 조용히 재발급한다.
 * - 팝업 차단·로그인 해제·창 닫기로 실패하면 그때 '다시 연결'을 보여 준다.
 */
export class WebTokenProvider implements TokenProvider {
  private client: any = null;
  private cached: Cached | null = null;
  private waiting: { resolve: (t: string) => void; reject: (e: unknown) => void } | null = null;
  readonly canSilent = true;

  constructor(private clientId: string) {}

  /** 만료까지 5분 넘게 남은 토큰이 있는지 */
  get ready() {
    return !!this.cached && this.cached.expiresAt - Date.now() > 5 * 60_000;
  }

  get hint(): string | undefined {
    try {
      return localStorage.getItem(HINT_KEY) ?? undefined;
    } catch {
      return undefined;
    }
  }

  setHint(email: string | null) {
    try {
      if (email) localStorage.setItem(HINT_KEY, email);
      else localStorage.removeItem(HINT_KEY);
    } catch {
      /* ignore */
    }
  }

  async token(): Promise<string> {
    // 갱신 필요 구간이어도 아직 유효하면 사용한다
    if (this.cached && this.cached.expiresAt - Date.now() > 30_000) return this.cached.token;
    throw new DriveError('auth', '토큰 갱신 필요');
  }

  /** Drive가 401을 주면 토큰을 버리고 다음 클릭에서 다시 받는다 */
  invalidate() {
    this.cached = null;
  }

  private async ensureClient() {
    if (!this.clientId) throw new DriveError('other', 'Google OAuth 클라이언트 ID가 설정되지 않았어요');
    if (this.client) return;
    await loadScript('https://accounts.google.com/gsi/client');
    this.client = window.google.accounts.oauth2.initTokenClient({
      client_id: this.clientId,
      scope: DRIVE_SCOPE,
      callback: (resp: any) => {
        const w = this.waiting;
        this.waiting = null;
        if (!w) return;
        if (resp.error) w.reject(new DriveError('auth', resp.error_description || resp.error));
        else {
          this.cached = { token: resp.access_token, expiresAt: Date.now() + Number(resp.expires_in) * 1000 };
          w.resolve(resp.access_token);
        }
      },
      error_callback: (err: any) => {
        const w = this.waiting;
        this.waiting = null;
        w?.reject(new DriveError('auth', err?.type || 'popup_failed'));
      }
    });
  }

  private request(prompt: string, hint?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.waiting?.reject(new DriveError('auth', 'superseded'));
      this.waiting = { resolve, reject };
      this.client.requestAccessToken({ prompt, ...(hint ? { login_hint: hint } : {}) });
    });
  }

  async connect(opts: { switchAccount?: boolean; hint?: string } = {}) {
    await this.ensureClient();
    return this.request(opts.switchAccount ? 'select_account' : '', opts.switchAccount ? undefined : (opts.hint ?? this.hint));
  }

  /** 클릭 같은 사용자 동작 안에서 호출해야 팝업이 막히지 않는다 */
  async trySilentRefresh(): Promise<boolean> {
    const hint = this.hint;
    if (!hint) return false;
    try {
      await this.ensureClient();
      await this.request('', hint);
      return true;
    } catch {
      return false;
    }
  }

  async disconnect() {
    const t = this.cached?.token;
    this.cached = null;
    this.setHint(null);
    try {
      if (t && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(t, () => undefined);
    } catch {
      /* ignore */
    }
  }
}

/** 개발·테스트용: 고정 토큰 (localStorage cfg.testToken) */
export class StaticTokenProvider implements TokenProvider {
  ready = true;
  hint = 'tester@example.com';
  constructor(private value: string) {}
  async token() {
    return this.value;
  }
  async connect() {
    return this.value;
  }
  invalidate() {}
  async disconnect() {}
}
