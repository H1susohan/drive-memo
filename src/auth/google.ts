import { DriveError } from '../sync/drive';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export interface Config {
  clientId: string;
  apiKey: string; // Picker 전용
  appId: string; // Cloud 프로젝트 번호 (Picker 전용)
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
  /** 사용자 동작(클릭) 중에 조용히 재발급을 시도할 수 있으면 시도 */
  trySilentRefresh?(): Promise<boolean>;
  disconnect(): Promise<void>;
  readonly ready: boolean;
}

interface Cached {
  token: string;
  expiresAt: number;
  hint?: string;
}

const CACHE_KEY = 'auth.token';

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
 * 브라우저용 Google Identity Services 토큰 모델.
 * 토큰(1시간)은 기기에 보관해 새로고침 후에도 다시 로그인하지 않게 하고,
 * 만료가 가까우면 다음 클릭 때 조용히 재발급한다(prompt=none). 실패하면 '다시 연결'을 표시한다.
 */
export class WebTokenProvider implements TokenProvider {
  private client: any = null;
  private cached: Cached | null = null;
  private waiting: { resolve: (t: string) => void; reject: (e: unknown) => void } | null = null;

  constructor(private clientId: string) {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) this.cached = JSON.parse(raw);
    } catch {
      this.cached = null;
    }
  }

  get ready() {
    return !!this.cached && this.cached.expiresAt - Date.now() > 60_000;
  }

  get hint() {
    return this.cached?.hint;
  }

  setHint(email: string) {
    if (this.cached) {
      this.cached.hint = email;
      localStorage.setItem(CACHE_KEY, JSON.stringify(this.cached));
    }
  }

  async token(): Promise<string> {
    if (this.ready) return this.cached!.token;
    throw new DriveError('auth', '로그인이 만료됐어요');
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
          this.cached = { token: resp.access_token, expiresAt: Date.now() + Number(resp.expires_in) * 1000, hint: this.cached?.hint };
          localStorage.setItem(CACHE_KEY, JSON.stringify(this.cached));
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
    return this.request(opts.switchAccount ? 'select_account' : '', opts.switchAccount ? undefined : (opts.hint ?? this.cached?.hint));
  }

  /** 클릭 같은 사용자 동작 안에서 호출해야 팝업이 막히지 않는다 */
  async trySilentRefresh(): Promise<boolean> {
    if (!this.cached?.hint) return false;
    try {
      await this.ensureClient();
      await this.request('none', this.cached.hint);
      return true;
    } catch {
      return false;
    }
  }

  async disconnect() {
    const t = this.cached?.token;
    this.cached = null;
    localStorage.removeItem(CACHE_KEY);
    try {
      if (t && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(t, () => undefined);
    } catch {
      /* ignore */
    }
  }
}
