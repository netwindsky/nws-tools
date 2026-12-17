// background.js - Service Worker for NWS Tools
// 处理Chrome扩展的后台任务

// Service worker 无 window：用 importScripts + chrome.runtime.getURL 加载
// i18n catalog 与 I18nService（相对 URL 在 SW 中不可靠，统一 getURL）。
// 顶层执行一次。I18nService 脚本加载后会自动 init()（读 chrome.storage.sync
// 的 uiLanguage），这里再显式 await init() 以确保菜单创建前语言已就绪。
// 注：importScripts 是 SW 全局函数，但本项目 .eslintrc.json 未声明它且本次
// 任务禁止修改配置，故经 self 引用（self === globalThis === SW 全局）。
self.importScripts(
    chrome.runtime.getURL('js/i18n/catalog.js'),
    chrome.runtime.getURL('js/services/i18n/I18nService.js')
);

// SW 中无 window，统一经 globalThis 访问全局；未定义时兜底为 null。
const getI18nService = () => (typeof globalThis !== 'undefined' && globalThis.I18nService) || null;

// 菜单标题统一走 I18nService.t(key, null, 中文兜底)。
// 若 I18nService 不可用（importScripts 失败/脚本异常），直接返回中文兜底，
// 保证菜单在极端情况下仍可创建。
const t = (key, fallback) => {
    const i18n = getI18nService();
    if (i18n && typeof i18n.t === 'function') {
        try {
            return i18n.t(key, null, fallback);
        } catch (error) {
            return fallback;
        }
    }
    return fallback;
};

// 创建右键菜单
// 先清空旧菜单（扩展更新/重载后可能残留已失效或已移除的条目），再重建。
// id / contexts / 顺序与历史实现保持一致；标题经 i18n 解析。
const createContextMenus = () => {
    chrome.contextMenus.removeAll(() => {
        // 主菜单
        chrome.contextMenus.create({
            id: 'nwsTools',
            title: 'NWS Tools',
            contexts: ['all']
        });

        // 打开原生侧边栏
        chrome.contextMenus.create({
            id: 'openSidePanel',
            parentId: 'nwsTools',
            title: t('menu_open_side_panel', '打开侧边栏'),
            contexts: ['all']
        });

        // 元素高亮相关动作（由 ElementHighlighterModule 处理）
        chrome.contextMenus.create({
            id: 'saveAsMD',
            parentId: 'nwsTools',
            title: t('menu_save_as_markdown', '保存为 Markdown'),
            contexts: ['all']
        });

        chrome.contextMenus.create({
            id: 'convertToVue',
            parentId: 'nwsTools',
            title: t('menu_convert_to_vue', '转换为 Vue 组件'),
            contexts: ['all']
        });

        chrome.contextMenus.create({
            id: 'copySelector',
            parentId: 'nwsTools',
            title: t('menu_copy_selector', '复制选择器'),
            contexts: ['all']
        });

        chrome.contextMenus.create({
            id: 'copyStyle',
            parentId: 'nwsTools',
            title: t('menu_copy_style', '复制样式'),
            contexts: ['all']
        });

        // 图标右键菜单：打开选项页
        chrome.contextMenus.create({
            id: "openOptions",
            title: t('menu_options', "选项"),
            contexts: ["action"]
        });
    });
};

// 初始化 i18n 并重建菜单。init() 失败也必须创建菜单（用 try/finally），
// 此时 I18nService.t 会回退到 chrome.i18n.getMessage 或中文兜底。
const initI18nAndCreateMenus = async () => {
    try {
        const i18n = getI18nService();
        if (i18n && typeof i18n.init === 'function') {
            await i18n.init();
        }
    } catch (error) {
        console.warn('[Background] I18nService.init() 失败，使用兜底语言创建菜单:', error);
    } finally {
        createContextMenus();
    }
};

chrome.runtime.onInstalled.addListener(() => {
    initI18nAndCreateMenus();
});

chrome.runtime.onStartup.addListener(() => {
    initI18nAndCreateMenus();
});

// 语言切换（chrome.storage.sync 的 uiLanguage 变化）时同步语言并重建菜单，
// 使菜单标题与 UI 语言保持一致。
chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync' || !changes || !Object.prototype.hasOwnProperty.call(changes, 'uiLanguage')) {
        return;
    }
    const change = changes.uiLanguage;
    const newValue = change && Object.prototype.hasOwnProperty.call(change, 'newValue')
        ? change.newValue
        : 'auto';
    const i18n = getI18nService();
    if (i18n && typeof i18n.setLanguage === 'function') {
        try {
            i18n.setLanguage(newValue);
        } catch (error) {
            console.warn('[Background] setLanguage 失败:', error);
        }
    }
    createContextMenus();
});

// ===== 源导入（Hermes /api/sources/import）=====
// token 从 chrome.storage.local 读取，仅存在于本函数作用域；任何日志都不得包含 token。
// 归一化：去除零宽字符与首尾空白，防止复制粘贴引入不可见字符导致 token 被拒。
// 成功返回 { ok:true, status, body, diag }；HTTP 错误返回 { ok:false, status, body, diag }；
// 缺 token 返回 { ok:false, error, diag }；网络异常由调用方捕获为 { ok:false, error }。
// diag 只含请求 URL 与 token 长度/是否携带/认证方式 id，绝不含 token 明文、片段或哈希。
// 认证契约：服务端契约只接受 `Authorization: Bearer`；其余 header 形式在服务端
// `_bearer_token()` 处被判为无令牌，故不再协商，只发一次请求。
const importHermesSource = async (payload) => {
    const stored = await chrome.storage.local.get(['hermesBaseUrl', 'hermesToken']);
    const baseUrl = String(stored.hermesBaseUrl || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().replace(/\/+$/, '') || 'http://127.0.0.1:9001';
    const token = String(stored.hermesToken || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    const requestUrl = baseUrl + '/api/sources/import';
    const diag = { url: requestUrl, tokenLength: token.length, hasToken: !!token, authScheme: null, authTried: [] };
    if (!token) {
        return { ok: false, error: '缺少访问 Token，请先在扩展选项页的「抓取源设置 → Hermes 连接」中保存 Token', diag: diag };
    }
    diag.authScheme = 'bearer';
    diag.authTried.push('bearer');

    const TIMEOUT_MS = 10000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response;
    try {
        response = await fetch(requestUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
            body: JSON.stringify(payload || {}),
            signal: controller.signal
        });
    } catch (error) {
        // 超时/网络异常按网络失败处理
        return { ok: false, error: '网络错误或请求超时', diag: diag };
    } finally {
        clearTimeout(timer);
    }
    let body = null;
    const text = await response.text();
    if (text) {
        try {
            body = JSON.parse(text);
        } catch (error) {
            body = { error: text.slice(0, 500) };
        }
    }
    return response.ok
        ? { ok: true, status: response.status, body: body, diag: diag }
        : { ok: false, status: response.status, body: body, diag: diag };
};

// ===== AI 辅助对话（OpenAI 兼容 /chat/completions 代理）=====
// 侧边栏/扩展页无 host_permissions（仅 optional_host_permissions），无法直连
// 外部 API，统一经 background 代理。约束：apikey、prompt 正文、响应正文
// 不得出现在任何日志中；错误 message 只含状态/截断文本或固定描述。
const AI_CHAT_TIMEOUT_MS = 60000;
const AI_ERROR_BODY_MAX = 300;

const aiChat = async (payload) => {
    const { url, apikey, modelname, messages, temperature, maxTokens } = payload || {};

    let endpoint;
    try {
        endpoint = new URL(String(url || ''));
    } catch (error) {
        return { ok: false, error: { code: 'E_CONFIG', message: 'API URL 无法解析' } };
    }
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
        return { ok: false, error: { code: 'E_CONFIG', message: 'API URL 协议必须为 http 或 https' } };
    }

    const headers = { 'Content-Type': 'application/json' };
    if (apikey) {
        headers.Authorization = 'Bearer ' + apikey;
    }

    let response;
    try {
        response = await fetch(endpoint.href, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: modelname,
                messages: Array.isArray(messages) ? messages : [],
                temperature: Number.isFinite(temperature) ? temperature : 0.2,
                max_tokens: Number.isFinite(maxTokens) ? maxTokens : 1200
            }),
            signal: AbortSignal.timeout(AI_CHAT_TIMEOUT_MS)
        });
    } catch (error) {
        const name = error && error.name;
        // AbortSignal.timeout 超时抛 TimeoutError；主动 abort 抛 AbortError
        if (name === 'TimeoutError' || name === 'AbortError') {
            return { ok: false, error: { code: 'E_TIMEOUT', message: '请求超时（60 秒）' } };
        }
        if (error instanceof TypeError) {
            return { ok: false, error: { code: 'E_NETWORK', message: '网络错误，无法连接 API 地址' } };
        }
        return { ok: false, error: { code: 'E_UNKNOWN', message: String((error && error.message) || error) } };
    }

    if (!response.ok) {
        let bodyText = '';
        try {
            bodyText = await response.text();
        } catch (error) {
            bodyText = '';
        }
        return {
            ok: false,
            error: { code: 'E_HTTP', status: response.status, message: bodyText.slice(0, AI_ERROR_BODY_MAX) }
        };
    }

    let data = null;
    try {
        data = await response.json();
    } catch (error) {
        return { ok: false, error: { code: 'E_PARSE', message: '响应不是合法 JSON' } };
    }
    const content = data && Array.isArray(data.choices) && data.choices[0] &&
        data.choices[0].message && data.choices[0].message.content;
    if (typeof content !== 'string' || !content) {
        return { ok: false, error: { code: 'E_PARSE', message: '响应缺少 choices[0].message.content' } };
    }
    return { ok: true, content };
};

// ===== 通用 GET 抓取代理（跨源子页 HTML）=====
// 扩展页无 host_permissions（仅 optional_host_permissions），跨源抓取统一经
// background 代理。约束：响应 HTML 与 cookie 不得出现在任何日志中；错误
// message 只含状态/截断正文或固定描述。
const FETCH_PAGE_TIMEOUT_MS = 8000;
const FETCH_PAGE_TIMEOUT_MAX = 20000;
const FETCH_PAGE_BODY_MAX = 300;

const fetchPageHtml = async (payload) => {
    const { url, timeoutMs } = payload || {};

    let endpoint;
    try {
        endpoint = new URL(String(url || ''));
    } catch (error) {
        return { ok: false, error: { code: 'E_CONFIG', message: 'URL 缺失或无法解析' } };
    }
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
        return { ok: false, error: { code: 'E_CONFIG', message: 'URL 协议必须为 http 或 https' } };
    }

    // timeoutMs 可选：默认 8000，上限 20000（越界钳制）；非法值直接报 E_CONFIG
    let timeout = FETCH_PAGE_TIMEOUT_MS;
    if (timeoutMs !== undefined && timeoutMs !== null) {
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            return { ok: false, error: { code: 'E_CONFIG', message: 'timeoutMs 必须为正数' } };
        }
        timeout = Math.min(timeoutMs, FETCH_PAGE_TIMEOUT_MAX);
    }

    // fetch 前先确认已授予该 origin 的 host 权限，未授予则不发起请求
    const originPattern = endpoint.origin + '/*';
    let granted;
    try {
        granted = await chrome.permissions.contains({ origins: [originPattern] });
    } catch (error) {
        return { ok: false, error: { code: 'E_UNKNOWN', message: String((error && error.message) || error) } };
    }
    if (!granted) {
        return { ok: false, error: { code: 'E_PERMISSION', message: '缺少该网站访问权限，请在扩展页面重新触发操作并授权' } };
    }

    let response;
    try {
        response = await fetch(endpoint.href, {
            method: 'GET',
            credentials: 'include',
            redirect: 'follow',
            signal: AbortSignal.timeout(timeout),
            headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
        });
    } catch (error) {
        const name = error && error.name;
        // AbortSignal.timeout 超时抛 TimeoutError；主动 abort 抛 AbortError
        if (name === 'TimeoutError' || name === 'AbortError') {
            return { ok: false, error: { code: 'E_TIMEOUT', message: '请求超时（' + timeout + ' ms）' } };
        }
        if (error instanceof TypeError) {
            return { ok: false, error: { code: 'E_NETWORK', message: '网络错误，无法连接目标地址' } };
        }
        return { ok: false, error: { code: 'E_UNKNOWN', message: String((error && error.message) || error) } };
    }

    if (!response.ok) {
        let bodyText = '';
        try {
            bodyText = await response.text();
        } catch (error) {
            bodyText = '';
        }
        return {
            ok: false,
            error: { code: 'E_HTTP', message: 'HTTP 状态 ' + response.status + '：' + bodyText.slice(0, FETCH_PAGE_BODY_MAX) }
        };
    }

    let html = '';
    try {
        html = await response.text();
    } catch (error) {
        return { ok: false, error: { code: 'E_UNKNOWN', message: String((error && error.message) || error) } };
    }
    if (!html) {
        return { ok: false, error: { code: 'E_EMPTY', message: '响应正文为空' } };
    }
    // finalUrl 为重定向后的最终 URL，调用方用它做相对链接绝对化的 base
    return { ok: true, status: response.status, finalUrl: response.url, html };
};

// 处理来自content script的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // aiChat 的 payload 含 apikey 与 prompt 正文，禁止整体打印
    console.log('[Background] 收到消息:', request && request.action === 'aiChat' ? { action: 'aiChat' } : request);
    
    if (request.action === 'download') {
        // 处理下载请求
        chrome.downloads.download(request.options)
            .then(downloadId => {
                sendResponse({ success: true, downloadId });
            })
            .catch(error => {
                console.error('[Background] 下载失败:', error);
                sendResponse({ success: false, error: error.message });
            });
        return true; // 保持消息通道开放以支持异步响应
    }
    
    // 处理功能执行请求（popup 转发）与原生侧边面板
    if (request.action === 'openSidePanel') {
        // view=builder 时面板切到「添加源」视图；默认 summary
        const view = request.view === 'builder' ? 'builder' : 'summary';
        chrome.storage.local.set({ nwsPendingPanelView: view });
        // 打开原生侧边面板
        if (sender.tab) {
            chrome.sidePanel.open({ windowId: sender.tab.windowId })
                .then(() => {
                    if (view === 'builder') {
                        chrome.runtime.sendMessage({ type: 'nwsOpenSourceBuilder' });
                    }
                    sendResponse({ success: true });
                })
                .catch(error => {
                    console.error('[Background] 打开 Side Panel 失败:', error);
                    sendResponse({ success: false, error: error.message });
                });
        } else {
            sendResponse({ success: false, error: '无法获取标签页信息' });
        }
        return true;
    }

    // 源导入：真实请求 Hermes /api/sources/import（token 走 storage，不打日志）
    if (request.action === 'hermesImportSource') {
        importHermesSource(request.payload)
            .then((result) => sendResponse(result))
            .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error || '请求失败') }));
        return true; // 保持消息通道开放以支持异步响应
    }

    // AI 辅助：代理 OpenAI 兼容 /chat/completions（apikey 不打日志，仅异步响应一次）
    if (request.action === 'aiChat') {
        aiChat(request.payload)
            .then((result) => sendResponse(result))
            .catch((error) => sendResponse({ ok: false, error: { code: 'E_UNKNOWN', message: String((error && error.message) || error || '请求失败') } }));
        return true; // 保持消息通道开放以支持异步响应
    }

    // 通用 GET 抓取代理（payload 仅含 url/timeoutMs，不打日志正文）
    if (request.action === 'fetchPageHtml') {
        fetchPageHtml(request.payload)
            .then((result) => sendResponse(result))
            .catch((error) => sendResponse({ ok: false, error: { code: 'E_UNKNOWN', message: String((error && error.message) || error || '请求失败') } }));
        return true; // 保持消息通道开放以支持异步响应
    }

    if (request.action === 'openOptionsPage') {
        chrome.runtime.openOptionsPage(() => {
            if (chrome.runtime.lastError) {
                console.warn('[Background] 打开设置页面失败:', chrome.runtime.lastError.message);
            }
        });
        sendResponse({ success: true });
        return false; // 同步响应，无需保持通道
    }
    
    // 处理配置变化通知
    if (request.action === 'notifyConfigChange') {
        // 从 content script 转发配置变化通知到所有标签页
        chrome.tabs.query({}, (tabs) => {
            tabs.forEach(tab => {
                chrome.tabs.sendMessage(tab.id, {
                    type: 'configChanged',
                    key: request.key,
                    value: request.value
                }).catch(() => {
                    // 忽略不支持消息的标签页
                });
            });
        });
        sendResponse({ success: true });
        return true;
    }
    
    // 处理转发到 Side Panel 的消息
    if (request.action === 'forwardToSidePanel') {
        console.log('[Background] 收到转发到 Side Panel 的请求:', request.data);
        
        const message = request.data;
        
        // 方法1: 保存到 storage，让 Side Panel 主动读取
        chrome.storage.local.set({
            'nws_pending_summary': {
                message: message,
                timestamp: Date.now()
            }
        }).then(() => {
            console.log('[Background] 消息已保存到 storage');
        }).catch(err => {
            console.log('[Background] 保存到 storage 失败:', err);
        });
        
        // 方法2: 通过 tabs.query 查找 Side Panel 标签页
        chrome.tabs.query({}, (tabs) => {
            let sent = false;
            tabs.forEach(tab => {
                if (tab.url && tab.url.includes('control-panel.html')) {
                    console.log('[Background] 找到 Side Panel 标签页，发送消息');
                    chrome.tabs.sendMessage(tab.id, message).then(() => {
                        console.log('[Background] 消息已发送到 Side Panel (tabs)');
                        sent = true;
                    }).catch((err) => {
                        console.log('[Background] 发送到 Side Panel 失败:', err);
                    });
                }
            });
            
            // 如果没有通过 tabs 发送成功，尝试通过 runtime 发送
            if (!sent) {
                console.log('[Background] 尝试通过 runtime 发送消息');
                chrome.runtime.sendMessage(message).then(() => {
                    console.log('[Background] 消息已发送到 Side Panel (runtime)');
                }).catch(() => {});
            }
        });
        
        sendResponse({ success: true });
        return true;
    }
    
    if (request.type === 'pageSummary') {
        console.log('[Background] 收到页面摘要，准备转发到 Side Panel');
        
        // 转发页面摘要到 Side Panel
        chrome.tabs.query({}, (tabs) => {
            let sent = false;
            tabs.forEach(tab => {
                if (tab.url && tab.url.includes('control-panel.html')) {
                    console.log('[Background] 找到 Side Panel 标签页，发送消息');
                    chrome.tabs.sendMessage(tab.id, {
                        type: 'pageSummary',
                        summary: request.summary
                    }).then(() => {
                        console.log('[Background] 消息已发送到 Side Panel (tabs)');
                        sent = true;
                    }).catch((err) => {
                        console.log('[Background] 发送到 Side Panel 失败:', err);
                    });
                }
            });
            
            // 如果没有通过 tabs 发送成功，尝试通过 runtime 发送
            if (!sent) {
                console.log('[Background] 尝试通过 runtime 发送消息');
                chrome.runtime.sendMessage(request).then(() => {
                    console.log('[Background] 消息已发送到 Side Panel (runtime)');
                }).catch(() => {});
            }
        });
        
        sendResponse({ success: true });
        return true;
    }
});

// 处理右键菜单点击事件
chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === "openSidePanel") {
        if (tab && tab.windowId) {
            chrome.sidePanel.open({ windowId: tab.windowId }).catch(error => {
                console.warn('[Background] 打开侧边栏失败:', error);
            });
        }
    } else if (info.menuItemId === "openOptions") {
        chrome.runtime.openOptionsPage();
    } else {
        // 向当前标签页发送消息
        chrome.tabs.sendMessage(tab.id, {
            action: info.menuItemId,
            data: {
                frameId: info.frameId
            }
        }).catch(error => {
            console.warn('[Background] 发送菜单消息失败:', error);
        });
    }
});
