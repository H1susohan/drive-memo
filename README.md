# 메모장 (Google Drive 동기화)

오프라인에서 먼저 쓰고, 연결되면 본인 Google Drive의 `메모장` 폴더와 동기화하는 메모장.
기획서: 프로젝트 공유 폴더 `기획서/드라이브_메모장_기획서_v0.3.md`

- 웹(PC): Vite + Preact + TypeScript, IndexedDB, 서비스 워커(PWA)
- 안드로이드: 같은 웹앱을 Capacitor로 감싼 APK (`android/`)

## 개발
```bash
npm ci
npm test            # 동기화 규칙 테스트 (메모리 Drive)
npm run dev
node tools/mock-drive-server.mjs   # 브라우저 e2e용 Drive 흉내 서버
```

## 설정 (GitHub 저장소 Variables)
`GOOGLE_CLIENT_ID`, `GOOGLE_API_KEY`(Picker), `GOOGLE_APP_ID`(프로젝트 번호) → Pages 빌드에 들어갑니다.

## APK 빌드
```bash
npm run build && npx cap sync android   # Node 24 필요
cd android && ./gradlew assembleRelease # 서명: MEMO_KEYSTORE + MEMO_KEYSTORE_PASSWORD(또는 _FILE) 환경 변수
```
