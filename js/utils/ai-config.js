/**
 * ai-config.js - AI 模型配置共享工具（translation / summary 等模块复用）
 *
 * 职责：
 * - 从 chrome.storage.sync 读取 aiModelSettings.models（{basename,baseurl,apikey,modelname}）
 * - 模型选择（preferred 精确匹配，未命中回退首个）
 * - baseurl -> OpenAI 兼容 chat/completions 端点规范化（通用协议路径，不含主机/端口/模型名字面量）
 * - 请求 headers 构造（可选 Bearer apiKey）
 *
 * 注册方式：window.AIModelConfig（始终），若 NWSModules 可用则同时 register。
 */

(function() {
    'use strict';

    /**
     * 规范化模型列表
     * @param {*} raw - {models:[...]} 或直接为数组（兼容旧数据）
     * @returns {Array<{basename,baseurl,apikey,modelname}>}
     */
    function normalizeModels(raw) {
        let list = raw;
        if (list && !Array.isArray(list) && Array.isArray(list.models)) {
            list = list.models;
        }
        if (!Array.isArray(list)) return [];

        const trim = (v) => (typeof v === 'string' ? v.trim() : v);
        return list
            .filter((m) => m && typeof m === 'object')
            .map((m) => ({
                basename: trim(m.basename),
                baseurl: trim(m.baseurl),
                apikey: trim(m.apikey),
                modelname: trim(m.modelname)
            }))
            .filter((m) => m.modelname && String(m.modelname).trim() !== '');
    }

    /**
     * 读取 sync 区 aiModelSettings 并规范化
     * @returns {Promise<Array>}
     */
    function loadModels() {
        return new Promise((resolve) => {
            try {
                if (typeof chrome === 'undefined' || !chrome.storage ||
                    !chrome.storage.sync || typeof chrome.storage.sync.get !== 'function') {
                    resolve([]);
                    return;
                }
                chrome.storage.sync.get('aiModelSettings', (result) => {
                    resolve(normalizeModels(result && result.aiModelSettings));
                });
            } catch (e) {
                resolve([]);
            }
        });
    }

    /**
     * 按 modelname（trim 后精确匹配）选择模型；未命中回退 models[0]
     * @param {Array} models
     * @param {string} preferred
     * @returns {object|null}
     */
    function pickModel(models, preferred) {
        if (!Array.isArray(models) || models.length === 0) return null;
        const wanted = String(preferred || '').trim();
        const matched = models.find((m) => m && String(m.modelname || '').trim() === wanted);
        return matched || models[0];
    }

    /**
     * baseurl -> chat/completions 完整接口地址（通用协议路径规范化）
     * - trim、去尾部 '/'；空串返回 ''
     * - 已以 /chat/completions 结尾 → 原样
     * - 以 /api/generate 结尾 → 替换为 /v1/chat/completions（旧协议迁移）
     * - 仅 scheme://host[:port] 无路径 → 追加 /v1/chat/completions
     * - 其它 → 追加 /chat/completions
     * @param {string} raw
     * @returns {string}
     */
    function buildChatEndpoint(raw) {
        let url = String(raw || '').trim();
        while (url.endsWith('/')) url = url.slice(0, -1);
        if (!url) return '';
        if (url.endsWith('/chat/completions')) return url;
        if (url.endsWith('/api/generate')) {
            return url.slice(0, -'/api/generate'.length) + '/v1/chat/completions';
        }
        // 仅 scheme://host[:port]，无路径
        if (/^[a-z][a-z0-9+.-]*:\/\/[^/]+$/i.test(url)) {
            return url + '/v1/chat/completions';
        }
        return url + '/chat/completions';
    }

    /**
     * 旧 config 兼容：仅当以 /api/generate 结尾时转 /v1/chat/completions，否则原样
     * @param {string} endpoint
     * @returns {string}
     */
    function normalizeLegacyEndpoint(endpoint) {
        const url = String(endpoint || '').trim();
        if (url.endsWith('/api/generate')) {
            return url.slice(0, -'/api/generate'.length) + '/v1/chat/completions';
        }
        return endpoint;
    }

    /**
     * 选择模型并组装生效配置
     * @param {Array} models
     * @param {string} preferred
     * @returns {{modelName: string, endpoint: string, apiKey: string}|null}
     */
    function resolve(models, preferred) {
        const model = pickModel(models, preferred);
        if (!model) return null;
        return {
            modelName: String(model.modelname || '').trim(),
            endpoint: buildChatEndpoint(model.baseurl),
            apiKey: String(model.apikey || '').trim()
        };
    }

    /**
     * 构造请求 headers；apiKey 非空时附加 Authorization: Bearer
     * @param {string} apiKey
     * @returns {object}
     */
    function getHeaders(apiKey) {
        const headers = { 'Content-Type': 'application/json' };
        const key = String(apiKey || '').trim();
        if (key) headers['Authorization'] = 'Bearer ' + key;
        return headers;
    }

    const AIModelConfig = {
        normalizeModels,
        loadModels,
        pickModel,
        buildChatEndpoint,
        normalizeLegacyEndpoint,
        resolve,
        getHeaders
    };

    if (typeof globalThis !== 'undefined') {
        globalThis.AIModelConfig = AIModelConfig;
    }
    if (typeof window !== 'undefined') {
        window.AIModelConfig = AIModelConfig;
        if (window.NWSModules && typeof window.NWSModules.register === 'function') {
            try {
                window.NWSModules.register('AIModelConfig', AIModelConfig);
            } catch (error) {
                // 注册不可用时 window 全局仍可用
            }
        }
    }
})();