/**
 * control-panel.js — 侧边面板（页面分析工作台）
 *
 * 基于真实流式摘要管线：
 *   toolsbar/SummaryModule -> background(forwardToSidePanel) -> 本面板
 *   消息类型：pageSummary / pageSummaryStream
 *   兜底：chrome.storage.local 的 nws_pending_summary
 * 触发方式：向活动标签页发送 { type: 'requestSummary' }，由 toolsbar
 * 内的 SummaryModule.summarizePage() 完成实际生成。
 */
(function() {
    'use strict';

    // 缺少 chrome 扩展 API（本地调试）时安全退出
    const hasChrome = typeof chrome !== 'undefined' && chrome &&
        chrome.runtime && chrome.runtime.onMessage;
    if (!hasChrome) return;

    // ===== 状态 =====
    let isProcessing = false;
    let streamMessageId = null;
    let streamContent = '';
    let lastProcessedSummary = null;
    let lastProcessedTime = 0;

    const SUMMARY_DEDUP_MS = 5000;
    const PENDING_MAX_AGE_MS = 30000;

    // 请求发出后长时间无流式内容则判定失败
    const STREAM_TIMEOUT_MS = 60000;
    let streamTimer = null;

    // ===== i18n =====
    // 新增文案（未写入 locale 文件），保持中文默认，可按 key 扩展 en：
    // { key: 'panel_page_analysis_title', zh: '页面分析', en: 'Page Analysis' }
    // { key: 'panel_status_generating',   zh: '生成中',   en: 'Generating' }
    // { key: 'panel_status_done',         zh: '已完成',   en: 'Done' }
    // { key: 'panel_status_error',        zh: '出错',     en: 'Error' }
    // { key: 'panel_btn_copy',            zh: '复制',     en: 'Copy' }
    // { key: 'panel_btn_copy_done',       zh: '已复制',   en: 'Copied' }
    // { key: 'panel_btn_clear',           zh: '清空',     en: 'Clear' }
    // { key: 'panel_btn_resummarize',     zh: '重新总结', en: 'Summarize Again' }
    // { key: 'panel_settings_aria',       zh: '设置',     en: 'Settings' }
    // { key: 'panel_empty_title',         zh: '总结当前页面', en: 'Summarize This Page' }
    // { key: 'panel_empty_desc',          zh: '将当前页面内容发送到本地 Ollama 服务，生成一份可读的摘要。请确认本地服务正在运行。', en: 'Send the current page to your local Ollama service to generate a readable summary. Make sure the local service is running.' }
    // { key: 'panel_empty_btn',           zh: '总结当前页面', en: 'Summarize This Page' }
    // { key: 'panel_error_no_tab',        zh: '无法获取当前标签页，请打开一个普通网页后重试。', en: 'Could not access the active tab. Open a regular web page and try again.' }    // { key: 'panel_error_page_unsupported', zh: '当前页面无法接收总结请求（例如浏览器内置页面），请切换到普通网页。', en: 'This page cannot accept summary requests (e.g. browser internal pages). Switch to a regular web page.' }
    // { key: 'panel_error_send_failed',   zh: '总结请求发送失败，请确认页面已加载本扩展后再试。', en: 'Failed to send the summary request. Make sure this extension is loaded on the page and try again.' }
    // { key: 'panel_error_generation',    zh: '生成摘要失败：', en: 'Failed to generate summary: ' }
    // { key: 'panel_error_copy_failed',   zh: '复制失败',   en: 'Copy failed' }
    // { key: 'panel_foot_idle',           zh: '就绪', en: 'Ready' }
    // { key: 'panel_foot_generating',     zh: '正在生成摘要…', en: 'Generating summary…' }
    // { key: 'panel_foot_done',           zh: '摘要已完成', en: 'Summary complete' }

    const T = (key, fallback) => {
        if (typeof window.I18nService !== 'undefined' &&
            window.I18nService && typeof window.I18nService.t === 'function') {
            const message = window.I18nService.t(key, null, fallback);
            if (message) return message;
        }
        try {
            if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
                const message = chrome.i18n.getMessage(key);
                if (message) return message;
            }
        } catch (error) {
            /* 使用兜底文案 */
        }
        return fallback;
    };

    // ===== DOM 引用 =====
    const els = {};

    function cacheElements() {
        els.context = document.getElementById('panelContext');
        els.contextTitle = document.getElementById('panelContextTitle');
        els.contextHost = document.getElementById('panelContextHost');
        els.btnSettings = document.getElementById('btnSettings');
        els.main = document.getElementById('panelMain');
        els.empty = document.getElementById('panelEmpty');
        els.btnSummarizeEmpty = document.getElementById('btnSummarizeEmpty');
        els.stream = document.getElementById('panelStream');
        els.status = document.getElementById('panelStatus');
        els.btnCopy = document.getElementById('btnCopy');
        els.btnClear = document.getElementById('btnClear');
        els.doc = document.getElementById('panelDoc');
        els.footnote = document.getElementById('panelFootnote');
        els.footer = document.getElementById('panelFooter');
        els.btnResummarize = document.getElementById('btnResummarize');
    }

    function bindEvents() {
        els.btnSettings.addEventListener('click', openSettings);
        els.btnSummarizeEmpty.addEventListener('click', startSummary);
        els.btnResummarize.addEventListener('click', startSummary);
        els.btnCopy.addEventListener('click', copySummary);
        els.btnClear.addEventListener('click', clearSummary);
    }

    // ===== 视图切换 =====
    function setFooterVisible(visible) {
        els.footer.hidden = !visible;
    }

    function showEmptyState() {
        els.empty.hidden = false;
        els.stream.hidden = true;
        els.doc.textContent = '';
        setFooterVisible(false);
    }

    function showStreamView() {
        els.empty.hidden = true;
        els.stream.hidden = false;
        setFooterVisible(true);
    }

    // ===== 状态展示 =====
    function setStatus(state, text) {
        els.status.dataset.state = state || '';
        els.status.textContent = text;
        els.status.hidden = !text;
    }

    function setFootnote(text) {
        els.footnote.textContent = text;
    }

    function setBusy(busy) {
        isProcessing = busy;
        els.btnResummarize.disabled = busy;
        els.btnSummarizeEmpty.disabled = busy;
    }

    // ===== 当前页面上下文 =====
    function queryActiveTab() {
        return new Promise((resolve) => {
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                resolve(tabs && tabs[0] ? tabs[0] : null);
            });
        });
    }

    function renderTabContext(tab) {
        if (!tab) {
            els.context.hidden = true;
            return;
        }
        const title = (tab.title || '').trim();
        let host = '';
        try {
            host = tab.url ? new URL(tab.url).hostname : '';
        } catch (error) {
            host = '';
        }
        if (!title && !host) {
            els.context.hidden = true;
            return;
        }
        els.contextTitle.textContent = title || host;
        // 标题与主机名相同（无标题）时不重复展示
        els.contextHost.textContent = (host && title && title !== host) ? host : '';
        els.context.title = tab.url || title || '';
        els.context.hidden = false;
    }

    // ===== 主流程：请求摘要 =====
    function startSummary() {
        if (isProcessing) return;

        setBusy(true);
        setStatus('running', T('panel_status_generating', '生成中'));
        setFootnote(T('panel_foot_generating', '正在生成摘要…'));
        showStreamView();
        els.doc.textContent = '';

        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            const tab = tabs && tabs[0];
            if (!tab || typeof tab.id !== 'number') {
                failFast(T('panel_error_no_tab', '无法获取当前标签页，请打开一个普通网页后重试。'));
                return;
            }
            renderTabContext(tab);

            chrome.tabs.sendMessage(tab.id, { type: 'requestSummary' }, (response) => {
                if (chrome.runtime.lastError) {
                    failFast(T('panel_error_page_unsupported', '当前页面无法接收总结请求（例如浏览器内置页面），请切换到普通网页。'));
                    return;
                }
                // 请求已受理；内容将经 pageSummaryStream / pageSummary 异步到达
                if (response && response.success === false) {
                    failFast(T('panel_error_page_unsupported', '当前页面无法接收总结请求（例如浏览器内置页面），请切换到普通网页。'));
                    return;
                }
                armStreamTimeout();
            });
        });
    }

    function failFast(message) {
        clearStreamTimer();
        setBusy(false);
        setStatus('error', T('panel_status_error', '出错'));
        setFootnote(message);
        showToast(message, 'danger');
    }

    function clearStreamTimer() {
        if (streamTimer !== null) {
            clearTimeout(streamTimer);
            streamTimer = null;
        }
    }

    function armStreamTimeout() {
        clearStreamTimer();
        streamTimer = setTimeout(() => {
            if (isProcessing) {
                failFast(T('panel_error_send_failed', '总结请求发送失败，请确认页面已加载本扩展后再试。'));
            }
        }, STREAM_TIMEOUT_MS);
    }

    // ===== 摘要内容处理 =====
    function resetStreamState() {
        streamMessageId = null;
        streamContent = '';
    }

    function handlePageSummary(summary) {
        if (typeof summary !== 'string' || !summary) return;

        // 5 秒内相同内容去重
        const now = Date.now();
        if (lastProcessedSummary === summary && now - lastProcessedTime < SUMMARY_DEDUP_MS) {
            return;
        }
        lastProcessedSummary = summary;
        lastProcessedTime = now;

        resetStreamState();
        showStreamView();
        els.doc.innerHTML = renderMarkdown(summary);
        setBusy(false);
        setStatus('done', T('panel_status_done', '已完成'));
        setFootnote(T('panel_foot_done', '摘要已完成'));
    }

    function handlePageSummaryStream(chunk, fullContent, isDone) {
        showStreamView();

        if (!streamMessageId) {
            resetStreamState();
            streamMessageId = 'stream-active';
        }
        streamContent = fullContent || '';

        els.doc.innerHTML = renderMarkdown(streamContent);

        if (!isDone) {
            appendCursor();
        } else {
            removeCursor();
            setBusy(false);
            setStatus('done', T('panel_status_done', '已完成'));
            setFootnote(T('panel_foot_done', '摘要已完成'));
        }
        autoScroll();
    }

    function appendCursor() {
        // 避免每帧重建光标：仅当不存在时追加
        if (!els.doc.querySelector('.nws-panel-cursor')) {
            const cursor = document.createElement('span');
            cursor.className = 'nws-panel-cursor';
            els.doc.appendChild(cursor);
        }
    }

    function removeCursor() {
        const cursor = els.doc.querySelector('.nws-panel-cursor');
        if (cursor) cursor.remove();
    }

    function autoScroll() {
        // 仅当用户已接近底部时跟随，避免打断手动滚动
        const nearBottom = els.main.scrollHeight - els.main.scrollTop - els.main.clientHeight < 48;
        if (nearBottom) {
            els.main.scrollTop = els.main.scrollHeight;
        }
    }

    // ===== 操作 =====
    function copySummary() {
        const text = streamContent || els.doc.textContent || '';
        if (!text) return;
        navigator.clipboard.writeText(text).then(() => {
            showToast(T('panel_btn_copy_done', '已复制'), 'ok');
        }).catch(() => {
            showToast(T('panel_error_copy_failed', '复制失败'), 'danger');
        });
    }

    function clearSummary() {
        clearStreamTimer();
        resetStreamState();
        lastProcessedSummary = null;
        lastProcessedTime = 0;
        showEmptyState();
        setBusy(false);
        setStatus('', '');
        setFootnote(T('panel_foot_idle', '就绪'));
    }

    function openSettings() {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.openOptionsPage) {
            chrome.runtime.openOptionsPage();
        }
    }

    // ===== Toast =====
    function showToast(message, variant) {
        const stack = document.querySelector('.nws-toast-stack');
        if (!stack) return;

        const toast = document.createElement('div');
        toast.className = 'nws-toast' + (variant ? ' nws-toast-' + variant : ' nws-toast-warn');
        toast.setAttribute('role', 'status');
        toast.textContent = message;
        stack.appendChild(toast);
        setTimeout(() => toast.remove(), 3000);
    }

    function ensureToastStack() {
        if (!document.querySelector('.nws-toast-stack')) {
            const stack = document.createElement('div');
            stack.className = 'nws-toast-stack';
            document.body.appendChild(stack);
        }
    }

    // ===== Markdown =====
    function renderMarkdown(content) {
        if (typeof marked === 'undefined') {
            return escapeHtml(content).replace(/\n/g, '<br>');
        }
        let processed = content.replace(/<thinking>[\s\S]*?<\/thinking>/g, '');
        try {
            return marked.parse(processed);
        } catch (error) {
            return escapeHtml(content).replace(/\n/g, '<br>');
        }
    }

    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    // ===== 消息监听（background 转发） =====
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (!message || typeof message !== 'object') return true;

        if (message.type === 'pageSummary' && message.summary) {
            clearStreamTimer();
            handlePageSummary(message.summary);
            sendResponse({ received: true });
        }

        if (message.type === 'pageSummaryStream') {
            clearStreamTimer();
            handlePageSummaryStream(message.chunk, message.fullContent, message.isDone);
            if (!message.isDone) {
                armStreamTimeout();
            }
            sendResponse({ received: true });
        }

        return true;
    });

    // ===== storage 兜底（面板未就绪时 background 落盘的消息） =====
    function consumePendingSummary() {
        chrome.storage.local.get('nws_pending_summary', (result) => {
            const pending = result && result.nws_pending_summary;
            if (pending && pending.message && pending.message.summary &&
                Date.now() - pending.timestamp < PENDING_MAX_AGE_MS) {
                handlePageSummary(pending.message.summary);
            }
            chrome.storage.local.remove('nws_pending_summary');
        });
    }

    chrome.storage.onChanged.addListener((changes, namespace) => {
        if (namespace !== 'local') return;
        const change = changes.nws_pending_summary;
        if (change && change.newValue && change.newValue.message && change.newValue.message.summary) {
            clearStreamTimer();
            handlePageSummary(change.newValue.message.summary);
            chrome.storage.local.remove('nws_pending_summary');
        }
    });

    // ===== 初始化 =====
    function init() {
        cacheElements();
        bindEvents();
        ensureToastStack();
        showEmptyState();
        setStatus('', '');
        setFootnote(T('panel_foot_idle', '就绪'));

        queryActiveTab().then((tab) => {
            renderTabContext(tab);
        });

        consumePendingSummary();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();