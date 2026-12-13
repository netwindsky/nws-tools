/**
 * UI Internationalization Helper
 * Automatically translates elements with data-i18n attributes.
 *
 * Supported attributes:
 *   data-i18n               -> textContent
 *   data-i18n-placeholder   -> placeholder
 *   data-i18n-title         -> title
 *   data-i18n-value         -> value
 *   data-i18n-aria-label    -> aria-label
 *
 * Translations are resolved through window.I18nService.t() when available
 * (current language, fallback to existing text, chrome.i18n, then the key).
 */
(function() {
    'use strict';

    const ATTRIBUTES = [
        { attr: 'data-i18n', target: 'textContent' },
        { attr: 'data-i18n-placeholder', target: 'placeholder' },
        { attr: 'data-i18n-title', target: 'title' },
        { attr: 'data-i18n-value', target: 'value' },
        { attr: 'data-i18n-aria-label', target: 'aria-label' }
    ];

    function translate(key, currentValue) {
        if (typeof window !== 'undefined' && window.I18nService && typeof window.I18nService.t === 'function') {
            return window.I18nService.t(key, null, currentValue);
        }
        if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
            const message = chrome.i18n.getMessage(key);
            return message || currentValue;
        }
        return currentValue;
    }

    function applyToElement(element, attr, target) {
        const key = element.getAttribute(attr);
        if (!key) return;
        let currentValue;
        if (target === 'textContent') {
            currentValue = element.textContent;
        } else if (target === 'value') {
            currentValue = element.value;
        } else {
            currentValue = element.getAttribute(target);
        }
        const message = translate(key, currentValue === null || currentValue === undefined ? '' : currentValue);
        if (!message) return;
        if (target === 'textContent') {
            element.textContent = message;
        } else if (target === 'value') {
            element.value = message;
        } else {
            element.setAttribute(target, message);
        }
    }

    function apply(root) {
        if (typeof document === 'undefined') return;
        const scope = root || document;
        if (!scope || typeof scope.querySelectorAll !== 'function') return;
        for (const entry of ATTRIBUTES) {
            scope.querySelectorAll('[' + entry.attr + ']').forEach(element => {
                applyToElement(element, entry.attr, entry.target);
            });
        }
    }

    // Re-apply the whole document when language changes or the service becomes ready.
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('nws:i18n-ready', () => apply(document));
        window.addEventListener('nws:i18n-language-change', () => apply(document));
    }

    // Execute when DOM is ready (or immediately if the DOM is already parsed).
    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => apply(document));
        } else {
            apply(document);
        }
    }

    window.UII18n = { apply };
})();