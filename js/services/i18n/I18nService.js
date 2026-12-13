(function() {
    'use strict';

    // Current UI language ('zh_CN' or 'en'). Resolved by setLanguage()/init().
    let currentLanguage = 'zh_CN';

    // Set when chrome.storage.onChanged listener is attached, so init() is
    // safe to call repeatedly (script auto-init + explicit calls).
    let storageListenerAttached = false;

    const SUPPORTED = ['zh_CN', 'en'];

    const hasChrome = () => typeof chrome !== 'undefined' && chrome !== null;

    const catalogFor = (language) => {
        const catalog = (typeof globalThis !== 'undefined' && globalThis.NWSMessages) || null;
        if (!catalog) return null;
        return catalog[language] || null;
    };

    const formatPlaceholders = (template, placeholders) => {
        if (placeholders === undefined || placeholders === null) return template;
        const values = Array.isArray(placeholders) ? placeholders : [placeholders];
        if (values.length === 0) return template;

        // Chrome-style substitution: protect escaped "$$", then replace $1..$9.
        // Placeholder values are inserted verbatim (their "$" is not re-processed).
        let result = template.replace(/\$\$/g, '\u0000');
        for (let i = 0; i < values.length && i < 9; i += 1) {
            const value = values[i];
            const text = (value === undefined || value === null) ? '' : String(value);
            result = result.split('$' + (i + 1)).join(text);
        }
        return result.split('\u0000').join('$');
    };

    const getLanguage = () => currentLanguage;

    const detectLanguage = () => {
        let browserLanguage = '';
        if (hasChrome() && chrome.i18n && typeof chrome.i18n.getUILanguage === 'function') {
            try {
                browserLanguage = chrome.i18n.getUILanguage() || '';
            } catch (error) {
                browserLanguage = '';
            }
        }
        if (!browserLanguage && typeof navigator !== 'undefined' && navigator.language) {
            browserLanguage = navigator.language;
        }
        return /^zh/i.test(browserLanguage) ? 'zh_CN' : 'en';
    };

    const setLanguage = (value) => {
        let normalized;
        if (value === 'auto' || value === undefined || value === null || value === '') {
            normalized = detectLanguage();
        } else {
            const lower = String(value).toLowerCase().replace(/-/g, '_');
            if (lower === 'zh' || lower === 'zh_cn') {
                normalized = 'zh_CN';
            } else if (lower === 'en' || lower === 'en_us') {
                normalized = 'en';
            } else {
                normalized = SUPPORTED.indexOf(value) !== -1 ? value : detectLanguage();
            }
        }

        currentLanguage = normalized;

        if (typeof document !== 'undefined' && document.documentElement) {
            document.documentElement.lang = normalized === 'zh_CN' ? 'zh-CN' : 'en';
        }

        if (typeof globalThis !== 'undefined' && typeof globalThis.dispatchEvent === 'function') {
            try {
                globalThis.dispatchEvent(new CustomEvent('nws:i18n-language-change', {
                    detail: { language: normalized }
                }));
            } catch (error) {
                // dispatchEvent unavailable in this context; ignore.
            }
        }

        return normalized;
    };

    const saveLanguage = (value) => {
        const stored = String(value);
        setLanguage(stored);
        if (hasChrome() && chrome.storage && chrome.storage.sync && typeof chrome.storage.sync.set === 'function') {
            try {
                const maybePromise = chrome.storage.sync.set({ uiLanguage: stored });
                if (maybePromise && typeof maybePromise.then === 'function') {
                    return maybePromise.catch(() => {});
                }
            } catch (error) {
                // Storage unavailable (e.g. non-extension context); keep the
                // in-memory change already applied above.
            }
        }
        return Promise.resolve();
    };

    const t = (key, placeholders, fallback) => {
        if (!key) return '';
        const table = catalogFor(currentLanguage);
        let message = null;
        if (table && Object.prototype.hasOwnProperty.call(table, key) && typeof table[key] === 'string') {
            message = table[key];
        } else if (typeof fallback === 'string' && fallback.length > 0) {
            message = fallback;
        } else if (hasChrome() && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
            try {
                const chromeMessage = chrome.i18n.getMessage(key);
                if (chromeMessage) message = chromeMessage;
            } catch (error) {
                // Fall through to the key itself.
            }
        }
        if (!message) return key;
        return formatPlaceholders(message, placeholders);
    };

    const attachStorageListener = () => {
        if (storageListenerAttached) return;
        if (!hasChrome() || !chrome.storage || !chrome.storage.onChanged) return;
        try {
            chrome.storage.onChanged.addListener((changes, areaName) => {
                if (areaName !== 'sync' || !changes || !Object.prototype.hasOwnProperty.call(changes, 'uiLanguage')) {
                    return;
                }
                const change = changes.uiLanguage;
                const newValue = change && Object.prototype.hasOwnProperty.call(change, 'newValue')
                    ? change.newValue
                    : 'auto';
                setLanguage(newValue);
            });
            storageListenerAttached = true;
        } catch (error) {
            // chrome.storage.onChanged unavailable; ignore.
        }
    };

    const init = () => {
        const finish = () => {
            if (typeof globalThis !== 'undefined' && typeof globalThis.dispatchEvent === 'function') {
                try {
                    globalThis.dispatchEvent(new CustomEvent('nws:i18n-ready'));
                } catch (error) {
                    // dispatchEvent unavailable; ignore.
                }
            }
        };

        if (!hasChrome() || !chrome.storage || !chrome.storage.sync || typeof chrome.storage.sync.get !== 'function') {
            setLanguage('auto');
            attachStorageListener();
            finish();
            return Promise.resolve();
        }

        return new Promise((resolve) => {
            try {
                const result = chrome.storage.sync.get('uiLanguage');
                if (result && typeof result.then === 'function') {
                    result.then((data) => {
                        const stored = data && data.uiLanguage ? data.uiLanguage : 'auto';
                        setLanguage(stored);
                        attachStorageListener();
                        finish();
                        resolve();
                    }).catch(() => {
                        setLanguage('auto');
                        attachStorageListener();
                        finish();
                        resolve();
                    });
                    return;
                }
                const stored = result && result.uiLanguage ? result.uiLanguage : 'auto';
                setLanguage(stored);
                attachStorageListener();
                finish();
                resolve();
            } catch (error) {
                setLanguage('auto');
                attachStorageListener();
                finish();
                resolve();
            }
        });
    };

    const I18nService = {
        t,
        getLanguage,
        setLanguage,
        saveLanguage,
        init
    };

    if (typeof globalThis !== 'undefined') {
        globalThis.I18nService = I18nService;
        if (typeof window !== 'undefined' && window.NWSModules && typeof window.NWSModules.register === 'function') {
            try {
                window.NWSModules.register('I18nService', I18nService);
            } catch (error) {
                // Registration unavailable; window global still works.
            }
        }
    }

    // Auto-initialize (service worker / content script / extension page).
    try {
        init();
    } catch (error) {
        // Never break host page if init fails.
    }
})();