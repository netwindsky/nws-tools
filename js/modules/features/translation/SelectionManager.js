/**
 * SelectionManager.js - 划词翻译管理器
 * 负责处理鼠标划词事件、调用翻译服务并控制 Tooltip 显示
 */

(function() {
    'use strict';

    const translate = (key, placeholders, fallback) => {
        return window.I18nService?.t(key, placeholders, fallback) || fallback;
    };

    class SelectionManager {
        constructor(moduleInstance) {
            this.module = moduleInstance;
            this._utils = null;
            
            this.view = this.module.view;
            this.service = this.module.service;
            
            this.selectionListener = null;
            this.debounceTimer = null;
            this.debounceDelay = 500; // 默认 500ms 防抖
            this.isActive = false;
            
            // 重复内容检测
            this.lastTranslatedText = '';
            this.lastTranslateTime = 0;
            this.duplicateTimeWindow = 3000; // 3 秒内相同文本不重复翻译
        }

        get utils() {
            if (!this._utils) {
                if (window.NWSModules?.TranslationUtils) {
                    this._utils = new window.NWSModules.TranslationUtils(() => this.module.config);
                } else {
                    console.error('[SelectionManager] TranslationUtils missing');
                    this._utils = {
                        normalizeText: t => t,
                        shouldTranslateText: () => false,
                        isSkippableElement: () => true
                    };
                }
            }
            return this._utils;
        }

        enable() {
            if (this.isActive) return;
            this.isActive = true;
            
            // 绑定事件
            this.selectionListener = this.handleSelectionMouseUp.bind(this);
            const safeAdd = window.NWSModules?.utils?.safeAddEventListener || ((el, ev, h, opt) => el.addEventListener(ev, h, opt));
            safeAdd(document, 'mouseup', this.selectionListener, true);
        }

        disable() {
            if (!this.isActive) return;
            this.isActive = false;
            
            // 清除防抖定时器
            if (this.debounceTimer) {
                clearTimeout(this.debounceTimer);
                this.debounceTimer = null;
            }
            
            // 解绑事件
            if (this.selectionListener) {
                const safeRemove = window.NWSModules?.utils?.safeRemoveEventListener || ((el, ev, h, opt) => el.removeEventListener(ev, h, opt));
                safeRemove(document, 'mouseup', this.selectionListener, true);
                this.selectionListener = null;
            }
            
            // 隐藏 UI
            this.view?.hideTooltip();
        }

        async handleSelectionMouseUp(event) {
            // 如果 Tooltip 已经显示，并且在 Tooltip 内部点击，忽略
            if (this.view?.isTooltipVisible && this.view.isTooltipVisible()) {
                if (this.isNwsElement(event.target)) {
                    console.log('[SelectionManager] 在 Tooltip 内部点击，忽略');
                    return;
                }
            }
            
            // 清除之前的防抖定时器
            if (this.debounceTimer) {
                clearTimeout(this.debounceTimer);
                this.debounceTimer = null;
            }
            
            // 设置新的防抖定时器
            this.debounceTimer = setTimeout(async () => {
                await this.doTranslate(event);
            }, this.debounceDelay);
        }

        async doTranslate(event) {
            // 再次检查配置，确保实时性
            const config = this.module.config;
            if (!this.isActive || !config?.enableSelectionTranslation) {
                console.log('[SelectionManager] 划词翻译未启用或配置无效', { isActive: this.isActive, enableSelectionTranslation: config?.enableSelectionTranslation });
                return;
            }

            const selection = window.getSelection();
            if (!selection || selection.isCollapsed) {
                console.log('[SelectionManager] 没有选中文本');
                return;
            }

            const text = selection.toString().trim();
            console.log('[SelectionManager] 选中文本:', text);
            
            // 检查是否是重复内容（防抖 + 时间窗口内相同文本）
            const now = Date.now();
            if (text === this.lastTranslatedText && (now - this.lastTranslateTime) < this.duplicateTimeWindow) {
                console.log('[SelectionManager] 跳过重复翻译:', text);
                return;
            }
            
            // 使用 Utils 检查文本是否有效
            // 划词翻译使用宽松的过滤规则（shouldTranslateSelectedText）
            // 尊重用户选择，只过滤无意义内容
            const shouldTranslate = this.utils.shouldTranslateSelectedText(text);
            console.log('[SelectionManager] 是否应该翻译:', shouldTranslate);
            if (!shouldTranslate) return;

            const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
            if (!range) {
                console.log('[SelectionManager] 无法获取选区范围');
                return;
            }

            const rect = range.getBoundingClientRect();
            if (!rect || rect.width === 0 || rect.height === 0) {
                console.log('[SelectionManager] 选区范围无效');
                return;
            }

            // 检查点击位置是否在插件 UI 内
            if (this.isNwsElement(event.target)) {
                console.log('[SelectionManager] 点击在插件元素内');
                return;
            }

            // 计算 Tooltip 位置
            const position = this.clampTooltipPosition(
                rect.left + window.scrollX,
                rect.bottom + window.scrollY + 8
            );

            // 显示"正在翻译..."，传入原文
            this.view.showTooltip(position.x, position.y, translate('translation_translating', null, '正在翻译...'), text);

            try {
                // 调用翻译服务（支持流式）
                const onStream = (chunk, fullContent) => {
                    const displayResult = fullContent.replace(/\s*%%\s*/g, '\n\n');
                    this.view.updateTooltip(displayResult, text);
                };
                
                const result = await this.module.translateText(text, onStream, null, true);
                const displayResult = result ? result.replace(/\s*%%\s*/g, '\n\n') : translate('translation_result_empty', null, '翻译结果为空');
                this.view.updateTooltip(displayResult, text);
                
                // 记录翻译信息，用于防重复
                this.lastTranslatedText = text;
                this.lastTranslateTime = Date.now();
            } catch (e) {
                console.error('[SelectionManager] Translation failed:', e);
                this.view.updateTooltip(translate('translation_failed', null, '翻译失败，请稍后重试'));
            }
        }

        isNwsElement(element) {
            return this.utils.isSkippableElement(element);
        }

        clampTooltipPosition(x, y) {
            const padding = 12;
            const maxX = window.scrollX + window.innerWidth - padding;
            const maxY = window.scrollY + window.innerHeight - padding;
            return {
                x: Math.min(x, maxX),
                y: Math.min(y, maxY)
            };
        }
    }

    if (!window.NWSModules) {
        window.NWSModules = {};
    }
    window.NWSModules.SelectionManager = SelectionManager;
})();
