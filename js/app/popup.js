(function () {
    'use strict';

    var toastStack = document.getElementById('nws-popup-toasts');
    var liveRegion = document.getElementById('nws-popup-live');
    var toastTimer = null;

    function msg(key, fallback) {
        if (typeof window.I18nService !== 'undefined' &&
            window.I18nService && typeof window.I18nService.t === 'function') {
            const message = window.I18nService.t(key, null, fallback);
            if (message) return message;
        }
        var value = chrome.i18n.getMessage(key);
        return value || fallback;
    }

    // 版本号：以 manifest 为准，读取失败时回退 v1.5。
    var versionEl = document.getElementById('nws-popup-version');
    if (versionEl) {
        var manifestVersion = '';
        try {
            manifestVersion = chrome.runtime.getManifest().version || '';
        } catch (error) {
            manifestVersion = '';
        }
        versionEl.textContent = 'v' + (manifestVersion || '1.5');
    }

    function announce(text) {
        if (liveRegion) {
            liveRegion.textContent = text;
        }
    }

    function showToast(text, variant) {
        if (!toastStack) return;
        toastStack.textContent = '';
        var toast = document.createElement('div');
        toast.className = 'nws-toast' + (variant ? ' nws-toast-' + variant : '');
        toast.setAttribute('role', 'status');
        toast.textContent = text;
        toastStack.appendChild(toast);
        announce(text);
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
            if (toast.parentNode) toast.parentNode.removeChild(toast);
        }, 2600);
    }

    // Current page context in the header (truncated via CSS ellipsis).
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        var el = document.getElementById('nws-popup-context');
        if (!el) return;
        var tab = tabs && tabs[0];
        var title = tab && tab.title ? String(tab.title).trim() : '';
        if (title) {
            el.textContent = title;
            el.title = title;
        } else {
            var fallback = msg('popup_current_page', '当前页面');
            el.textContent = fallback;
            el.title = fallback;
        }
    });

    function setActiveTab() {
        return chrome.tabs.query({ active: true, currentWindow: true }).then(function (tabs) {
            if (!tabs || !tabs[0]) {
                throw new Error('no active tab');
            }
            return tabs[0];
        });
    }

    function runRowAction(button, type) {
        if (button.getAttribute('aria-busy') === 'true') return;
        var row = button.closest('.nws-popup-row');
        button.setAttribute('aria-busy', 'true');
        button.classList.add('is-running');
        button.disabled = true;

        var finish = function () {
            button.removeAttribute('aria-busy');
            button.classList.remove('is-running');
            button.disabled = false;
        };

        setActiveTab()
            .then(function (tab) {
                return chrome.tabs.sendMessage(tab.id, { type: type });
            })
            .then(function () {
                finish();
                showToast(msg('toast_operation_triggered', '操作已触发'));
            })
            .catch(function (error) {
                console.warn('[Popup] 发送操作失败:', type, error);
                finish();
                showToast(msg('popup_action_unsupported', '当前页面不支持此操作'), 'danger');
            });
    }

    Array.prototype.forEach.call(document.querySelectorAll('[data-nws-run]'), function (button) {
        button.addEventListener('click', function () {
            runRowAction(button, button.getAttribute('data-nws-run'));
        });
    });

    document.getElementById('nws-popup-options').addEventListener('click', function () {
        if (chrome.runtime.openOptionsPage) {
            chrome.runtime.openOptionsPage();
        } else {
            window.open(chrome.runtime.getURL('html/options.html'), '_blank', 'noopener,noreferrer');
        }
    });

    document.getElementById('nws-popup-panel').addEventListener('click', function () {
        chrome.windows.getCurrent(function (win) {
            var openPromise = (win && win.id != null)
                ? chrome.sidePanel.open({ windowId: win.id })
                : Promise.reject(new Error('no window'));
            openPromise.catch(function (error) {
                console.warn('[Popup] sidePanel.open 失败，回退到后台消息:', error);
                chrome.runtime.sendMessage({ action: 'openSidePanel' }, function (response) {
                    if (chrome.runtime.lastError || !response || !response.success) {
                        console.warn('[Popup] openSidePanel 回退失败，打开控制面板页面');
                        window.open(chrome.runtime.getURL('html/control-panel.html'), '_blank', 'noopener,noreferrer');
                    }
                });
            });
        });
    });

    // 「添加抓取源」入口：整行可点（li 上绑一次，按钮点击冒泡到行，不重复绑定）。
    // 写 pending 视图标记后打开侧边栏；面板冷启动读 pending 切视图，
    // 热路径（面板已打开）由 background/popup 广播 nwsOpenSourceBuilder 切换。
    // sidePanel.open 必须在用户手势的同步调用链里（getCurrent 回调），不依赖 storage 回调。
    function openSourceBuilder() {
        chrome.storage.local.set({ nwsPendingPanelView: 'builder' }).catch(function () {});
        chrome.windows.getCurrent(function (win) {
            if (!chrome.sidePanel || typeof chrome.sidePanel.open !== 'function') { fallback(); return; }
            var p = (win && win.id != null) ? chrome.sidePanel.open({ windowId: win.id }) : Promise.reject(new Error('no window'));
            p.then(function () { chrome.runtime.sendMessage({ type: 'nwsOpenSourceBuilder' }); })
             .catch(function (error) { console.warn('[Popup] sidePanel.open 失败:', error); fallback(); });
        });
    }
    function fallback() {
        chrome.runtime.sendMessage({ action: 'openSidePanel', view: 'builder' }, function (response) {
            if (chrome.runtime.lastError || !response || !response.success) {
                window.open(chrome.runtime.getURL('html/control-panel.html'), '_blank', 'noopener,noreferrer');
            }
        });
    }
    document.getElementById('nws-popup-source-builder-row').addEventListener('click', openSourceBuilder);
})();