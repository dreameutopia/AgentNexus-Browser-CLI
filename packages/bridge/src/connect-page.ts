import { LOGO_DATA_URI } from './assets/logo.js';

/**
 * `/connect` 页面：视觉与插件侧边栏保持一致（浅色 + 主色渐变 #667eea → #764ba2）。
 * 核心职责不变：向插件暴露 `window.getRelayPort()`，供插件内容脚本嗅探后自动切换端口。
 */
export function renderConnectPage(port: number): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AgentNexus · 连接浏览器插件</title>
<style>
  :root {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
    line-height: 1.6;
    --primary-gradient: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
    --primary-color: #667eea;
    --secondary-color: #764ba2;
    --success-color: #10b981;
    --bg-secondary: #f8fafc;
    --bg-card: #ffffff;
    --text-primary: #1e293b;
    --text-secondary: #64748b;
    --text-tertiary: #94a3b8;
    --border-primary: #e2e8f0;
    --shadow-sm: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    --shadow-md: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1);
    --shadow-xl: 0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1);
    --radius-md: 0.5rem;
    --radius-lg: 0.75rem;
    --radius-xl: 1rem;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    color: var(--text-primary);
    background:
      radial-gradient(900px 420px at 12% -10%, rgba(102, 126, 234, 0.16), transparent 62%),
      radial-gradient(760px 400px at 100% 108%, rgba(118, 75, 162, 0.14), transparent 60%),
      var(--bg-secondary);
    -webkit-font-smoothing: antialiased;
  }
  .card {
    width: 100%;
    max-width: 520px;
    background: var(--bg-card);
    border: 1px solid var(--border-primary);
    border-radius: 20px;
    box-shadow: var(--shadow-xl);
    padding: 32px 32px 26px;
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .brand-logo {
    width: 44px; height: 44px; border-radius: 12px;
    box-shadow: var(--shadow-md); background: #fff; object-fit: contain;
  }
  .brand-name { font-size: 17px; font-weight: 650; letter-spacing: 0.2px; }
  .brand-sub { font-size: 12px; color: var(--text-tertiary); margin-top: 1px; }
  .status {
    margin-left: auto; display: inline-flex; align-items: center; gap: 6px;
    font-size: 12px; font-weight: 600; color: #047857;
    background: #ecfdf5; border: 1px solid #a7f3d0;
    padding: 5px 10px; border-radius: 999px;
  }
  .dot {
    width: 7px; height: 7px; border-radius: 50%;
    background: var(--success-color); box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.16);
  }
  h1 { font-size: 22px; line-height: 1.35; font-weight: 700; margin: 26px 0 8px; }
  .lead { font-size: 14px; color: var(--text-secondary); }
  .port-box {
    margin: 20px 0 6px; padding: 16px 18px;
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-lg);
    background: linear-gradient(180deg, #fbfcff 0%, #f7f8fc 100%);
    display: flex; align-items: center; gap: 14px;
  }
  .port-label { font-size: 12px; color: var(--text-tertiary); }
  .port {
    font-size: 30px; font-weight: 750; letter-spacing: 1px; line-height: 1.1;
    background: var(--primary-gradient);
    -webkit-background-clip: text; background-clip: text; color: transparent;
    font-variant-numeric: tabular-nums;
  }
  .copy {
    margin-left: auto; cursor: pointer;
    font-size: 12px; font-weight: 600; color: var(--primary-color);
    background: #eef1ff; border: 1px solid #dfe4ff;
    padding: 7px 12px; border-radius: var(--radius-md);
    transition: background 150ms ease-in-out, transform 150ms ease-in-out;
  }
  .copy:hover { background: #e4e9ff; }
  .copy:active { transform: scale(0.97); }
  .steps { margin: 22px 0 0; display: grid; gap: 10px; }
  .step { display: flex; gap: 10px; align-items: flex-start; font-size: 13.5px; color: var(--text-secondary); }
  .step-index {
    flex: 0 0 auto; width: 20px; height: 20px; border-radius: 50%;
    display: grid; place-items: center; margin-top: 1px;
    font-size: 11px; font-weight: 700; color: #fff;
    background: var(--primary-gradient); box-shadow: var(--shadow-sm);
  }
  .step b { color: var(--text-primary); font-weight: 600; }
  .note {
    margin-top: 22px; padding: 12px 14px;
    background: #f8fafc; border: 1px dashed var(--border-primary);
    border-radius: var(--radius-md);
    font-size: 12.5px; color: var(--text-secondary);
  }
  .note code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px; color: var(--secondary-color);
    background: #f1f0fb; border-radius: 4px; padding: 1px 5px;
  }
  .footer {
    margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--border-primary);
    font-size: 12px; color: var(--text-tertiary); text-align: center;
  }
  @media (max-width: 480px) {
    .card { padding: 24px 20px 20px; border-radius: var(--radius-xl); }
    h1 { font-size: 19px; margin-top: 20px; }
    .port { font-size: 26px; }
  }
</style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <img class="brand-logo" src="${LOGO_DATA_URI}" alt="AgentNexus" />
      <div>
        <div class="brand-name">AgentNexus</div>
        <div class="brand-sub">Browser CLI · 本地中转</div>
      </div>
      <span class="status"><span class="dot"></span>已就绪</span>
    </div>

    <h1>连接浏览器插件</h1>
    <p class="lead">请保持本页打开几秒，插件会自动把中转地址切换到下面的端口。</p>

    <div class="port-box">
      <div>
        <div class="port-label">插件连接端口</div>
        <div class="port">${port}</div>
      </div>
      <button class="copy" id="copy" type="button">复制端口</button>
    </div>

    <div class="steps">
      <div class="step"><span class="step-index">1</span><span>保持本页标签页打开，不要立即关闭。</span></div>
      <div class="step"><span class="step-index">2</span><span>打开插件侧边栏，确认连接状态为 <b>已连接</b>。</span></div>
      <div class="step"><span class="step-index">3</span><span>回到终端执行 <b>anx status</b> 核对插件与工具数量。</span></div>
    </div>

    <div class="note">
      本页通过 <code>window.getRelayPort()</code> 向插件声明端口；服务只监听
      <code>127.0.0.1</code>，其他网页无法接入。若未自动连接，请在侧边栏点「重连」或刷新本页。
    </div>

    <div class="footer">AgentNexus Browse CLI</div>
  </main>

  <script>
    window.getRelayPort = function () { return ${port}; };
    (function () {
      var button = document.getElementById('copy');
      if (!button) return;
      button.addEventListener('click', function () {
        var text = '${port}';
        var done = function () {
          button.textContent = '已复制';
          setTimeout(function () { button.textContent = '复制端口'; }, 1600);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, function () {});
          return;
        }
        var input = document.createElement('textarea');
        input.value = text;
        document.body.appendChild(input);
        input.select();
        try { document.execCommand('copy'); done(); } catch (error) {}
        document.body.removeChild(input);
      });
    })();
  </script>
</body>
</html>`;
}
