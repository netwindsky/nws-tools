# AGENTS.md

## 项目
Chrome MV3 扩展（`manifest.json`），无构建/打包/dev server：磁盘上的 `js/`、`html/`、`css/` 就是 Chrome 实际加载的代码。
- 本地验证：`chrome://extensions` → 开启开发者模式 → “加载已解压的扩展程序”，选择仓库根目录；改动后点“重新加载”，content script 改动还需刷新目标页面。
- 入口与加载顺序以 `manifest.json` 为唯一事实源。仓库没有 README；`docs/`、`EXTENSION_FINAL_STATUS.md` 是中文历史报告，文件清单可能过时。

## 命令
```bash
npm run lint       # eslint "js/**/*.js"
npm run typecheck  # tsc --noEmit
```
- 没有测试框架、测试脚本、CI、husky。验证 = 上述命令 + 手动加载扩展实测。
- `tsconfig.json` 设置 `checkJs: false`：typecheck 只校验 `types/globals.d.ts` 的环境声明，不检查 JS 逻辑，不能替代实测。
- `deploy-to-github.bat` / `quick-commit.bat` 会对 `main` 执行 `git add -A` 并直接推送；未获用户明确要求不要运行。

## 结构
- Service worker：`js/app/background/background.js`，用 `chrome.runtime.onMessage` 按字符串 action 分发。
- Content scripts：`manifest.json` 中 3 组 —— `<all_urls>` 主列表、civitai、aliyun。
- 页面：popup `html/popup.html`、options `html/options.html`、side panel `html/control-panel.html`。
- 无 ES module/bundler：IIFE + 全局命名空间。`js/modules-loader.js` 提供 `NWSModules.register/get`，模块自注册并挂到 `window.<Name>`；`js/main.js` 轮询等待模块后初始化。
- 新增 content script 必须手动加入 `manifest.json` 的 `content_scripts` `js` 数组；顺序敏感，沿用现有槽位：utils → modules-loader → core → services → features → `main.js` → toolsbar。
- 浏览器依赖不走 npm；`libs/` 中有 vendored 库（axios、jQuery、JSZip、marked、bootstrap），但当前只有 `marked` 由页面 `<script>` 引用、`JSZip` 通过 `chrome.runtime.getURL` 动态加载，其余未使用；新增页面可访问资源需登记到 `web_accessible_resources`。

## 约定与坑
- 新全局名必须同时加入 `.eslintrc.json` 的 `globals` 和 `types/globals.d.ts`，否则 `no-undef`（error）或 typecheck 失败。
- ESLint 为 `sourceType: "script"`：不要写 `import`/`export`。
- i18n 默认 `zh_CN`：新文案键同时写入 `_locales/zh_CN/messages.json` 和 `_locales/en/messages.json`；JS 用 `I18nService.t()`，HTML 用 `data-i18n*` 属性（`js/utils/ui-i18n.js` 自动替换）。新增/修改文案 key 必须同时写入两份 `_locales/*/messages.json`，并运行 `npm run i18n:build` 重新生成 `js/i18n/catalog.js`（该文件勿手改）；`npm run i18n:check` 校验 key 完整性。
- 功能模块继承 `js/modules/core/ModuleBase.js`，生命周期钩子 `onInitialize/onEnable/onDisable/onDestroy` 按需覆盖；功能包按 `js/modules/features/{feature}/` 的 Module/Service/View 拆分。
- 现状多数模块直接使用原生 DOM API；`js/utils/dom-helper.js` 只被部分模块以 `window.DOMHelper?.safeQuerySelector` 可选引用，不要假设所有调用都经过它。
- 注入 DOM 使用 `nws-` 前缀，CSS 选择器以 `.nws-*` 限定、不用裸标签选择器；主要根容器加 `all: initial`（通知容器、图片遮罩例外）。
- `.trae/rules/projectrules.md` 描述的是目标架构而非现状：`StorageService`、`shared/events` 事件总线、`css/components/` 尚未实现/为空；现有代码直接使用 `chrome.storage.local`，不要假设这些抽象已存在。
- 扩展版本以 `manifest.json` 为准（`1.5`；`package.json` 的 `1.0.0` 未同步）。
- 源码与根目录 `.bat` 均为 UTF-8（bat 内已含 `chcp 65001`）。
- UI 风格为 Warm Paper（暖纸）：`css/tokens.css` 是唯一令牌源（必须最先加载），`css/ui.css` 提供 `.nws-*` 共享原语；页面布局分别在 `css/popup.css`、`css/options.css`、`css/panel.css`。不要新增内联样式、重复令牌、emoji 或远程 CDN。
- MV3 扩展页面 CSP 禁止内联 <script> 与内联事件；popup 逻辑在 js/app/popup.js，其他扩展页面脚本也必须用 <script src> 外部加载。
- 侧边栏只使用 Chrome 原生 sidePanel（`html/control-panel.html`）；页内 `SidebarModule`/`SidebarView` 已从 manifest 移除且 `main.js` 不再注册，不要重新引入。