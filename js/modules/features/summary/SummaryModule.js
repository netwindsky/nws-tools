(function() {
    'use strict';
    
    let ModuleBase;
    if (window.NWSModules) {
        ModuleBase = window.NWSModules.get('ModuleBase');
    }
    
    const t = (key, placeholders, fallback) => {
        const value = window.I18nService?.t ? window.I18nService.t(key, placeholders, fallback) : fallback;
        return value || fallback || key;
    };
    
    class SummaryModule extends ModuleBase {
        constructor(name, options = {}) {
            super(name, {
                version: '1.0.0',
                dependencies: ['ChromeSettingsModule', 'NotificationModule'],
                defaultConfig: {
                    enabled: true,
                    targetLanguage: '中文',
                    ollamaEndpoint: '',
                    defaultModel: '',
                    apiKey: ''
                },
                ...options
            });
            this.configManager = null;
            this.view = null;
            this.service = null;
            this.runtimeMissing = false;
        }

        async onInitialize() {
            this.chromeSettings = window.NWSModules?.ChromeSettingsModule;
            this.notification = window.NWSModules?.NotificationModule;

            const ConfigManager = window.ConfigManager;
            this.configManager = new ConfigManager(
                this.chromeSettings,
                this.name,
                this.defaultConfig
            );

            this.config = await this.configManager.load();

            // 通用迁移：把旧版 Ollama 原生 /api/generate 接口规范为 OpenAI 兼容接口
            await this.normalizeLegacyEndpointConfig();

            // 从设置解析生效的模型（不重引入默认端口，仅同步用户已配置的模型）
            await this.syncModelFromSettings();

            // 监听设置变化，避免仅在页面刷新后才生效
            this.setupStorageListener();

            const SummaryService = window.NWSModules?.SummaryService || window.NWSModules?.get?.('SummaryService');
            if (SummaryService) {
                this.service = new SummaryService({
                    getConfig: () => this.config,
                    refreshConfig: () => this.syncModelFromSettings()
                });
            }
            const SummaryView = window.NWSModules?.SummaryView || window.NWSModules?.get?.('SummaryView');
            if (SummaryView) {
                this.view = new SummaryView({
                    uiManager: window.uiManager,
                    safeQuerySelector: window.DOMHelper?.safeQuerySelector
                });
            }
        }

        // ==================== 模型解析与存储监听 ====================

        /**
         * 旧版 /api/generate 接口规范化（只处理旧数据，不引入任何默认端点）
         */
        async normalizeLegacyEndpointConfig() {
            const endpoint = String(this.config?.ollamaEndpoint || '').trim();
            if (!endpoint.endsWith('/api/generate')) return false;

            const AIModelConfig = window.AIModelConfig;
            if (!AIModelConfig || typeof AIModelConfig.normalizeLegacyEndpoint !== 'function') return false;

            const normalized = AIModelConfig.normalizeLegacyEndpoint(endpoint);
            if (!normalized || normalized === this.config.ollamaEndpoint) return false;

            this.config = { ...this.config, ollamaEndpoint: normalized };
            await this.configManager.updateAndSave({ ollamaEndpoint: normalized });
            return true;
        }

        /**
         * 从设置解析生效的模型配置
         * - 优先 summarySettings.defaultModel，失效时回退 translationSettings.defaultModel
         * - 仍无精确命中时使用 aiModelSettings 的首个模型
         * - models 为空时保留旧 endpoint，不覆盖
         */
        async syncModelFromSettings() {
            const AIModelConfig = window.AIModelConfig;
            if (!AIModelConfig) {
                this.runtimeMissing = true;
                console.error('[SummaryModule] AIModelConfig 未加载：请重新加载扩展并刷新页面');
                return false;
            }
            this.runtimeMissing = false;

            let settings = {};
            try {
                if (typeof chrome !== 'undefined' && chrome.storage?.sync) {
                    settings = (await chrome.storage.sync.get([
                        'summarySettings',
                        'translationSettings',
                        'aiModelSettings'
                    ])) || {};
                }
            } catch (error) {
                console.warn('[SummaryModule] 读取模型设置失败:', error);
                return false;
            }

            const summarySettings = settings.summarySettings || {};
            const translationSettings = settings.translationSettings || {};
            const updates = {};

            const language = String(summarySettings.language || '').trim();
            if (language) updates.targetLanguage = language;

            const models = AIModelConfig && typeof AIModelConfig.normalizeModels === 'function'
                ? AIModelConfig.normalizeModels(settings.aiModelSettings)
                : [];

            if (Array.isArray(models) && models.length > 0) {
                const summaryPreferred = String(summarySettings.defaultModel || '').trim();
                const translationPreferred = String(translationSettings.defaultModel || '').trim();
                const findExact = (name) => {
                    if (!name) return null;
                    return models.find((m) => m && String(m.modelname || '').trim() === name) || null;
                };

                let selected = findExact(summaryPreferred) || findExact(translationPreferred);
                if (!selected && AIModelConfig && typeof AIModelConfig.pickModel === 'function') {
                    selected = AIModelConfig.pickModel(models, summaryPreferred || translationPreferred || '') || null;
                }
                if (!selected) selected = models[0];

                if (selected) {
                    const endpoint = AIModelConfig && typeof AIModelConfig.buildChatEndpoint === 'function'
                        ? AIModelConfig.buildChatEndpoint(selected.baseurl)
                        : String(selected.baseurl || '').trim();
                    updates.defaultModel = String(selected.modelname || '').trim();
                    updates.ollamaEndpoint = String(endpoint || '').trim();
                    updates.apiKey = String(selected.apikey || '');
                }
            }

            if (Object.keys(updates).length === 0) return false;

            this.config = { ...this.config, ...updates };
            await this.configManager.updateAndSave(updates);
            return true;
        }

        /**
         * 监听 sync 区设置变化并重新解析模型配置
         * - 本模块只写 SummaryModule 键，不在监听之列，不会自触发循环
         */
        setupStorageListener() {
            if (this.storageListenerInstalled) return;
            if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;

            this.storageListener = (changes, namespace) => {
                if (namespace !== 'sync' || !changes) return;
                if (!changes.aiModelSettings && !changes.summarySettings && !changes.translationSettings) return;
                this.syncModelFromSettings().catch((error) => {
                    console.warn('[SummaryModule] 模型设置变更解析失败:', error);
                });
            };
            chrome.storage.onChanged.addListener(this.storageListener);
            this.storageListenerInstalled = true;
        }

        /**
         * 请求前刷新运行时配置：
         * - 已初始化：重新从设置解析模型（防止仅页面刷新/扩展重载后滞后）
         * - 未初始化（初始化时序竞态）：先补一次 initialize 再刷新
         */
        async ensureRuntimeConfig() {
            if (this.configManager) {
                try {
                    await this.syncModelFromSettings();
                } catch (error) {
                    console.warn('[SummaryModule] 刷新模型配置失败', error);
                }
                return;
            }

            if (typeof this.initialize === 'function' && !this.initialized) {
                try {
                    await this.initialize();
                } catch (error) {
                    console.warn('[SummaryModule] 自动初始化失败', error);
                }
                if (this.configManager) {
                    try {
                        await this.syncModelFromSettings();
                    } catch (error) {
                        console.warn('[SummaryModule] 刷新模型配置失败', error);
                    }
                }
            }
        }

        /**
         * 请求前确认已解析出可用端点与模型，避免向空地址发起请求
         */
        ensureConfigured() {
            if (this.runtimeMissing || !window.AIModelConfig) {
                const error = new Error(t('ai_runtime_not_loaded', null, '扩展组件未加载，请在 chrome://extensions 重新加载扩展并刷新页面'));
                error.code = 'AI_RUNTIME_NOT_LOADED';
                throw error;
            }

            const endpoint = String(this.config?.ollamaEndpoint || '').trim();
            const model = String(this.config?.defaultModel || '').trim();
            if (endpoint && model) return;

            const error = new Error(t('summary_not_configured', null, '未配置总结模型，请在设置中选择 AI 模型'));
            error.code = 'SUMMARY_NOT_CONFIGURED';
            throw error;
        }

        extractPageContent() {
            const elementsToSkip = [
                'script', 'style', 'noscript', 'iframe', 'nav', 'footer',
                'header', '[role="banner"]', '[role="navigation"]', '[role="complementary"]',
                '.nws-toolbar', '.nws-sidebar', '.nws-modern-modal'
            ];

            const content = [];
            const walker = document.createTreeWalker(
                document.body,
                NodeFilter.SHOW_TEXT,
                {
                    acceptNode: function(node) {
                        if (node.parentElement && 
                            elementsToSkip.some(selector => 
                                node.parentElement.closest(selector))) {
                            return NodeFilter.FILTER_REJECT;
                        }
                        return node.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
                    }
                }
            );

            while (walker.nextNode()) {
                content.push(walker.currentNode.textContent.trim());
            }

            return content.join(' ').replace(/\s+/g, ' ').trim();
        }

        async summarizePage() {
            // 防止重复调用
            if (this.isSummarizing) {
                console.log('[SummaryModule] 正在生成摘要中，跳过重复请求');
                return;
            }
            this.isSummarizing = true;

            // 请求前刷新运行时配置（补齐初始化竞态 / 扩展重载后的模型解析滞后）
            await this.ensureRuntimeConfig();

            const loadingState = this.view?.createLoadingOverlay(t('summary_loading_generating', null, '正在生成页面摘要...'));
            
            try {
                // 首先打开 Chrome Side Panel
                await this.openSidePanel();

                // 未解析出可用模型时不发起请求
                this.ensureConfigured();

                const content = this.extractPageContent();
                if (loadingState) {
                    this.view.updateProgress(loadingState, '30%', t('summary_loading_analyzing', null, '正在分析页面内容...'));
                }
                
                // 使用流式模式生成摘要
                let fullSummary = '';
                const onStream = (chunk, fullContent) => {
                    fullSummary = fullContent;
                    // 实时发送流式内容到 Side Panel
                    this.sendStreamToSidePanel(chunk, fullContent, false);
                };
                
                const summary = this.service ? await this.service.summarizeContent(content, onStream) : '';
                
                if (loadingState) {
                    this.view.updateProgress(loadingState, '100%', t('summary_loading_done', null, '摘要生成完成！'));
                }

                setTimeout(() => {
                    this.view?.removeLoadingOverlay(loadingState);

                    // 发送最终完成消息
                    this.sendStreamToSidePanel('', summary, true);
                    this.isSummarizing = false;
                }, 500);
                
            } catch (error) {
                this.isSummarizing = false;
                this.view?.removeLoadingOverlay(loadingState);
                console.error('[SummaryModule] 生成摘要失败:', error);
                
                // 构建详细错误信息
                let errorMessage = t('panel_error_generation', [error.message || ''], '生成摘要失败：');
                if (error.code === 'SUMMARY_NOT_CONFIGURED') {
                    errorMessage = error.message;
                } else if (error.message) {
                    if (error.message.includes('fetch')) {
                        errorMessage = t('summary_error_connection', [this.config?.ollamaEndpoint || ''], '无法连接到 AI 服务\n\n请检查：\n1. 服务是否已启动\n2. 端点地址是否正确（当前：$1）\n3. 网络或防火墙是否阻止了连接');
                    } else if (error.message.includes('404')) {
                        errorMessage = t('summary_error_model_not_found', [this.config?.defaultModel || ''], 'AI 模型未找到\n\n请检查：\n1. 模型是否已加载或下载\n2. 模型名称是否正确（当前：$1）\n3. 服务端是否已提供该模型');
                    } else if (error.message.includes('500')) {
                        errorMessage = t('summary_error_server', null, 'AI 服务内部错误\n\n请检查服务端日志并确认模型配置');
                    } else {
                        errorMessage = t('panel_error_generation', [error.message], '生成摘要失败：') + error.message;
                    }
                }
                
                // 发送错误信息到 Side Panel
                this.sendSummaryToSidePanel('## ❌ ' + t('toolsbar_error_title', null, '错误') + '\n\n' + errorMessage + '\n\n---\n\n**' + t('summary_error_debug_title', null, '调试信息：') + '**\n- ' + t('summary_error_debug_type', null, '错误类型：') + error.name + '\n- ' + t('summary_error_debug_detail', null, '错误详情：') + error.message);
                
                if (window.showErrorNotification) {
                    window.showErrorNotification(t('summary_error_check_panel', null, '生成摘要失败，请查看 Side Panel 中的详细错误信息'));
                }
            }
        }

        async openSidePanel() {
            return new Promise((resolve, reject) => {
                if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
                    chrome.runtime.sendMessage({ action: 'openSidePanel' }, (response) => {
                        if (chrome.runtime.lastError) {
                            console.error('[SummaryModule] 打开 Side Panel 失败:', chrome.runtime.lastError);
                            reject(chrome.runtime.lastError);
                        } else if (response && response.success) {
                            resolve();
                        } else {
                            reject(new Error(t('summary_error_side_panel_failed', null, '打开 Side Panel 失败')));
                        }
                    });
                } else {
                    reject(new Error(t('summary_error_runtime_unavailable', null, 'Chrome runtime 不可用')));
                }
            });
        }

        sendSummaryToSidePanel(summary) {
            const message = {
                type: 'pageSummary',
                summary: summary
            };

            console.log('[SummaryModule] 开始发送摘要到 Side Panel');

            const trySendMessage = (retries = 3) => {
                if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
                    console.log('[SummaryModule] 尝试发送消息，剩余重试次数:', retries);
                    
                    // 通过 background script 转发消息到 Side Panel
                    chrome.runtime.sendMessage({
                        action: 'forwardToSidePanel',
                        data: message
                    }, (response) => {
                        console.log('[SummaryModule] 消息响应:', response, chrome.runtime.lastError);
                        
                        if (chrome.runtime.lastError) {
                            console.log('[SummaryModule] 发送消息失败，重试中...', chrome.runtime.lastError.message);
                            if (retries > 0) {
                                setTimeout(() => trySendMessage(retries - 1), 500);
                            }
                        } else {
                            console.log('[SummaryModule] 摘要已发送到 Side Panel');
                        }
                    });
                } else {
                    console.log('[SummaryModule] Chrome runtime 不可用');
                }
            };

            // 延迟发送，确保 Side Panel 已加载
            setTimeout(() => trySendMessage(), 1000);
        }

        sendStreamToSidePanel(chunk, fullContent, isDone) {
            const message = {
                type: 'pageSummaryStream',
                chunk: chunk,
                fullContent: fullContent,
                isDone: isDone
            };

            // 直接发送，不重试，因为流式消息会频繁发送
            if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
                chrome.runtime.sendMessage({
                    action: 'forwardToSidePanel',
                    data: message
                }).catch(() => {});
            }
        }
    }

    if (window.NWSModules) {
        window.NWSModules.SummaryModule = SummaryModule;
    }
})();
