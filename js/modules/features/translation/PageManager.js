/**
 * PageManager.js - 全页翻译管理器
 * 负责页面 DOM 遍历、动态内容监听及全页翻译块的注入与管理
 */

(function() {
    'use strict';

    class PageManager {
        constructor(moduleInstance) {
            this.module = moduleInstance;
            
            if (window.NWSModules?.TranslationUtils) {
                this.utils = new window.NWSModules.TranslationUtils(() => this.module.config);
            } else {
                console.error('[PageManager] TranslationUtils missing');
                this.utils = {
                    normalizeText: t => t,
                    isSkippableElement: () => true,
                    shouldTranslateText: () => false,
                    isElementActuallyVisible: () => false
                };
            }
            
            this.view = this.module.view;
            
            this.observer = null;
            this.intersectionObserver = null;
            this.processedNodes = new WeakSet();
            this.pendingElements = new Set();
            this.processingTimer = null;
            this.isObserving = false;

            // 会话控制：epoch 单调递增，stop 时 abort 在途请求
            this.translationEpoch = 0;
            this.requestController = null;

            // 配置级错误锁存：同一 epoch 内只提示一次，之后不再创建卡片
            this.fatalError = null;
            this._fatalNotifiedEpoch = -1;
            
            // SPA URL 监听
            this.lastUrl = location.href;
            this.urlCheckInterval = null;
        }

        /**
         * 启动全页翻译
         * @param {string} mode - 'bilingual' | 'replacement'
         */
        start(mode = 'bilingual') {
            if (this.isObserving) return;
            this.isObserving = true;
            this.translationEpoch += 1;
            this.fatalError = null;
            this._fatalNotifiedEpoch = -1;
            this.requestController = typeof AbortController !== 'undefined' ? new AbortController() : null;
            this.processedNodes = new WeakSet();

            // 1. 启动 IntersectionObserver
            this.setupIntersectionObserver();

            // 2. 初始全量扫描
            this.processElements(document.body);

            // 3. 启动 MutationObserver 监听动态内容
            this.setupMutationObserver();

            // 4. 启动 SPA URL 监听
            this.startUrlCheck();

            // 5. 显示状态通知
            if (this.module.notification) {
                // 可选：通知用户翻译已开始
            }
        }

        /**
         * 停止全页翻译并清理
         */
        stop() {
            this.translationEpoch += 1;
            if (this.requestController) {
                try { this.requestController.abort(); } catch (e) { /* noop */ }
                this.requestController = null;
            }
            this.isObserving = false;
            
            if (this.observer) {
                this.observer.disconnect();
                this.observer = null;
            }
            if (this.intersectionObserver) {
                this.intersectionObserver.disconnect();
                this.intersectionObserver = null;
            }
            if (this.processingTimer) {
                clearTimeout(this.processingTimer);
                this.processingTimer = null;
            }
            if (this.urlCheckInterval) {
                clearInterval(this.urlCheckInterval);
                this.urlCheckInterval = null;
            }
            
            this.pendingElements.clear();
            
            // 清理已注入的翻译块 (通过 View)
            this.view?.removeAllTranslationBlocks();
            
            // 清除已处理标记，以便下次重新开启时能重新翻译
            this.processedNodes = new WeakSet();
        }

        setupIntersectionObserver() {
            if (this.intersectionObserver) this.intersectionObserver.disconnect();
            
            this.intersectionObserver = new IntersectionObserver((entries) => {
                const visibleElements = [];
                for (const entry of entries) {
                    if (entry.isIntersecting) {
                        visibleElements.push(entry.target);
                        this.intersectionObserver.unobserve(entry.target);
                    }
                }
                if (visibleElements.length > 0) {
                    console.log(`[PageManager] IntersectionObserver: ${visibleElements.length} 个元素进入视口`);
                    visibleElements.forEach(el => this.processElement(el));
                }
            }, {
                rootMargin: '200px 0px', // 提前 200px 加载
                threshold: 0.01
            });
        }

        setupMutationObserver() {
            if (this.observer) this.observer.disconnect();
            
            this.observer = new MutationObserver((mutations) => {
                if (!this.isObserving) return;
                
                let shouldProcess = false;
                for (const mutation of mutations) {
                    if (mutation.type === 'childList') {
                        for (const node of mutation.addedNodes) {
                            if (node.nodeType === Node.ELEMENT_NODE && !this.utils.isSkippableElement(node)) {
                                this.pendingElements.add(node);
                                shouldProcess = true;
                            } else if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
                                // 文本节点变动通常意味着父元素内容更新
                                if (node.parentElement && !this.utils.isSkippableElement(node.parentElement)) {
                                    this.pendingElements.add(node.parentElement);
                                    shouldProcess = true;
                                }
                            }
                        }
                    } else if (mutation.type === 'characterData') {
                         if (mutation.target.parentElement && !this.utils.isSkippableElement(mutation.target.parentElement)) {
                             this.pendingElements.add(mutation.target.parentElement);
                             shouldProcess = true;
                         }
                    }
                }

                if (shouldProcess) {
                    this.scheduleProcessing();
                }
            });

            this.observer.observe(document.body, {
                childList: true,
                subtree: true,
                characterData: true
            });
        }

        scheduleProcessing() {
            // 节流：已有计时器就不再重置，持续变更时才不会永远等不到执行
            if (this.processingTimer) return;
            this.processingTimer = setTimeout(() => {
                this.processingTimer = null;
                this.processPendingElements();
            }, 1000);
        }

        processPendingElements() {
            if (!this.isObserving) return;
            const elements = Array.from(this.pendingElements);
            this.pendingElements.clear();
            
            for (const el of elements) {
                // 检查是否仍在文档中
                if (document.body.contains(el)) {
                    this.processElements(el);
                }
            }
        }

        processElements(root) {
            if (!root || this.utils.isSkippableElement(root)) return;
            if (root.closest && root.closest('.nws-bilingual-wrapper, .nws-translation-style')) return;
            
            // 如果是大容器，遍历子节点
            const walker = document.createTreeWalker(
                root,
                NodeFilter.SHOW_ELEMENT,
                {
                    acceptNode: (node) => {
                        if (this.utils.isSkippableElement(node)) return NodeFilter.FILTER_REJECT;
                        // 已有译文卡片/双语包装的元素不再进入翻译流程（防二次翻译）
                        if (node.closest && node.closest('.nws-bilingual-wrapper, .nws-translation-style')) return NodeFilter.FILTER_REJECT;
                        // 如果元素本身是叶子节点容器（包含文本），或者是需要独立翻译的块
                        if (this.hasDirectText(node)) {
                            return NodeFilter.FILTER_ACCEPT;
                        }
                        return NodeFilter.FILTER_SKIP; // 继续遍历子节点
                    }
                }
            );

            const nodesToProcess = [];
            // 检查根节点本身
            if (this.hasDirectText(root)) nodesToProcess.push(root);
            
            while (walker.nextNode()) {
                nodesToProcess.push(walker.currentNode);
            }

            nodesToProcess.forEach(node => {
                if (this.utils.isElementActuallyVisible(node)) {
                    // 加入视口观察，可见时才翻译
                    this.intersectionObserver.observe(node);
                }
            });
        }

        hasDirectText(element) {
            for (const child of element.childNodes) {
                if (child.nodeType === Node.TEXT_NODE && child.textContent.trim()) {
                    return true;
                }
            }
            return false;
        }

        notifyFatal(error) {
            const epoch = this.translationEpoch;
            if (this._fatalNotifiedEpoch === epoch) return;
            this._fatalNotifiedEpoch = epoch;
            const message = (error && error.message) ? error.message : '翻译不可用';
            try {
                this.module.notification?.show(message);
            } catch (e) {
                console.warn('[PageManager] 致命错误提示失败:', e);
            }
        }

        processElement(element) {
            if (element.closest && element.closest('.nws-bilingual-wrapper, .nws-translation-style')) return;
            if (this.processedNodes.has(element)) return;
            this.processedNodes.add(element);

            // 获取文本节点项
            const textItems = this.getTextItems(element);
            if (!textItems.length) return;

            // 执行翻译
            const originalText = textItems.map(item => item.original).join('\n\n'); // 简单合并，或根据布局复杂处理
            // 注意：合并翻译可能会丢失对应关系，对于精细排版，建议逐个或按段落翻译。
            // 原始逻辑通常是按块翻译。这里为了简化，我们逐个文本节点处理或者按 Block 处理。
            // 为了效果最好，我们通常把一个 Block (如 p, div, h1) 内的所有文本合并翻译，然后展示在旁边或下方。

            // 修正：我们应该翻译整个元素的聚合文本
            const fullText = textItems.map(i => i.normalized).join('\n');
            // 页面翻译使用严格的过滤规则（shouldTranslateText）
            if (!this.utils.shouldTranslateText(fullText)) return;

            // 配置级错误锁存：已锁存则不再创建卡片；否则前置校验运行时配置
            if (this.fatalError) return;
            try {
                this.module.ensureModelConfigured();
            } catch (error) {
                this.fatalError = error;
                this.notifyFatal(error);
                return;
            }

            // 文本有效性与过滤检查通过后，先创建"正在翻译"占位卡片
            const card = this.view && typeof this.view.createTranslationCard === 'function'
                ? this.view.createTranslationCard(element)
                : null;

            // 记录会话：epoch 变化或停止后回调不再写 DOM
            const epoch = this.translationEpoch;
            const signal = this.requestController ? this.requestController.signal : null;

            // 仅 AI 且单 chunk 时启用流式填充
            const serviceName = this.module.config.service || 'ai';
            const maxChunkSize = this.module.config.maxChunkSize || 2000;
            let canStream = serviceName === 'ai';
            try {
                if (canStream && this.module.service && typeof this.module.service.splitTextIntoChunks === 'function') {
                    canStream = this.module.service.splitTextIntoChunks(fullText, maxChunkSize).length === 1;
                } else if (canStream) {
                    canStream = fullText.length <= maxChunkSize;
                }
            } catch (e) {
                canStream = false;
            }

            // 流式回调（含跨 chunk 快照重置兜底）
            let accumulated = '';
            let lastSnapshot = '';
            const onStream = canStream ? (chunk, fullContent) => {
                if (epoch !== this.translationEpoch || !this.isObserving) return;
                if (typeof fullContent !== 'string') return;
                if (lastSnapshot && fullContent.length < lastSnapshot.length) {
                    accumulated += lastSnapshot;
                }
                lastSnapshot = fullContent;
                if (card) this.view.renderTranslationCardBody(card, accumulated + fullContent);
            } : null;

            // 不等待翻译完成，直接返回，让 TranslationModule 的队列系统并发处理
            this.module.translateText(fullText, onStream, signal)
                .then((translation) => {
                    if (epoch !== this.translationEpoch || !this.isObserving) return;
                    console.log(`[PageManager] 翻译完成: 文本="${fullText.substring(0, 50)}..."`);
                    if (!translation) {
                        if (card) this.view.setTranslationCardState(card, 'failed');
                        return;
                    }
                    if (card) {
                        this.view.finalizeTranslationCard(card, translation);
                    } else {
                        const mode = this.module.config.translationMode || 'bilingual';
                        this.view.applyBilingualTranslation(element, translation);
                    }
                })
                .catch((error) => {
                    if (epoch !== this.translationEpoch || !this.isObserving) return;
                    console.warn('[PageManager] Translation failed for element:', element, error);
                    const message = (error && error.message) || '';
                    const isFatal = (error && error.code === 'AI_RUNTIME_NOT_LOADED')
                        || /translation_not_configured|未配置翻译模型|请重新加载扩展/.test(message);
                    if (isFatal) {
                        this.fatalError = error;
                        this.notifyFatal(error);
                        if (card && this.view && typeof this.view.removeTranslationCard === 'function') {
                            this.view.removeTranslationCard(card);
                        }
                        return;
                    }
                    if (card) this.view.setTranslationCardState(card, 'failed');
                });
        }

        getTextItems(element) {
            const items = [];
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
                acceptNode: (node) => {
                    if (this.utils.isSkippableElement(node.parentElement)) return NodeFilter.FILTER_REJECT;
                    return node.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
                }
            });

            while (walker.nextNode()) {
                const node = walker.currentNode;
                items.push({
                    node: node,
                    original: node.textContent,
                    normalized: this.utils.normalizeText(node.textContent)
                });
            }
            return items;
        }

        startUrlCheck() {
            if (this.urlCheckInterval) clearInterval(this.urlCheckInterval);
            this.urlCheckInterval = setInterval(() => {
                if (location.href !== this.lastUrl) {
                    this.lastUrl = location.href;
                    this.handleUrlChange();
                }
            }, 1000);
        }

        handleUrlChange() {
            // URL 变化，通常意味着页面内容重置
            // 重新扫描页面
            setTimeout(() => {
                if (this.isObserving) {
                    this.processElements(document.body);
                }
            }, 1500); // 等待新页面渲染
        }
    }

    if (!window.NWSModules) {
        window.NWSModules = {};
    }
    window.NWSModules.PageManager = PageManager;
})();