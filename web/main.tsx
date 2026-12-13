import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './styles/global.css';

/*
 * KR 的行数上限**不再**是全局 CSS 变量了：卡面按行数预算把 m 行分给各条 KR，
 * 每条分到的行数不一样，所以上限是逐条 KR 的内联样式（见 OKRCard.tsx 的
 * clampStyle）。这里只剩挂载。
 */

const el = document.getElementById('root');
if (!el) throw new Error('#root not found');

createRoot(el).render(
  <StrictMode>
    <App />
  </StrictMode>
);