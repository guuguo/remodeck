# RemoDeck Web Bridge（Chrome 扩展 & 油猴脚本）

将本机已登录的 **Gemini 网页版**、**Google AI Studio** 与 **ChatGPT 网页版** 接入本地 RemoDeck 控制台，统一收发、附带本地项目只读上下文，并支持一键交接给本地 CLI Agent 落地执行。

## 安全边界
- 仅通过 `127.0.0.1` 回环通道与本地 RemoDeck 通信（带配对密钥）。
- **不申请 `cookies` 权限**，不抓取任何登录 Cookie 或密码。
- 遇到登录失效、频率限制或人机验证（CAPTCHA / Turnstile）时立即停止并提示用户手动处理，绝不尝试自动绕过。

## 两种安装方式（任选其一）

### 方式 A：油猴脚本（免开发者模式，1 秒安装）
1. 确保浏览器已安装 **Tampermonkey** 或 **Violentmonkey**。
2. 在 RemoDeck 控制台打开 **设置 → 扩展与桥接**，点击 **一键安装油猴脚本 (.user.js)** 即可完成安装与自动配对（无需手动贴密钥）。
3. 保持 `gemini.google.com`、`aistudio.google.com` 或 `chatgpt.com` 已登录打开，即可在 RemoDeck 中新建会话使用。

### 方式 B：Chrome / Edge 扩展（支持后台自动开标签页 + 一键配对）
1. 在 RemoDeck 弹窗点击 **打开扩展目录**（或使用 `npm run ext:pack` 打出商店发布包 `dist/remodeck-web-bridge-v*.zip`）。
2. 在 `chrome://extensions/` 开启开发者模式并拖入该目录加载。
3. 回到 RemoDeck 弹窗点击 **一键连接已装扩展**，自动完成端口与密钥配对（无需手动复制粘贴）。
