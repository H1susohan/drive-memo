import { loadScript, type Config } from './google';

export interface PickedFile {
  id: string;
  name: string;
}

/**
 * Google Picker로 사용자의 Drive에서 텍스트 파일을 고른다.
 * drive.file 범위에서는 사용자가 고른 파일만 앱이 읽을 수 있다.
 */
export async function pickDriveTextFiles(token: string, cfg: Config): Promise<PickedFile[]> {
  await loadScript('https://apis.google.com/js/api.js');
  await new Promise<void>((resolve, reject) =>
    window.gapi.load('picker', { callback: () => resolve(), onerror: () => reject(new Error('Picker 로드 실패')) })
  );
  const g = window.google;
  return new Promise((resolve) => {
    const view = new g.picker.DocsView(g.picker.ViewId.DOCS).setMimeTypes('text/plain').setIncludeFolders(true).setSelectFolderEnabled(false);
    const builder = new g.picker.PickerBuilder()
      .addView(view)
      .enableFeature(g.picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(token)
      .setLocale('ko')
      .setTitle('가져올 메모 선택')
      .setCallback((data: any) => {
        const action = data[g.picker.Response.ACTION];
        if (action === g.picker.Action.PICKED) {
          resolve((data[g.picker.Response.DOCUMENTS] ?? []).map((d: any) => ({ id: d[g.picker.Document.ID], name: d[g.picker.Document.NAME] })));
        } else if (action === g.picker.Action.CANCEL) resolve([]);
      });
    if (cfg.apiKey) builder.setDeveloperKey(cfg.apiKey);
    if (cfg.appId) builder.setAppId(cfg.appId);
    builder.build().setVisible(true);
  });
}
