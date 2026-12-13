/**
 * TranslationModule.js - 页面翻译与摘要模块
 * 提供页面内容提取、智能翻译及 AI 摘要功能
 * 
 * 重构说明：
 * - 核心逻辑已拆分为 SelectionManager (划词翻译) 和 PageManager (全页翻译)
 * - 本模块保留作为 Facade，负责配置管理、服务协调及缓存队列控制
 */

(function() {
    'use strict';
    
    let ModuleBase;
    if (window.NWSModules) {
        ModuleBase = window.NWSModules.get('ModuleBase');
    }
    
    class TranslationModule extends ModuleBase {
        constructor(name, options = {}) {
            super(name, {
                version: '1.1.0',
                dependencies: ['ChromeSettingsModule', 'NotificationModule'],
                enabled: true,
                defaultConfig: {
                    enabled: false,
                    enablePageTranslation: false,
                    targetLanguage: '中文',
                    service: 'ai',
                    ollamaEndpoint: '',
                    defaultModel: '',
                    apiKey: '',
                    maxChunkSize: 2000,
                    translationMode: 'bilingual',
                    enableSelectionTranslation: true,
                    enableViewportTranslation: true,
                    enableParagraphTranslation: true,
                    concurrentLimit: 1,
                    viewportMargin: '120px',
                    minTextLength: 2
                },
                ...options
            });
            
            this.configManager = null;
            this.styleManager = window.styleManager || window.StyleManager?.getInstance?.() || null;
            
            // 缓存与队列系统
            this.queue = [];
            this.activeRequests = 0;
            this.translationCache = new Map();
            this.cacheKey = 'nws_translation_cache';
            this.CACHE_LIMIT = 5000;
            this.storage = null;
            this.saveCacheTimer = null;
            
            // 子管理器
            this.selectionManager = null;
            this.pageManager = null;
            this.paragraphManager = null;
            
            this.isActive = false;
            this.isCoolingDown = false;
            this.runtimeMissing = false;
            this._lastNotifiedTranslationActive = undefined;
        }

        async onInitialize() {
            this.chromeSettings = window.NWSModules?.ChromeSettingsModule;
            this.notification = window.NWSModules?.NotificationModule;

            // 0. 初始化 Utils
            if (window.NWSModules.TranslationUtils) {
                this.utils = new window.NWSModules.TranslationUtils(() => this.config);
            }

            // 1. 初始化配置管理
            const ConfigManager = window.ConfigManager;
            this.configManager = new ConfigManager(
                this.chromeSettings,
                this.name,
                this.defaultConfig
            );

            this.config = await this.configManager.load();

            // 从 translationSettings 加载配置（设置页面保存的位置）
            if (this.chromeSettings) {
                const translationSettings = await this.chromeSettings.getStorage('translationSettings', 'sync');
                if (translationSettings) {
                    const langMap = {
                        'zh': '中文',
                        'en': 'English',
                        'ja': '日本語',
                        'ko': '한국어'
                    };
                    const updates = {};
                    if (translationSettings.defaultLanguage) {
                        updates.targetLanguage = langMap[translationSettings.defaultLanguage] || translationSettings.defaultLanguage;
                    }
                    if (translationSettings.service) updates.service = translationSettings.service;
                    if (translationSettings.defaultModel !== undefined) updates.defaultModel = translationSettings.defaultModel;
                    if (translationSettings.translationMode) updates.translationMode = translationSettings.translationMode;
                    if (translationSettings.concurrentLimit !== undefined) updates.concurrentLimit = translationSettings.concurrentLimit;
                    if (translationSettings.enableSelectionTranslation !== undefined) updates.enableSelectionTranslation = translationSettings.enableSelectionTranslation;
                    if (translationSettings.enableViewportTranslation !== undefined) updates.enableViewportTranslation = translationSettings.enableViewportTranslation;
                    if (translationSettings.enableParagraphTranslation !== undefined) updates.enableParagraphTranslation = translationSettings.enableParagraphTranslation;

                    if (Object.keys(updates).length > 0) {
                        await this.configManager.updateAndSave(updates);
                    }
                }
            }

            // 兼容性迁移：如果 enablePageTranslation 未定义，则继承 enabled 的状态
            if (this.config.enablePageTranslation === undefined) {
                const shouldEnablePage = this.config.enabled;
                await this.configManager.updateAndSave({
                    enablePageTranslation: shouldEnablePage,
                    enabled: shouldEnablePage || this.config.enableSelectionTranslation
                });
            } else {
                if ((this.config.enablePageTranslation || this.config.enableSelectionTranslation) && !this.config.enabled) {
                    await this.configManager.updateAndSave({ enabled: true });
                }
            }

            // 自动迁移旧的 API 接口（通用协议路径规范化，不含主机/端口字面量）
            if (typeof window !== 'undefined' && window.AIModelConfig &&
                String(this.config.ollamaEndpoint || '').trim().endsWith('/api/generate')) {
                const migrated = window.AIModelConfig.normalizeLegacyEndpoint(this.config.ollamaEndpoint);
                if (migrated && migrated !== this.config.ollamaEndpoint) {
                    this.config.ollamaEndpoint = migrated;
                    await this.configManager.updateAndSave({ ollamaEndpoint: migrated });
                }
            }

            // 从 aiModelSettings 解析生效的模型/接口/密钥（共享 AIModelConfig；models 为空时保留 legacy）
            await this.syncModelFromAiModelSettings();

            // 监听存储变化：aiModelSettings / translationSettings 更新后重新解析（防止仅页面刷新后才生效）
            this.setupStorageListener();

            // 监听配置变化
            this.configManager.addObserver((newConfig) => {
                this.config = newConfig;
                this.handleConfigChange();
            });

            // 2. 初始化服务层
            const TranslationService = window.NWSModules?.TranslationService || window.NWSModules?.get?.('TranslationService');
            if (TranslationService) {
                this.service = new TranslationService({
                    getConfig: () => this.config,
                    refreshConfig: () => this.syncModelFromAiModelSettings(),
                    translateText: (text) => this.translateText(text) // 循环依赖：服务可能会调用 Module 的缓存逻辑？通常 Service 是纯 API
                });
            }
            
            // 3. 初始化存储服务 (用于缓存)
            // StorageService 不存在，使用 ChromeSettingsModule 代理
            if (this.chromeSettings) {
                this.storage = {
                    get: (keys) => this.chromeSettings.getStorage(keys, 'local'),
                    set: (items) => this.chromeSettings.setStorage(items, 'local')
                };
            } else {
                console.warn('[TranslationModule] ChromeSettingsModule unavailable, cache disabled');
                this.storage = null;
            }

            // 4. 初始化视图
            this.initView();

            // 5. 初始化子管理器
            if (window.NWSModules.SelectionManager) {
                this.selectionManager = new window.NWSModules.SelectionManager(this);
            }
            if (window.NWSModules.PageManager) {
                this.pageManager = new window.NWSModules.PageManager(this);
            }
            if (window.NWSModules.ParagraphManager) {
                this.paragraphManager = new window.NWSModules.ParagraphManager(this);
            }

            // 6. 加载缓存
            await this.loadCache();

            // 7. 恢复状态
            // 只要 config.enabled 为 true (代表模块整体启用)，或者 enableSelectionTranslation 为 true，就尝试激活
            // 确保即使 enabled 被误关，只要划词翻译开启，也能拉起模块
            if (this.config.enabled || this.config.enableSelectionTranslation) {
                if (!this.config.enabled) {
                    // 修正数据不一致：如果划词开启但总开关关闭，强制开启总开关
                    // 避免下次加载时 enabled=false 导致模块不初始化
                    await this.configManager.updateAndSave({ enabled: true });
                }
                await this.onEnable();
            }
        }

        initView() {
            if (this.view) return;
            const TranslationView = window.NWSModules?.TranslationView || window.NWSModules?.get?.('TranslationView');
            if (TranslationView) {
                this.view = new TranslationView({
                    name: this.name,
                    getConfig: () => this.config,
                    isActive: () => this.isActive,
                    // View 不再直接负责翻译逻辑，这些回调可能主要被子 Manager 使用
                    // 或者 View 内部还有些遗留调用
                    translateText: (text) => this.translateText(text),
                    styleManager: this.styleManager
                });
                this.view.injectStyles();
            }
        }

        async onEnable() {
            this.isActive = true;
            
            // 1. 启动划词翻译
            if (this.config.enableSelectionTranslation) {
                this.selectionManager?.enable();
            } else {
                this.selectionManager?.disable();
            }

            // 2. 启动全页翻译 (如果启用)
            if (this.config.enablePageTranslation) {
                this.pageManager?.start(this.config.translationMode || 'bilingual');
            }

            // 3. 启动段落翻译按钮
            if (this.config.enableParagraphTranslation) {
                this.paragraphManager?.start();
            } else {
                this.paragraphManager?.stop();
            }

            this.notifyStateChange();
        }

        async onDisable() {
            this.isActive = false;
            
            // 持久化禁用状态
            if (this.configManager) {
                await this.configManager.updateAndSave({ enabled: false });
            }

            // 停止子模块
            this.selectionManager?.disable();
            this.pageManager?.stop();
            this.paragraphManager?.stop();
            
            // 清理缓存
            this.clearTranslationArtifacts();

            this.notifyStateChange();
        }

        onDestroy() {
            this.onDisable();
            this.configManager?.destroy();
            // 保存未写入的缓存
            this.saveCache();
        }

        // ==================== 模型解析与存储监听 ====================

        /**
         * 从 aiModelSettings 同步生效的模型配置（委托共享 AIModelConfig）
         * - models 为空时安全跳过，保留现有 legacy endpoint
         * - 选中规则：按 modelname 精确匹配 config.defaultModel；未命中且 models 非空时回退 models[0]
         * - 命中后写回 config.defaultModel / ollamaEndpoint / apiKey 并持久化
         */
        async syncModelFromAiModelSettings() {
            const aiConfig = window.AIModelConfig;
            if (!aiConfig) {
                this.runtimeMissing = true;
                console.error('[TranslationModule] AIModelConfig 未加载：请重新加载扩展并刷新页面');
                return false;
            }
            this.runtimeMissing = false;
            if (typeof aiConfig.loadModels !== 'function') return false;

            const models = await aiConfig.loadModels();
            if (!models || models.length === 0) {
                return false; // 未配置模型时保留现有 legacy endpoint
            }

            const resolved = aiConfig.resolve(models, this.config.defaultModel);
            if (!resolved) return false;

            const updates = {
                defaultModel: resolved.modelName,
                ollamaEndpoint: resolved.endpoint,
                apiKey: resolved.apiKey
            };
            await this.configManager.updateAndSave(updates);
            // updateAndSave 只更新 configManager.config；同步本模块引用，
            // 避免 observer 注册前（onInitialize）或监听器触发时 this.config 滞后
            this.config = { ...this.config, ...updates };
            return true;
        }

        /**
         * 监听 sync 区 aiModelSettings / translationSettings 变化，重新解析模型配置
         * - 本模块只写 TranslationModule 键，不在监听之列，不会自触发循环
         * - ModuleManager 的统一监听只处理模块自身键，与此监听无冲突
         */
        setupStorageListener() {
            if (this.storageListenerInstalled) return;
            if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;

            chrome.storage.onChanged.addListener((changes, namespace) => {
                if (namespace !== 'sync') return;
                if (!changes || (!changes.aiModelSettings && !changes.translationSettings)) return;
                this.syncModelFromAiModelSettings().catch((e) => {
                    console.warn('[TranslationModule] 模型配置变更解析失败:', e);
                });

                // 设置页写入 translationSettings 时即时生效（ConfigManager 不监听外部写入）
                if (changes.translationSettings) {
                    const settings = changes.translationSettings.newValue;
                    if (settings && typeof settings.enableParagraphTranslation === 'boolean'
                        && settings.enableParagraphTranslation !== this.config.enableParagraphTranslation) {
                        this.config = { ...this.config, enableParagraphTranslation: settings.enableParagraphTranslation };
                        this.handleConfigChange();
                    }
                }
            });
            this.storageListenerInstalled = true;
        }

        handleConfigChange() {
            if (!this.isActive) {
                this.notifyStateChange();
                return;
            }

            // 实时响应配置变化
            if (this.config.enableSelectionTranslation) {
                this.selectionManager?.enable();
            } else {
                this.selectionManager?.disable();
            }

            if (this.config.enablePageTranslation) {
                this.pageManager?.start(this.config.translationMode);
            } else {
                this.pageManager?.stop();
            }

            // 段落翻译按钮
            if (this.config.enableParagraphTranslation) {
                this.paragraphManager?.start();
            } else {
                this.paragraphManager?.stop();
            }

            this.notifyStateChange();
        }

        // ==================== 运行时配置保障 ====================

        /**
         * 请求前刷新运行时配置（补齐初始化时序竞态 / 扩展重载后的模型解析滞后）。
         * 只刷新，不抛"未配置"；组件缺失由 ensureModelConfigured 拦截。
         */
        async ensureRuntimeConfig() {
            if (this.configManager) {
                try {
                    await this.syncModelFromAiModelSettings();
                } catch (error) {
                    console.warn('[TranslationModule] 刷新模型配置失败', error);
                }
                return;
            }

            if (typeof this.initialize === 'function' && !this.initialized) {
                try {
                    await this.initialize();
                } catch (error) {
                    console.warn('[TranslationModule] 自动初始化失败', error);
                }
                if (this.configManager) {
                    try {
                        await this.syncModelFromAiModelSettings();
                    } catch (error) {
                        console.warn('[TranslationModule] 刷新模型配置失败', error);
                    }
                }
            }
        }

        /**
         * AIModelConfig 未加载时（扩展未重载 / 页面未刷新）给出准确错误，
         * 避免误导为"未配置模型"。
         */
        ensureModelConfigured() {
            if (this.runtimeMissing || !window.AIModelConfig) {
                const error = new Error(
                    (window.I18nService?.t
                        ? window.I18nService.t('ai_runtime_not_loaded', null, '扩展组件未加载，请在 chrome://extensions 重新加载扩展并刷新页面')
                        : '扩展组件未加载，请在 chrome://extensions 重新加载扩展并刷新页面')
                );
                error.code = 'AI_RUNTIME_NOT_LOADED';
                throw error;
            }
        }

        // ==================== 外部 API (供 Toolsbar 等调用) ====================

    /**
     * 启动/触发页面翻译
     * @param {Node} targetNode - (已废弃) 目标节点，现统一由 PageManager 处理
     * @param {string} mode - 翻译模式 'bilingual' | 'replace'
     */
    async translatePage(targetNode = null, mode = 'bilingual') {
        // 确保模块已初始化
        if (!this.initialized) {
            //console.log('[TranslationModule] 尚未初始化，尝试自动初始化...');
            const success = await this.initialize();
            if (!success) {
                console.error('[TranslationModule] 自动初始化失败');
                return 0;
            }
        }

        // 请求前刷新模型配置；组件缺失时给出准确错误（不误报"未配置"）
        await this.ensureRuntimeConfig();
        this.ensureModelConfigured();

        if (!this.pageManager) {
            // 尝试兜底创建
            if (window.NWSModules?.PageManager) {
                this.pageManager = new window.NWSModules.PageManager(this);
            } else {
                console.error('[TranslationModule] PageManager 未就绪');
                return 0;
            }
        }
        
        // 更新配置中的模式
        if (mode && mode !== this.config.translationMode) {
            const updates = {
                translationMode: mode,
                enablePageTranslation: true,
                enabled: true
            };
            await this.configManager.updateAndSave(updates);
            this.config = { ...this.config, ...updates };
        } else if (!this.config.enablePageTranslation || !this.config.enabled) {
            const updates = {
                enablePageTranslation: true,
                enabled: true
            };
            await this.configManager.updateAndSave(updates);
            this.config = { ...this.config, ...updates };
        }

        // 确保模块已激活
        if (!this.isActive) {
            await this.onEnable();
        } else {
            // 如果已经激活，手动触发 PageManager
            this.pageManager.start(mode || this.config.translationMode);
        }
        
        this.notifyStateChange();
        return 1; // 返回伪计数，表示已启动
    }

    get isPageTranslationActive() {
        // 以 PageManager 的实际观察状态为准：config 可能因 observer 不触发而与 configManager 副本失联
        return !!(this.isActive && this.pageManager && this.pageManager.isObserving);
    }

    notifyStateChange() {
        if (typeof document === 'undefined' || typeof CustomEvent !== 'function') return;
        const active = this.isPageTranslationActive === true;
        if (this._lastNotifiedTranslationActive === active) return;
        this._lastNotifiedTranslationActive = active;
        document.dispatchEvent(new CustomEvent('nws:translation-state', { detail: { active } }));
    }

    /**
     * 停止翻译 (仅停止页面翻译)
     */
    async stopTranslation() {
        // 仅关闭全页翻译开关
        const updates = { enablePageTranslation: false };
        
        // 只有当划词翻译也关闭时，才彻底禁用模块
        // 注意：这里必须明确检查，不能假设 enabled 状态
        if (!this.config.enableSelectionTranslation) {
            updates.enabled = false;
        } else {
            // 确保 enabled 保持开启，以支持划词翻译
            updates.enabled = true;
        }
        
        await this.configManager.updateAndSave(updates);
        this.config = { ...this.config, ...updates };
        
        if (this.pageManager) {
            this.pageManager.stop();
        }

        // 只有当真正要彻底禁用时才调用 onDisable
        if (updates.enabled === false) {
             await this.onDisable();
        }

        this.notifyStateChange();
    }

    /**
     * 设置视口懒加载翻译
     */
    async setViewportTranslationEnabled(enabled) {
        await this.configManager.updateAndSave({ enableViewportTranslation: enabled });
        // PageManager 会自动读取新配置，无需手动重启，但可能需要触发一次扫描?
        // PageManager 内部通过 TranslationUtils 获取配置，所以是实时的
    }

    /**
     * 设置划词翻译
     */
    async setSelectionTranslationEnabled(enabled) {
        await this.configManager.updateAndSave({ enableSelectionTranslation: enabled });
        if (enabled) {
            this.selectionManager?.enable();
        } else {
            this.selectionManager?.disable();
        }
    }

    // ==================== 翻译核心逻辑 (缓存 & 队列) ====================

        async translateText(text, onStream = null, signal = null, priority = false) {
            // 请求前刷新模型配置（不改动缓存/队列语义）；组件缺失时给出准确错误
            await this.ensureRuntimeConfig();
            this.ensureModelConfigured();

            let normalized = text;
            let placeholders = [];

            if (this.utils) {
                normalized = this.utils.normalizeText(text);
                const protectedData = this.utils.replaceTagsWithPlaceholders(normalized);
                normalized = protectedData.text;
                placeholders = protectedData.placeholders;
            } else {
                normalized = text ? text.replace(/\s+/g, ' ').trim() : '';
            }

            if (!normalized) return '';

            // 统一走队列与缓存（流式回调透传给队列任务）
            const rawResult = await this.enqueueTranslation(normalized, onStream, signal, priority);

            if (this.utils && placeholders.length > 0) {
                return this.utils.restorePlaceholders(rawResult, placeholders);
            }
            return rawResult;
        }

        enqueueTranslation(text, onStream = null, signal = null, priority = false) {
            if (this.translationCache.has(text)) {
                const result = this.translationCache.get(text);
                this.translationCache.delete(text);
                this.translationCache.set(text, result);
                if (typeof onStream === 'function') {
                    onStream(result, result);
                }
                return Promise.resolve(result);
            }

            return new Promise((resolve, reject) => {
                const task = { text, resolve, reject, onStream, signal };
                if (priority) {
                    this.queue.unshift(task);
                } else {
                    this.queue.push(task);
                }
                this.processQueue();
            });
        }

        processQueue() {
            const limit = Math.max(1, this.config.concurrentLimit || 1);
            if (!this.queue.length) return;

            console.log(`[TranslationModule] processQueue: 队列长度=${this.queue.length}, 活跃请求=${this.activeRequests}, 限制=${limit}`);

            while (this.activeRequests < limit && this.queue.length > 0) {
                const task = this.queue.shift();
                this.activeRequests += 1;

                console.log(`[TranslationModule] 开始翻译: 活跃请求=${this.activeRequests}, 剩余队列=${this.queue.length}`);

                this.translateTextRequest(task.text, task.onStream, task.signal)
                    .then((result) => {
                        this.activeRequests = Math.max(0, this.activeRequests - 1);
                        console.log(`[TranslationModule] 翻译完成: 活跃请求=${this.activeRequests}`);
                        this.updateCache(task.text, result);
                        task.resolve(result);
                        this.processQueue();
                    })
                    .catch((error) => {
                        this.activeRequests = Math.max(0, this.activeRequests - 1);
                        console.error('[TranslationModule] Translation failed:', error);
                        task.reject(error);
                        this.processQueue();
                    });
            }
        }

        async translateTextRequest(text, onStream = null, signal = null) {
            if (!this.service) throw new Error('TranslationService not initialized');
            // 入队前的最后防线：仅在 AIModelConfig 缺失时拦截（refreshConfig 由 TranslationService 在空配置时兜底调用）
            this.ensureModelConfigured();
            return await this.service.translateTextRequest(text, onStream, signal);
        }

        // ==================== 缓存管理 ====================

        async loadCache() {
            if (!this.storage) return;
            try {
                const result = await this.storage.get(this.cacheKey);
                if (result && result[this.cacheKey]) {
                    this.translationCache = new Map(result[this.cacheKey]);
                }
            } catch (e) {
                console.error('[TranslationModule] Load cache failed:', e);
            }
        }

        saveCache() {
            if (!this.storage) return;
            try {
                const entries = Array.from(this.translationCache.entries());
                this.storage.set({ [this.cacheKey]: entries });
            } catch (e) {
                console.error('[TranslationModule] Save cache failed:', e);
            }
        }

        updateCache(text, result) {
            if (this.translationCache.has(text)) this.translationCache.delete(text);
            this.translationCache.set(text, result);
            
            if (this.translationCache.size > this.CACHE_LIMIT) {
                const firstKey = this.translationCache.keys().next().value;
                this.translationCache.delete(firstKey);
            }
            
            if (this.saveCacheTimer) clearTimeout(this.saveCacheTimer);
            this.saveCacheTimer = setTimeout(() => this.saveCache(), 2000);
        }

        // ==================== 辅助方法 ====================

        clearTranslationArtifacts() {
            // 主要由 PageManager 清理，这里作为备份入口
            this.pageManager?.stop();
            this.selectionManager?.disable();
            this.view?.removeAllTranslationBlocks?.();
            this.view?.hideTooltip?.();
        }

        // 供 Toolbar 调用的入口
        async handleTranslate() {
            // 防抖
            if (this.isCoolingDown) return;
            this.isCoolingDown = true;
            setTimeout(() => this.isCoolingDown = false, 500);

            // 切换状态
            const newEnabled = !this.config.enablePageTranslation;
            const updates = {
                enablePageTranslation: newEnabled,
                enabled: newEnabled || this.config.enableSelectionTranslation
            };
            await this.configManager.updateAndSave(updates);

            // 状态变化会触发 handleConfigChange，从而调用 onEnable/onDisable -> PageManager.start/stop
            // 所以这里不需要手动调用
            if (newEnabled) {
                this.notification?.show('已开启网页翻译');
            } else {
                this.notification?.show('已关闭网页翻译');
            }
        }
    }

    if (window.NWSModules) {
        window.NWSModules.TranslationModule = TranslationModule;
        window.NWSModules.register('TranslationModule', TranslationModule);
    }
})();
