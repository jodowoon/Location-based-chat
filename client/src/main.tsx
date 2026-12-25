import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import App from './App';
import './badge';
import './back';
import { reportError } from './errors';

// 휴대폰 자판이 올라오면 보이는 높이가 줄어든다. 그 높이에 앱을 맞춰 입력창이 자판에 가리지 않게 한다.
const vv = window.visualViewport;
if (vv) {
  const fit = () => {
    document.documentElement.style.setProperty('--app-h', `${vv.height}px`);
    if (vv.offsetTop) window.scrollTo(0, 0);
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}

/** 화면을 그리다 오류가 나면 하얀 화면 대신 다시 여는 길을 보여 준다 */
class Guard extends Component<{ children: ReactNode }, { broken: boolean }> {
  state = { broken: false };
  static getDerivedStateFromError() {
    return { broken: true };
  }
  componentDidCatch(e: unknown) {
    reportError(e);
  }
  render() {
    if (!this.state.broken) return this.props.children;
    return (
      <div className="app">
        <div className="splash broken" role="alert">
          <h2>화면을 보여 주지 못했어요</h2>
          <p>오류를 운영자에게 알렸어요. 다시 열면 이어서 쓸 수 있어요.</p>
          <button className="btn primary" onClick={() => location.reload()}>
            다시 열기
          </button>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Guard>
      <App />
    </Guard>
  </StrictMode>,
);
