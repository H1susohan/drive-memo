import { render } from 'preact';
import { App } from './app';
import { Main } from './ui/Main';
import './ui/styles.css';

App.start()
  .then((app) => {
    render(<Main app={app} />, document.getElementById('app')!);
  })
  .catch((e) => {
    document.getElementById('app')!.innerHTML =
      `<div class="boot error">기기 저장소를 열지 못했어요. 브라우저의 사이트 데이터 설정을 확인해 주세요.<br><small>${String(e)}</small></div>`;
  });
