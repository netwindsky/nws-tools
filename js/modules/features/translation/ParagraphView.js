(function() {
    'use strict';

    const translate = (key, placeholders, fallback) => {
        return window.I18nService?.t(key, placeholders, fallback) || fallback;
    };

    const STYLE_ID = 'nws-style-paragraph-translate';

    class ParagraphView {
        constructor(options = {}) {
            this.name = options.name || 'ParagraphTranslate';
            this.styleManager = options.styleManager || window.styleManager || window.StyleManager?.getInstance?.() || null;
            this.onActivate = typeof options.onActivate === 'function' ? options.onActivate : () => {};

            this.layer = null;
            this.button = null;
            this.highlight = null;
            this.visible = false;
            this.stylesInjected = false;
            this.buttonSize = null;

            this.handleClick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                this.onActivate();
            };
            this.handlePointerDown = (event) => {
                event.stopPropagation();
            };
        }

        injectStyles() {
            if (!this.styleManager || this.stylesInjected) return;
            const css = `
                /* 段落翻译按钮浮层：固定定位、不拦截页面交互 */
                .nws-para-translate-layer {
                    all: initial;
                    position: fixed;
                    top: 0;
                    left: 0;
                    right: 0;
                    bottom: 0;
                    z-index: 10004;
                    pointer-events: none;
                }

                /* 段落范围标识：半透明陶土底 + 细边框，绘制在正文之上但不拦截事件 */
                .nws-para-translate-highlight {
                    all: initial;
                    position: fixed;
                    box-sizing: border-box;
                    border: 1px solid rgba(180, 85, 47, 0.3);
                    border-radius: var(--nws-radius-sm, 6px);
                    background: rgba(180, 85, 47, 0.06);
                    pointer-events: none;
                    forced-color-adjust: none;
                    opacity: 0;
                    visibility: hidden;
                    transition: opacity var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        visibility 0s linear var(--nws-duration-fast, 150ms);
                }

                .nws-para-translate-highlight.nws-is-visible {
                    opacity: 1;
                    visibility: visible;
                    transition: opacity var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out);
                }

                @media (prefers-color-scheme: dark) {
                    .nws-para-translate-highlight {
                        border-color: rgba(224, 138, 100, 0.4);
                        background: rgba(224, 138, 100, 0.08);
                    }
                }

                .nws-para-translate-btn {
                    all: initial;
                    position: fixed;
                    box-sizing: border-box;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    gap: var(--nws-space-1, 4px);
                    height: 22px;
                    padding: 0 9px;
                    border: 1px solid var(--nws-line, #D6C7B4);
                    border-radius: 999px;
                    background: var(--nws-surface, #FAF6ED);
                    color: var(--nws-ink-2, #6B5F4F);
                    font-family: var(--nws-font-sans, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
                    font-size: var(--nws-font-size-xs, 12px);
                    font-weight: 500;
                    line-height: 1;
                    white-space: nowrap;
                    box-shadow: var(--nws-shadow-sm, 0 1px 2px rgba(37, 31, 24, 0.06));
                    cursor: pointer;
                    user-select: none;
                    pointer-events: none;
                    opacity: 0;
                    visibility: hidden;
                    transform: translateY(-2px);
                    transition: opacity var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        transform var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        background-color var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        border-color var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        color var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        visibility 0s linear var(--nws-duration-fast, 150ms);
                }

                .nws-para-translate-btn.nws-is-visible {
                    opacity: 1;
                    visibility: visible;
                    transform: translateY(0);
                    pointer-events: auto;
                    transition: opacity var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        transform var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        background-color var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        border-color var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out),
                        color var(--nws-duration-fast, 150ms) var(--nws-ease-out, ease-out);
                }

                .nws-para-translate-btn:hover {
                    background: var(--nws-accent-soft, #F1DED2);
                    border-color: var(--nws-accent, #B4552F);
                    color: var(--nws-accent, #B4552F);
                }

                .nws-para-translate-btn:active {
                    opacity: 0.85;
                }

                .nws-para-translate-btn:focus-visible {
                    outline: 2px solid var(--nws-accent, #B4552F);
                    outline-offset: 2px;
                }

                .nws-para-translate-btn[disabled] {
                    opacity: 0.5;
                    cursor: default;
                }

                /* 图标固定 13px 槽位，页面 svg 选择器无法改写其描边/尺寸 */
                .nws-para-translate-btn .nws-para-translate-icon {
                    all: initial;
                    display: block;
                    width: 13px;
                    height: 13px;
                    flex: 0 0 auto;
                    cursor: inherit;
                    user-select: inherit;
                    color: inherit;
                    fill: none;
                    stroke: currentColor;
                    stroke-width: 1.75;
                    stroke-linecap: round;
                    stroke-linejoin: round;
                }

                .nws-para-translate-btn .nws-para-translate-label {
                    all: initial;
                    color: inherit;
                    font-family: inherit;
                    font-size: inherit;
                    font-weight: inherit;
                    line-height: 1;
                    cursor: inherit;
                    user-select: inherit;
                    letter-spacing: inherit;
                    white-space: nowrap;
                }

                .nws-para-translate-btn[data-state="loading"] {
                    pointer-events: none;
                }

                .nws-para-translate-btn[data-state="loading"] .nws-para-translate-icon {
                    display: none;
                }

                .nws-para-translate-btn[data-state="loading"]::before {
                    content: "";
                    box-sizing: border-box;
                    width: 13px;
                    height: 13px;
                    flex: 0 0 auto;
                    border-radius: 50%;
                    border: 1.5px solid var(--nws-accent, #B4552F);
                    border-top-color: transparent;
                    animation: nws-para-translate-spin 0.8s linear infinite;
                }

                @keyframes nws-para-translate-spin {
                    to { transform: rotate(360deg); }
                }

                @media (prefers-reduced-motion: reduce) {
                    .nws-para-translate-btn,
                    .nws-para-translate-highlight {
                        transition: none;
                    }
                    .nws-para-translate-btn[data-state="loading"]::before {
                        animation: none;
                        border-top-color: var(--nws-accent, #B4552F);
                    }
                }

                @media print {
                    .nws-para-translate-layer {
                        display: none;
                    }
                }
            `;
            this.styleManager.inject(this.name, css, STYLE_ID, { replace: true, priority: 'normal' });
            this.stylesInjected = true;
        }

        ensureLayer() {
            if (this.layer && this.layer.isConnected) return this.layer;
            const layer = document.createElement('div');
            layer.className = 'nws-para-translate-layer';
            layer.appendChild(this.getHighlight());
            layer.appendChild(this.getButton());
            const host = document.body || document.documentElement;
            host.appendChild(layer);
            this.layer = layer;
            return layer;
        }

        getButton() {
            if (this.button) return this.button;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'nws-para-translate-btn';
            const label = translate('paragraph_translate_btn', null, '翻译');
            const ariaLabel = translate('paragraph_translate_aria', null, '翻译此段落');
            button.insertAdjacentHTML('afterbegin', '<svg class="nws-para-translate-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m5 8 6 6"/><path d="m4 14 6.5-6.5L12 5"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>');
            const labelEl = document.createElement('span');
            labelEl.className = 'nws-para-translate-label';
            labelEl.textContent = label;
            button.appendChild(labelEl);
            button.title = ariaLabel;
            button.setAttribute('aria-label', ariaLabel);
            button.addEventListener('click', this.handleClick);
            button.addEventListener('pointerdown', this.handlePointerDown);
            this.button = button;
            return button;
        }

        getHighlight() {
            if (this.highlight) return this.highlight;
            const highlight = document.createElement('div');
            highlight.className = 'nws-para-translate-highlight';
            highlight.setAttribute('aria-hidden', 'true');
            this.highlight = highlight;
            return highlight;
        }

        measure() {
            this.ensureLayer();
            if (!this.button) return { width: 0, height: 0 };
            if (!this.buttonSize) {
                this.buttonSize = { width: this.button.offsetWidth, height: this.button.offsetHeight };
            }
            return this.buttonSize;
        }

        isPointerOverButton(x, y) {
            if (!this.visible || !this.button) return false;
            const rect = this.button.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0) return false;
            const pad = 4;
            return x >= rect.left - pad && x <= rect.right + pad
                && y >= rect.top - pad && y <= rect.bottom + pad;
        }

        getOrigin() {
            this.ensureLayer();
            if (!this.layer) return { left: 0, top: 0 };
            const rect = this.layer.getBoundingClientRect();
            return { left: rect.left, top: rect.top };
        }

        show(highlight, button) {
            this.ensureLayer();
            const origin = this.getOrigin();

            if (this.highlight) {
                if (highlight) {
                    this.highlight.style.left = Math.round(highlight.left - origin.left) + 'px';
                    this.highlight.style.top = Math.round(highlight.top - origin.top) + 'px';
                    this.highlight.style.width = Math.max(0, Math.round(highlight.width)) + 'px';
                    this.highlight.style.height = Math.max(0, Math.round(highlight.height)) + 'px';
                    this.highlight.classList.add('nws-is-visible');
                } else {
                    this.highlight.classList.remove('nws-is-visible');
                }
            }

            if (!this.button) return;
            if (button) {
                this.button.style.left = Math.round(button.left - origin.left) + 'px';
                this.button.style.top = Math.round(button.top - origin.top) + 'px';
                this.button.classList.add('nws-is-visible');
                this.visible = true;
                return;
            }
            this.button.classList.remove('nws-is-visible');
            this.setBusy(false);
            this.visible = false;
        }

        setBusy(busy) {
            if (!this.button) return;
            if (busy) {
                this.button.dataset.state = 'loading';
                this.button.disabled = true;
                this.button.setAttribute('aria-busy', 'true');
                return;
            }
            this.button.removeAttribute('data-state');
            this.button.disabled = false;
            this.button.removeAttribute('aria-busy');
        }

        hide() {
            if (this.highlight) {
                this.highlight.classList.remove('nws-is-visible');
            }
            if (this.button) {
                this.button.classList.remove('nws-is-visible');
                this.setBusy(false);
            }
            this.visible = false;
        }

        destroy() {
            if (this.layer && this.layer.parentNode) {
                this.layer.parentNode.removeChild(this.layer);
            }
            this.layer = null;
            this.button = null;
            this.highlight = null;
            this.visible = false;
            this.buttonSize = null;
        }
    }

    if (!window.NWSModules) {
        window.NWSModules = {};
    }
    window.NWSModules.ParagraphView = ParagraphView;
})();