(function() {
    'use strict';

    const BLOCK_DISPLAYS = new Set([
        'block', 'flow-root', 'list-item', 'table-cell', 'table-caption'
    ]);
    const MIN_TEXT_LENGTH = 10;
    const BUTTON_INSET = 4;
    const HIGHLIGHT_PAD = 2;
    const MIN_BUTTON_HEIGHT = 12;

    class ParagraphManager {
        constructor(moduleInstance) {
            this.module = moduleInstance;

            if (window.NWSModules?.TranslationUtils) {
                this.utils = new window.NWSModules.TranslationUtils(() => this.module.config);
            } else {
                this.utils = null;
            }

            this.view = new window.NWSModules.ParagraphView({
                name: 'ParagraphTranslate',
                styleManager: this.module.view?.styleManager || this.module.styleManager,
                onActivate: () => this.translateActive()
            });
            this.view.injectStyles();

            this.isRunning = false;
            this.activeElement = null;
            this.hoveredElement = null;
            this.pendingElements = new WeakSet();
            this.validationCache = new WeakMap();
            this.clippers = [];
            this.reflowTimer = null;
            this.sessionEpoch = 0;
            this.abortController = null;
            this.frameScheduled = false;
            this.frameHandle = null;
            this.pointerX = 0;
            this.pointerY = 0;

            this.handlePointerMove = this.handlePointerMove.bind(this);
            this.handleScroll = this.handleScroll.bind(this);
        }

        start() {
            if (this.isRunning) return;
            this.isRunning = true;
            this.sessionEpoch += 1;
            this.abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
            this.pendingElements = new WeakSet();
            this.hoveredElement = null;
            this.activeElement = null;

            this.view.ensureLayer();
            document.addEventListener('pointermove', this.handlePointerMove, { passive: true, capture: true });
            document.addEventListener('scroll', this.handleScroll, { passive: true, capture: true });
            window.addEventListener('resize', this.handleScroll, { passive: true });
            this.clippers = [];
            this.reflowTimer = window.setInterval(() => {
                if (!this.isRunning || !this.activeElement) return;
                this.positionAt(this.activeElement);
            }, 250);
        }

        stop() {
            if (!this.isRunning) {
                this.view.hide();
                return;
            }
            this.isRunning = false;
            this.sessionEpoch += 1;

            if (this.abortController) {
                try {
                    this.abortController.abort();
                } catch (error) {
                    // 忽略中断异常
                }
                this.abortController = null;
            }

            document.removeEventListener('pointermove', this.handlePointerMove, true);
            document.removeEventListener('scroll', this.handleScroll, true);
            window.removeEventListener('resize', this.handleScroll);

            if (this.reflowTimer !== null) {
                window.clearInterval(this.reflowTimer);
                this.reflowTimer = null;
            }
            this.clippers = [];

            if (this.frameHandle !== null && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(this.frameHandle);
            }
            this.frameHandle = null;
            this.frameScheduled = false;
            this.hoveredElement = null;
            this.activeElement = null;
            this.pendingElements = new WeakSet();
            this.view.hide();
        }

        handlePointerMove(event) {
            if (!this.isRunning) return;
            this.pointerX = event.clientX;
            this.pointerY = event.clientY;
            this.scheduleRefresh();
        }

        handleScroll() {
            if (!this.isRunning || !this.activeElement) return;
            this.scheduleRefresh();
        }

        scheduleRefresh() {
            if (this.frameScheduled) return;
            if (typeof requestAnimationFrame !== 'function') {
                this.refresh();
                return;
            }
            this.frameScheduled = true;
            this.frameHandle = requestAnimationFrame(() => {
                this.frameScheduled = false;
                this.frameHandle = null;
                this.refresh();
            });
        }

        refresh() {
            if (!this.isRunning) return;

            // 指针停在按钮上时保持当前锚点，避免移动过程中按钮闪烁
            if (this.view.isPointerOverButton(this.pointerX, this.pointerY)) {
                if (this.activeElement) this.positionAt(this.activeElement);
                return;
            }

            const top = this.elementAt(this.pointerX, this.pointerY);
            if (!top) {
                this.setActive(null);
                return;
            }

            if (top === this.hoveredElement && this.activeElement) {
                this.positionAt(this.activeElement);
                return;
            }
            this.hoveredElement = top;

            const candidate = this.resolveCandidate(top);
            if (!candidate) {
                this.setActive(null);
                return;
            }
            this.setActive(candidate);
        }

        elementAt(x, y) {
            if (typeof document.elementsFromPoint === 'function') {
                const stack = document.elementsFromPoint(x, y) || [];
                for (const item of stack) {
                    if (!item || item.nodeType !== 1) continue;
                    if (item.closest && item.closest('.nws-para-translate-layer')) continue;
                    return item;
                }
                return null;
            }
            const element = document.elementFromPoint(x, y);
            if (element && element.closest && element.closest('.nws-para-translate-layer')) return null;
            return element || null;
        }

        resolveCandidate(start) {
            if (!start || start.nodeType !== 1) return null;
            let node = start;
            while (node && node !== document.body && node !== document.documentElement) {
                if (this.isCandidate(node)) return node;
                node = node.parentElement;
            }
            return null;
        }

        isCandidate(element) {
            if (!element || element.nodeType !== 1) return false;
            // 动态状态检查必须在缓存查询之前执行，否则翻译完成后缓存会让按钮复现
            if (this.pendingElements.has(element)) return false;
            if (element.dataset && element.dataset.nwsParaTranslated) return false;
            if (element.closest('.nws-bilingual-wrapper, .nws-translation-style, .nws-para-translate-layer')) return false;
            if (element.closest('nav, header, footer')) return false;
            if (this.utils && this.utils.isSkippableElement(element)) return false;

            const textLength = (element.textContent || '').length;
            const cached = this.validationCache.get(element);
            if (cached && cached.length === textLength) return cached.valid;

            const valid = this.validateCandidateStatic(element);
            this.validationCache.set(element, { length: textLength, valid });
            return valid;
        }

        validateCandidateStatic(element) {
            const display = window.getComputedStyle(element).display;
            if (!BLOCK_DISPLAYS.has(display)) return false;
            if (!this.isInlineOnly(element)) return false;

            const rect = element.getBoundingClientRect();
            if (!rect || rect.width < 30 || rect.height < 16) return false;

            return this.isTranslatableText(this.getText(element));
        }

        isInlineOnly(element) {
            const children = element.children || [];
            for (let index = 0; index < children.length; index += 1) {
                const display = window.getComputedStyle(children[index]).display;
                if (display === 'block' || display === 'flex' || display === 'grid'
                    || display === 'table' || display === 'list-item') {
                    return false;
                }
            }
            return true;
        }

        getText(element) {
            const raw = (typeof element.innerText === 'string' && element.innerText)
                ? element.innerText
                : (element.textContent || '');
            if (this.utils && typeof this.utils.normalizeText === 'function') {
                return this.utils.normalizeText(raw);
            }
            return raw.replace(/\s+/g, ' ').trim();
        }

        isTranslatableText(text) {
            if (!text || text.length < MIN_TEXT_LENGTH) return false;
            if (this.utils && typeof this.utils.shouldTranslateText === 'function') {
                return this.utils.shouldTranslateText(text);
            }
            return /[A-Za-z\u0400-\u04FF\u3040-\u30FF\uAC00-\uD7AF]/.test(text);
        }

        setActive(element) {
            if (element === this.activeElement) {
                if (element) this.positionAt(element);
                return;
            }
            this.activeElement = element || null;
            this.clippers = this.activeElement ? this.collectClippers(this.activeElement) : [];
            if (!this.activeElement) {
                this.view.hide();
                return;
            }
            this.positionAt(this.activeElement);
        }

        collectClippers(element) {
            const list = [];
            let node = element.parentElement;
            while (node && node !== document.body && node !== document.documentElement) {
                const style = window.getComputedStyle(node);
                if (style.overflowX !== 'visible' || style.overflowY !== 'visible') {
                    list.push(node);
                }
                node = node.parentElement;
            }
            return list;
        }

        getAncestorClip() {
            const clip = {
                left: 0,
                top: 0,
                right: window.innerWidth || 0,
                bottom: window.innerHeight || 0
            };
            for (const clipper of this.clippers) {
                const rect = clipper.getBoundingClientRect();
                const left = rect.left + clipper.clientLeft;
                const top = rect.top + clipper.clientTop;
                const right = left + clipper.clientWidth;
                const bottom = top + clipper.clientHeight;
                clip.left = Math.max(clip.left, left);
                clip.top = Math.max(clip.top, top);
                clip.right = Math.min(clip.right, right);
                clip.bottom = Math.min(clip.bottom, bottom);
            }
            return clip;
        }

        positionAt(element) {
            if (!element || !element.isConnected) {
                this.setActive(null);
                return;
            }

            const rect = element.getBoundingClientRect();
            const viewportWidth = window.innerWidth || 0;
            const viewportHeight = window.innerHeight || 0;
            if (!rect || rect.width <= 0 || rect.height <= 0
                || rect.right <= 0 || rect.left >= viewportWidth
                || rect.bottom <= 0 || rect.top >= viewportHeight) {
                this.view.show(null, null);
                return;
            }

            // 高亮区域：段落矩形外扩 2px，再与视口及滚动裁剪祖先求交后逐边取整
            let left = Math.max(0, rect.left - HIGHLIGHT_PAD);
            let top = Math.max(0, rect.top - HIGHLIGHT_PAD);
            let right = Math.min(viewportWidth, rect.right + HIGHLIGHT_PAD);
            let bottom = Math.min(viewportHeight, rect.bottom + HIGHLIGHT_PAD);

            const clip = this.getAncestorClip();
            left = Math.max(left, clip.left);
            top = Math.max(top, clip.top);
            right = Math.min(right, clip.right);
            bottom = Math.min(bottom, clip.bottom);

            left = Math.round(left);
            top = Math.round(top);
            right = Math.round(right);
            bottom = Math.round(bottom);

            if (right - left < 1 || bottom - top < 1) {
                this.view.show(null, null);
                return;
            }

            const width = right - left;
            const height = bottom - top;

            // 多栏分片时 AABB 会跨栏，只保留按钮不画高亮
            const fragmentCount = typeof element.getClientRects === 'function'
                ? element.getClientRects().length
                : 1;
            const highlight = fragmentCount > 1 ? null : { left, top, width, height };

            const size = this.view.measure();
            if (!size.width || !size.height) return;

            let buttonLeft = right - BUTTON_INSET - size.width;
            buttonLeft = Math.min(Math.max(buttonLeft, 4), Math.max(4, viewportWidth - size.width - 4));

            // 优先把按钮放在高亮框上方，避免遮挡正文，也避免与高亮边框形成平行双线
            const aboveTop = top - size.height - BUTTON_INSET;
            let buttonTop = null;
            if (aboveTop >= 4) {
                buttonTop = aboveTop;
            } else if (height >= size.height + BUTTON_INSET * 2) {
                buttonTop = top + BUTTON_INSET;
            } else if (height >= MIN_BUTTON_HEIGHT) {
                buttonTop = top + Math.floor((height - size.height) / 2);
            }
            if (buttonTop !== null) {
                buttonTop = Math.min(Math.max(buttonTop, 4), Math.max(4, viewportHeight - size.height - 4));
            }

            this.view.show(highlight, buttonTop === null ? null : { left: buttonLeft, top: buttonTop });
        }

        async translateActive() {
            const element = this.activeElement;
            if (!element || !this.isRunning) return;

            const text = this.getText(element);
            if (!this.isTranslatableText(text)) return;
            if (this.pendingElements.has(element)) return;

            try {
                this.module.ensureModelConfigured?.();
            } catch (error) {
                this.view.hide();
                this.module.notification?.error?.(error.message || String(error));
                return;
            }

            const card = this.module.view?.createTranslationCard?.(element) || null;
            if (!card || typeof this.module.translateText !== 'function') {
                if (card) this.module.view?.removeTranslationCard?.(card);
                return;
            }

            element.dataset.nwsParaTranslated = '1';
            this.pendingElements.add(element);
            this.activeElement = null;
            this.view.hide();

            const epoch = this.sessionEpoch;
            const signal = this.abortController ? this.abortController.signal : null;
            const canStream = this.canStream(text);
            let accumulated = '';
            let lastSnapshot = '';
            const onStream = canStream ? (chunk, fullContent) => {
                if (epoch !== this.sessionEpoch) return;
                if (typeof fullContent !== 'string') return;
                if (lastSnapshot && fullContent.length < lastSnapshot.length) {
                    accumulated += lastSnapshot;
                }
                lastSnapshot = fullContent;
                this.module.view.renderTranslationCardBody(card, accumulated + fullContent);
            } : null;

            try {
                // 用户主动触发，队列优先处理
                const translation = await this.module.translateText(text, onStream, signal, true);
                if (epoch !== this.sessionEpoch) return;
                if (!translation) {
                    this.module.view.setTranslationCardState(card, 'failed');
                    this.markRetryable(element);
                    return;
                }
                this.module.view.finalizeTranslationCard(card, translation);
            } catch (error) {
                if (epoch !== this.sessionEpoch) return;
                const message = (error && error.message) || '';
                const isFatal = (error && error.code === 'AI_RUNTIME_NOT_LOADED')
                    || /translation_not_configured|未配置翻译模型|请重新加载扩展/.test(message);
                this.module.view.removeTranslationCard(card);
                this.markRetryable(element);
                if (isFatal && message) {
                    this.module.notification?.error?.(message);
                }
            }
        }

        markRetryable(element) {
            if (!element) return;
            if (element.dataset) delete element.dataset.nwsParaTranslated;
            this.pendingElements.delete(element);
        }

        canStream(text) {
            const config = this.module.config || {};
            if ((config.service || 'ai') !== 'ai') return false;
            const maxChunkSize = config.maxChunkSize || 2000;
            if (this.module.service && typeof this.module.service.splitTextIntoChunks === 'function') {
                try {
                    return this.module.service.splitTextIntoChunks(text, maxChunkSize).length === 1;
                } catch (error) {
                    return text.length <= maxChunkSize;
                }
            }
            return text.length <= maxChunkSize;
        }
    }

    if (!window.NWSModules) {
        window.NWSModules = {};
    }
    window.NWSModules.ParagraphManager = ParagraphManager;
})();