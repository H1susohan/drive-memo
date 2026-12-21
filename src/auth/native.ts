import { Capacitor, registerPlugin } from '@capacitor/core';
import { DriveError } from '../sync/drive';
import type { TokenProvider } from './google';

interface DriveAuthPlugin {
  authorize(opts: { interactive: boolean }): Promise<{ accessToken: string }>;
  clearToken(opts: { token: string }): Promise<void>;
}

const DriveAuth = registerPlugin<DriveAuthPlugin>('DriveAuth');
const HINT_KEY = 'auth.hint';

export const isNative = () => Capacitor.isNativePlatform();

/**
 * 안드로이드 토큰 (기획서 6장 '안드로이드 토큰').
 * Authorization API가 이미 허용한 범위의 토큰을 화면 없이 다시 주므로 클릭을 기다리지 않는다.
 * 조용한 재발급이 실패할 때만 '다시 연결'이 된다.
 */
export class NativeTokenProvider implements TokenProvider {
  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;

  get ready() {
    return !!this.cached && this.cached.expiresAt - Date.now() > 5 * 60_000;
  }

  get hint(): string | undefined {
    return localStorage.getItem(HINT_KEY) ?? undefined;
  }

  setHint(email: string | null) {
    if (email) localStorage.setItem(HINT_KEY, email);
    else localStorage.removeItem(HINT_KEY);
  }

  private async fetch(interactive: boolean): Promise<string> {
    try {
      const { accessToken } = await DriveAuth.authorize({ interactive });
      // Authorization API는 만료 시각을 주지 않는다. 보수적으로 50분으로 본다
      this.cached = { token: accessToken, expiresAt: Date.now() + 50 * 60_000 };
      return accessToken;
    } catch (e) {
      throw new DriveError('auth', e instanceof Error ? e.message : String(e));
    }
  }

  async token(): Promise<string> {
    if (this.ready) return this.cached!.token;
    if (!this.hint) throw new DriveError('auth', '연결되지 않았어요');
    this.inflight ??= this.fetch(false).finally(() => (this.inflight = null));
    return this.inflight;
  }

  connect(): Promise<string> {
    return this.fetch(true);
  }

  invalidate() {
    const t = this.cached?.token;
    this.cached = null;
    if (t) void DriveAuth.clearToken({ token: t });
  }

  async disconnect() {
    this.invalidate();
    this.setHint(null);
  }
}
