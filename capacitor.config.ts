import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.hydrogen.drivememo',
  appName: '메모장',
  webDir: 'dist',
  android: {
    // 실행 파일은 APK 안에 들어 있어 설치 직후 오프라인으로 열린다
    allowMixedContent: false
  }
};

export default config;
