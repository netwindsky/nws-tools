/**
 * js/app/panel/source-ai.js — 侧边栏「添加源」AI 辅助卡片
 *
 * 行为：调用 js/app/panel/source-agent-core.js（window.SourceAgentCore.run）
 * 多阶段编排（discover → list_plan 循环 → fetchDetails → detail_plan 循环），
 * deps 经 window.SourceBuilderBridge 映射到 content script agent 命令与
 * background AI 代理（callAiChat），结果经 applyAiSuggestions 回填表单，
 * 带 snapshot/restore 撤销。绝不自动提交、不自动预览、不写 hermesBaseUrl/hermesToken。
 *
 * 契约：
 *   window.SourceAgentCore.run(request, deps)
 *   window.SourceBuilderBridge.getDraft() / applyAiSuggestions(s) / snapshot()
 *   / restore(s) / agentTool(command, opts, tabId) / ensureSourceTab(entryUrl)
 *   / closeTab(tabId)
 *   window.AIModelConfig.loadModels() / pickModel(models, preferred)
 * 权限：manifest 仅 optional_host_permissions；chrome.permissions.request 必须在
 * 用户点击手势内同步发起，因此模型配置在初始化时缓存到内存。
 *
 * IIFE，无 ES module，不新增裸全局；由 control-panel.html 在 source-agent-core.js
 * 之后、control-panel.js 之前加载。
 */
(function () {
    'use strict';

    // ===== 常量 =====
    const DEFAULT_SETTINGS = { enabled: true, model: '', sendSamples: false, adoptThreshold: 0.8 };
    const REQUEST_TIMEOUT_MS = 60000;
    const CHAT_MAX_TOKENS = 2000;

    // ===== 状态 =====
    const state = {
        settings: Object.assign({}, DEFAULT_SETTINGS), // chrome.storage.sync sourceAiSettings
        model: null,        // { basename, baseurl, apikey, modelname } 缓存（点击手势内使用）
        hasModel: false,    // 缓存加载时是否已拿到可用模型
        snapshot: null,     // applyAiSuggestions 前的表单快照（撤销用）
        busy: false,        // 生成中防重入
    };

    let els = {};
    // 当前生成任务：{ runId, cancelled }；null 表示无任务。
    let currentRun = null;

    // ===== 工具 =====
    const $ = (id) => document.getElementById(id);

    function t(key, fallback, placeholders) {
        if (window.I18nService && typeof window.I18nService.t === 'function') {
            return window.I18nService.t(key, placeholders == null ? null : placeholders, fallback);
        }
        if (placeholders != null) {
            // 无 I18nService 时手动做 $1..$n 替换（与 I18nService.formatPlaceholders 语义一致）
            const values = Array.isArray(placeholders) ? placeholders : [placeholders];
            return String(fallback || key).replace(/\$(\d)/g, (m, d) => {
                const v = values[Number(d) - 1];
                return v == null ? '' : String(v);
            });
        }
        return fallback || key;
    }

    function setStatus(key, fallback, placeholders) {
        if (!els.status) return;
        els.status.textContent = t(key, fallback, placeholders);
        // data-state 供 CSS 着色：error/ok/默认（ink-2）
        const errorKeys = ['sb_ai_error_permission', 'sb_ai_error_timeout', 'sb_ai_error_network',
            'sb_ai_error_http', 'sb_ai_error_parse', 'sb_ai_error_generic',
            'sb_ai_status_no_candidates', 'sb_ai_status_disabled', 'sb_ai_status_no_model',
            'sb_ai_error_url_mismatch', 'sb_ai_error_tab_open', 'sb_ai_error_no_detail_links',
            'sb_ai_error_details_failed', 'sb_ai_error_budget', 'sb_ai_error_discover',
            'sb_ai_status_validation_failed'];
        const okKeys = ['sb_ai_status_ready', 'sb_ai_status_applied', 'sb_ai_status_undo_done'];
        els.status.dataset.state = errorKeys.indexOf(key) !== -1 ? 'error'
            : (okKeys.indexOf(key) !== -1 ? 'ok' : '');
    }

    function showResult(nodes) {
        if (!els.result) return;
        els.result.innerHTML = '';
        if (!nodes || !nodes.length) {
            els.result.hidden = true;
            return;
        }
        nodes.forEach((node) => els.result.appendChild(node));
        els.result.hidden = false;
    }

    function makeLine(className, text) {
        const el = document.createElement('p');
        el.className = className;
        el.textContent = text;
        return el;
    }

    // ===== 配置加载（初始化时缓存，点击手势内不 await） =====
    function loadAiModelConfig() {
        chrome.storage.sync.get('sourceAiSettings', (result) => {
            const raw = result && result.sourceAiSettings;
            if (raw && typeof raw === 'object') {
                state.settings = Object.assign({}, DEFAULT_SETTINGS, raw);
            } else {
                state.settings = Object.assign({}, DEFAULT_SETTINGS);
            }
            loadModelsThenUpdate();
        });
    }

    function loadModelsThenUpdate() {
        const done = (models) => {
            const preferred = state.settings.model || '';
            const model = (window.AIModelConfig && typeof window.AIModelConfig.pickModel === 'function')
                ? window.AIModelConfig.pickModel(models, preferred)
                : (models && models[0]) || null;
            state.model = model;
            state.hasModel = !!model;
            updateConfigUi();
        };
        if (window.AIModelConfig && typeof window.AIModelConfig.loadModels === 'function') {
            window.AIModelConfig.loadModels().then(done);
        } else {
            chrome.storage.sync.get('aiModelSettings', (result) => {
                const list = (window.AIModelConfig && typeof window.AIModelConfig.normalizeModels === 'function')
                    ? window.AIModelConfig.normalizeModels(result && result.aiModelSettings)
                    : normalizeFallback(result && result.aiModelSettings);
                done(list);
            });
        }
    }

    // AIModelConfig 缺失时的兜底规范化（形状与 ai-config.js 一致）
    function normalizeFallback(raw) {
        let list = raw;
        if (list && !Array.isArray(list) && Array.isArray(list.models)) list = list.models;
        if (!Array.isArray(list)) return [];
        return list
            .filter((m) => m && typeof m === 'object')
            .map((m) => ({
                basename: typeof m.basename === 'string' ? m.basename.trim() : m.basename,
                baseurl: typeof m.baseurl === 'string' ? m.baseurl.trim() : m.baseurl,
                apikey: typeof m.apikey === 'string' ? m.apikey.trim() : m.apikey,
                modelname: typeof m.modelname === 'string' ? m.modelname.trim() : m.modelname,
            }))
            .filter((m) => m.modelname && String(m.modelname).trim() !== '');
    }

    function updateConfigUi() {
        const enabled = state.settings.enabled !== false;
        if (!enabled) {
            setStatus('sb_ai_status_disabled', 'AI 辅助已在设置中关闭。');
        } else if (!state.hasModel) {
            setStatus('sb_ai_status_no_model', '未配置 AI 模型，请先在设置中添加。');
            showResult([makeLine('nws-sb-ai-result-hint', t('sb_ai_no_model_hint', '请先在设置的「抓取源 → AI 辅助」中选择或添加模型。'))]);
        } else {
            setStatus('sb_ai_status_ready', '就绪');
        }
        if (els.btnGenerate) els.btnGenerate.disabled = state.busy;
        if (els.btnSettings) els.btnSettings.hidden = enabled && state.hasModel;
    }

    function openOptionsPage() {
        try {
            chrome.runtime.openOptionsPage(() => {
                if (chrome.runtime.lastError) {
                    setStatus('sb_ai_error_generic', '打开设置失败，请手动打开扩展设置页。');
                }
            });
        } catch (error) {
            setStatus('sb_ai_error_generic', '打开设置失败，请手动打开扩展设置页。');
        }
    }

    // ===== 权限（点击手势内同步发起） =====
    function requestProviderOriginSync(model) {
        let origin = '';
        try {
            origin = new URL(String(model.baseurl || '')).origin;
        } catch (error) {
            return Promise.resolve({ ok: false, code: 'E_CONFIG' });
        }
        if (!/^https?:/.test(origin)) {
            return Promise.resolve({ ok: false, code: 'E_CONFIG' });
        }
        return new Promise((resolve) => {
            try {
                chrome.permissions.request({ origins: [origin + '/*'] }, (granted) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, code: 'E_PERMISSION', message: chrome.runtime.lastError.message });
                        return;
                    }
                    resolve(granted ? { ok: true, origin: origin } : { ok: false, code: 'E_PERMISSION' });
                });
            } catch (error) {
                resolve({ ok: false, code: 'E_PERMISSION', message: String((error && error.message) || error) });
            }
        });
    }

    // ===== AI 请求 =====
    // baseurl -> /chat/completions 端点（规则与 js/utils/ai-config.js buildChatEndpoint 一致）；
    // AIModelConfig 缺失时的兜底
    function fallbackBuildEndpoint(raw) {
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

    function buildEndpoint(model) {
        if (window.AIModelConfig && typeof window.AIModelConfig.buildChatEndpoint === 'function') {
            return window.AIModelConfig.buildChatEndpoint(model.baseurl);
        }
        return fallbackBuildEndpoint(model.baseurl);
    }

    function callAiChat(model, messages) {
        return new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage({
                    action: 'aiChat',
                    payload: {
                        url: buildEndpoint(model),
                        apikey: model.apikey || '',
                        modelname: model.modelname || '',
                        messages: messages,
                        temperature: 0.2,
                        maxTokens: CHAT_MAX_TOKENS,
                    },
                }, (res) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, error: { code: 'E_NETWORK', message: chrome.runtime.lastError.message } });
                        return;
                    }
                    if (!res || typeof res !== 'object') {
                        resolve({ ok: false, error: { code: 'E_NETWORK', message: '无响应。' } });
                        return;
                    }
                    resolve(res);
                });
            } catch (error) {
                resolve({ ok: false, error: { code: 'E_NETWORK', message: String((error && error.message) || error) } });
            }
        });
    }

    // 60s 侧等待（sendMessage 自身可能悬挂）
    function callAiChatWithTimeout(model, messages) {
        return Promise.race([
            callAiChat(model, messages),
            new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: { code: 'E_TIMEOUT' } }), REQUEST_TIMEOUT_MS)),
        ]);
    }

    // ===== 验证指标渲染（applyAiSuggestions 之后的结果摘要） =====
    function formatPct(v) {
        const n = Number(v);
        return Number.isFinite(n) ? Math.round(n * 100) + '%' : '';
    }

    // summary: { listMetrics, detailMetrics }；detailMetrics 每字段 { coverage, ... }
    // （content script agentValidateDetails 的 metrics 形状）。缺失值跳过不显示。
    function appendValidationSummary(nodes, summary) {
        if (!summary) return;
        const listMetrics = summary.listMetrics && typeof summary.listMetrics === 'object' ? summary.listMetrics : null;
        const detailMetrics = summary.detailMetrics && typeof summary.detailMetrics === 'object' ? summary.detailMetrics : null;
        if (!listMetrics && !detailMetrics) return;
        const parts = [];
        if (listMetrics) {
            if (listMetrics.count != null) parts.push(t('sb_ai_metric_list_count', '列表命中：$1', [String(listMetrics.count)]));
            if (listMetrics.titleCoverage != null) parts.push(t('sb_ai_metric_title_coverage', '标题覆盖：$1', [formatPct(listMetrics.titleCoverage)]));
            if (listMetrics.linkCoverage != null) parts.push(t('sb_ai_metric_link_coverage', '链接覆盖：$1', [formatPct(listMetrics.linkCoverage)]));
        }
        if (detailMetrics) {
            Object.keys(detailMetrics).forEach((key) => {
                const m = detailMetrics[key];
                if (!m || typeof m !== 'object' || m.coverage == null) return;
                parts.push(t('sb_ai_metric_child_field', '子页字段 ' + key + ' 覆盖：' + formatPct(m.coverage), [key, formatPct(m.coverage)]));
            });
        }
        if (parts.length) {
            nodes.push(makeLine('nws-sb-ai-result-label', t('sb_ai_validation_summary_label', '验证指标：')));
            nodes.push(makeLine('nws-sb-ai-result-hint', parts.join(' · ')));
        }
    }

    // ===== 生成主流程 =====
    async function generate() {
        if (state.busy) return;
        const enabled = state.settings.enabled !== false;

        // 无模型 / 已禁用：提示 + 打开设置（同步分支，保留点击手势语义）
        if (!enabled || !state.hasModel || !state.model) {
            setStatus(enabled ? 'sb_ai_status_no_model' : 'sb_ai_status_disabled',
                enabled ? '未配置 AI 模型，请先在设置中添加。' : 'AI 辅助已在设置中关闭。');
            openOptionsPage();
            return;
        }

        const bridge = window.SourceBuilderBridge;
        if (!bridge || typeof bridge.applyAiSuggestions !== 'function'
            || typeof bridge.ensureSourceTab !== 'function'
            || typeof bridge.agentTool !== 'function') {
            setStatus('sb_ai_error_generic', '表单桥接不可用，无法生成建议。');
            return;
        }
        const core = window.SourceAgentCore;
        if (!core || typeof core.run !== 'function') {
            setStatus('sb_ai_error_generic', 'SourceAgentCore 不可用，请重新加载扩展页面。');
            return;
        }

        state.busy = true;
        if (els.btnGenerate) els.btnGenerate.disabled = true;
        showResult(null);
        showTestResult([]);
        if (els.btnUndo) els.btnUndo.hidden = true;
        if (els.btnNext) els.btnNext.hidden = true;
        if (els.btnCancel) els.btnCancel.hidden = true;
        state.snapshot = null;
        // 本次 run 实际使用的标签页；temp 标记其生命周期归本函数管理（采纳或关闭）
        let liveTabId = null;
        let liveTemp = false;

        // 权限请求必须同步发起（上面没有 await，手势仍在）；
        // 先给状态文案：Chrome 原生权限弹窗弹出时面板不会停在「就绪」
        setStatus('sb_ai_status_permission', '正在请求 AI 服务域名权限…');
        const perm = await requestProviderOriginSync(state.model);
        if (!perm.ok) {
            finishRun();
            setStatus(perm.code === 'E_CONFIG' ? 'sb_ai_error_generic' : 'sb_ai_error_permission',
                perm.code === 'E_CONFIG' ? '模型 Base URL 无效，请在设置中检查。' : '已拒绝访问 AI 服务域名的权限请求。');
            return;
        }

        // draft 读取（entry_url / currentItemSelector）
        let draft = null;
        try {
            draft = typeof bridge.getDraft === 'function' ? bridge.getDraft() : null;
        } catch (error) {
            draft = null;
        }
        const entryUrl = draft && draft.entryUrl ? String(draft.entryUrl).trim() : '';
        const currentItemSelector = draft && draft.itemSelector ? String(draft.itemSelector).trim() : '';
        const intent = els.intent ? els.intent.value.trim().slice(0, 500) : '';

        setStatus('sb_ai_status_preparing', '正在准备目标页面…');
        const tabRes = await bridge.ensureSourceTab(entryUrl);
        if (!tabRes || !tabRes.ok) {
            // ensureSourceTab 失败时自行关闭了新建 tab；currentRun 尚未创建，直接复位
            finishRun();
            const code = tabRes && tabRes.error ? tabRes.error.code : 'E_TAB_TIMEOUT';
            if (code === 'E_NO_TAB') {
                setStatus('sb_ai_error_generic', '无法确定当前标签页。');
            } else {
                setStatus('sb_ai_error_tab_open', '打开入口 URL 对应的标签页失败，请检查 URL 或稍后重试。');
            }
            return;
        }
        liveTabId = tabRes.tabId;
        liveTemp = !!tabRes.temp;
        const tabId = tabRes.tabId;
        const requestUrl = entryUrl || tabRes.url || '';

        // 取消按钮与 run 任务状态
        const runId = 'run-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        currentRun = { runId: runId, cancelled: false };
        if (els.btnCancel) els.btnCancel.hidden = false;

        const isCurrent = () => currentRun && currentRun.runId === runId;
        // 验证指标收集：最近一次 validateList/validateDetails 成功结果的 metrics
        const metrics = { listMetrics: null, detailMetrics: null };
        // 临时 tab 是否已被采纳为面板当前 tab（adoptSourceTab 成功）；采纳后不再关闭
        let tabAdopted = false;
        const deps = {
            discover: () => bridge.agentTool('agentDiscover', {
                currentItemSelector: currentItemSelector,
                maxCandidates: 5,
            }, tabId),
            chat: (ctx) => callAiChatWithTimeout(state.model, (ctx && ctx.messages) || []),
            validateList: (ctx) => bridge.agentTool('agentValidateList', {
                plan: (ctx && ctx.plan) || null,
            }, tabId).then((res) => {
                if (res && res.ok === true && res.metrics && typeof res.metrics === 'object') {
                    metrics.listMetrics = res.metrics;
                }
                return res;
            }),
            fetchDetails: (ctx) => bridge.agentTool('agentFetchDetails', {
                urls: (ctx && ctx.childUrls) || [],
                limit: 3,
            }, tabId),
            validateDetails: (ctx) => bridge.agentTool('agentValidateDetails', {
                sampleSetId: (ctx && ctx.sampleSetId) || null,
                childFields: (ctx && ctx.plan && ctx.plan.child_fields) || {},
            }, tabId).then((res) => {
                if (res && res.ok === true && res.metrics && typeof res.metrics === 'object') {
                    metrics.detailMetrics = res.metrics;
                }
                return res;
            }),
            // dispose 只负责 core 资源清理（sampleSet 缓存）；临时 tab 生命周期由
            // 本函数按结果决定（采纳 / 关闭），不在 dispose 中关闭。
            dispose: (info) => {
                if (info && info.sampleSetId) {
                    bridge.agentTool('agentDispose', { sampleSetId: info.sampleSetId }, tabId);
                }
            },
            onStage: (stage, info) => {
                if (!isCurrent()) return; // 旧任务不覆盖当前状态
                applyStageStatus(stage, info);
            },
            isCancelled: () => currentRun == null || currentRun.cancelled === true || currentRun.runId !== runId,
        };

        let result = null;
        try {
            result = await core.run({
                runId: runId,
                url: requestUrl,
                intent: intent,
            }, deps);
        } catch (error) {
            result = { ok: false, status: 'error', error: { code: 'E_GENERIC', message: String((error && error.message) || error) } };
        }

        try {
            // 旧任务（已被新任务取代或取消后又被覆盖）：不处理结果
            if (!isCurrent()) return;

            if (result && result.status === 'cancelled') {
                setStatus('sb_ai_status_cancelled', '已取消 AI 生成。');
                return;
            }

            if (result && result.status === 'needs_permission') {
                const origins = result.resume && Array.isArray(result.resume.origins) ? result.resume.origins : [];
                setStatus('sb_ai_status_needs_permission',
                    '缺少子页网站访问权限：' + (origins.join(', ') || '（未知来源）') + '。请允许权限后重新生成。',
                    [origins.join(', ') || '（未知来源）']);
                return;
            }

            if (!result || result.ok !== true || !result.suggestion) {
                const code = result && result.error && result.error.code ? result.error.code : 'E_GENERIC';
                setStatus(codeToStatusKey(code), errorFallback(code));
                return;
            }

            // ok：只调用一次 applyAiSuggestions
            const snap = typeof bridge.snapshot === 'function' ? bridge.snapshot() : null;
            const applyResult = bridge.applyAiSuggestions(result.suggestion) || { applied: [], skipped: [] };
            state.snapshot = snap;

            const draftAfter = typeof bridge.getDraft === 'function' ? bridge.getDraft() : null;
            renderAppliedResult(applyResult, draftAfter, collectValidationSummary(metrics));
            setStatus('sb_ai_status_applied', '已填充 AI 建议，请核对。');
            if (els.btnUndo) els.btnUndo.hidden = !state.snapshot;
            if (els.btnNext) els.btnNext.hidden = false;
        } finally {
            // 临时 tab 生命周期：结果 ok 且为临时 tab → 采纳为面板当前 tab（后续预览/
            // 试爬作用于正确页面）；其余情况（cancelled/error/needs_permission/异常）
            // 关闭未被采纳的临时 tab。
            if (liveTemp && liveTabId != null && !tabAdopted) {
                const adopt = result && result.ok === true && typeof bridge.adoptSourceTab === 'function'
                    && bridge.adoptSourceTab(liveTabId, requestUrl || tabRes.url || '');
                if (adopt) {
                    tabAdopted = true;
                } else if (typeof bridge.closeTab === 'function') {
                    bridge.closeTab(liveTabId);
                }
            }
            finishRun();
        }
    }

    // stage 回调 → 状态文案（i18n key 映射；重试阶段附带尝试次数）
    function applyStageStatus(stage, info) {
        const attempt = info && info.attempt != null ? Number(info.attempt) : null;
        switch (stage) {
            case 'discover':
                setStatus('sb_ai_status_discovering', '正在识别页面列表…');
                return;
            case 'list_plan':
            case 'detail_plan':
                if (attempt != null && attempt > 1) {
                    setStatus('sb_ai_status_retrying', '校验未通过，正在重试（第 $1 次）…', [String(attempt)]);
                } else {
                    setStatus(stage === 'list_plan' ? 'sb_ai_status_planning_list' : 'sb_ai_status_planning_details',
                        stage === 'list_plan' ? '正在生成列表规则…' : '正在生成子页字段规则…');
                }
                return;
            case 'validate_list':
                setStatus('sb_ai_status_validating_list', '正在校验列表规则…');
                return;
            case 'validate_details':
                setStatus('sb_ai_status_validating_details', '正在校验子页字段…');
                return;
            case 'fetch_details':
                setStatus('sb_ai_status_fetching_details', '正在抓取子页样本…');
                return;
            default:
                setStatus('sb_ai_status_preparing', '正在处理…');
        }
    }

    // 验证指标收集：deps 包装层记录最近一次 validateList/validateDetails 的 metrics
    function collectValidationSummary(metrics) {
        return metrics && (metrics.listMetrics || metrics.detailMetrics) ? metrics : null;
    }

    // 结束当前任务：恢复按钮、隐藏取消、清 currentRun（幂等：重复调用安全）
    function finishRun() {
        state.busy = false;
        if (els.btnGenerate) els.btnGenerate.disabled = false;
        if (els.btnCancel) els.btnCancel.hidden = true;
        currentRun = null;
    }

    // 取消按钮：置 cancelled 标志并更新状态（core 在下一个 await 后返回 cancelled）
    function cancelGenerate() {
        if (!currentRun) return;
        currentRun.cancelled = true;
        setStatus('sb_ai_status_cancelled', '已取消 AI 生成。');
    }

    // 错误码 → i18n key（core 产出的全部 error code：E_PARSE / E_LLM_BUDGET /
    // E_URL_MISMATCH / E_NO_DETAIL_LINKS / E_DETAILS_FAILED / E_DISCOVER_FAILED /
    // E_CHAT_FAILED / E_PERMISSION / E_CONFIG / E_AUTH / E_GENERIC；discover 侧
    // E_NO_CANDIDATES / E_DISCOVER / E_UNAVAILABLE；bridge 侧 E_TAB* / E_NO_TAB）
    function codeToStatusKey(code) {
        const map = {
            E_PERMISSION: 'sb_ai_error_permission',
            E_CONFIG: 'sb_ai_error_generic',
            E_AUTH: 'sb_ai_error_permission',
            E_TIMEOUT: 'sb_ai_error_timeout',
            E_NETWORK: 'sb_ai_error_network',
            E_HTTP: 'sb_ai_error_http',
            E_PARSE: 'sb_ai_error_parse',
            E_URL_MISMATCH: 'sb_ai_error_url_mismatch',
            E_NO_CANDIDATES: 'sb_ai_status_no_candidates',
            E_NO_DETAIL_LINKS: 'sb_ai_error_no_detail_links',
            E_DETAILS_FAILED: 'sb_ai_error_details_failed',
            E_FETCH_DETAILS: 'sb_ai_error_details_failed',
            E_LLM_BUDGET: 'sb_ai_error_budget',
            E_DISCOVER: 'sb_ai_error_discover',
            E_DISCOVER_FAILED: 'sb_ai_error_discover',
            E_UNAVAILABLE: 'sb_ai_error_generic',
            E_CHAT_FAILED: 'sb_ai_error_generic',
            E_VALIDATE_LIST: 'sb_ai_status_validation_failed',
            E_VALIDATE_DETAILS: 'sb_ai_status_validation_failed',
        };
        if (map[code]) return map[code];
        // E_TAB*（E_TAB_TIMEOUT / E_TAB_CREATE_FAILED / E_NO_TAB 等）
        if (/^E_TAB|^E_NO_TAB/.test(code)) return 'sb_ai_error_tab_open';
        return 'sb_ai_error_generic';
    }

    function errorFallback(code) {
        const map = {
            E_CONFIG: '模型 Base URL 无效，请在设置中检查。',
            E_URL_MISMATCH: '页面 URL 与请求不匹配，请确认入口 URL 与当前页面一致。',
            E_NO_CANDIDATES: '页面未识别到可抓取的列表，请换一种列表结构或用页面点选。',
            E_NO_DETAIL_LINKS: '列表中未发现子页链接，请检查列表选择器或页面结构。',
            E_DETAILS_FAILED: '子页样本抓取失败或不足，请稍后重试。',
            E_FETCH_DETAILS: '子页样本抓取失败，请稍后重试。',
            E_LLM_BUDGET: 'AI 调用次数达到配置上限，请检查模型输出或设置。',
            E_DISCOVER: '页面结构识别失败，请刷新页面后重试。',
            E_DISCOVER_FAILED: '页面结构识别失败，请刷新页面后重试。',
            E_UNAVAILABLE: '分析工具不可用，请重新加载扩展页面后重试。',
        };
        if (map[code]) return map[code];
        if (/^E_TAB|^E_NO_TAB/.test(code)) return '打开入口 URL 对应的标签页失败，请检查 URL 或稍后重试。';
        return 'AI 请求失败，请稍后重试。';
    }

    // bridge skip() 的 reason 字符串（source-builder.js applyAiSuggestions 精确字符串）→ i18n key
    const SKIP_REASON_KEYS = {
        'name already set': 'sb_ai_skip_name_not_empty',
        'empty value': 'sb_ai_skip_empty_value',
        'no matching option': 'sb_ai_skip_no_option',
        'select missing': 'sb_ai_skip_select_missing',
        'not a number': 'sb_ai_skip_not_number',
        'empty filter': 'sb_ai_skip_empty_filter',
        'empty selector': 'sb_ai_skip_empty_selector',
        'depth input missing': 'sb_ai_skip_depth_missing',
        'selector already exists': 'sb_ai_skip_duplicate',
        'item_selector 候选均命中不足': 'sb_ai_skip_candidates_insufficient',
    };

    // select 控件当前 value 对应的 option 显示文本（找不到返回空串）
    function optionLabel(id, value) {
        const sel = document.getElementById(id);
        if (!sel || typeof sel.options !== 'object') return '';
        const target = String(value == null ? '' : value);
        const opt = Array.from(sel.options).find((o) => o.value === target);
        return opt ? opt.textContent.trim() : '';
    }

    // 把 applyAiSuggestions 的 key（item_selector / fields.title / links.<selector> / filters.<css>…）
    // 描述为可读文案，值取应用后的 draft 快照；未知 key 原样返回
    function describeApplied(key, draft) {
        const k = String(key == null ? '' : key);
        const d = draft && typeof draft === 'object' ? draft : {};
        if (k === 'item_selector') return t('sb_ai_label_item_selector', '列表选择器') + '：' + (d.itemSelector || '');
        if (k === 'name') return t('sb_ai_label_name', '名称') + '：' + (d.name || '');
        if (k === 'kind') return t('sb_ai_label_kind', '内容类型') + '：' + optionLabel('sbKind', d.kind);
        if (k === 'archetype') return t('sb_ai_label_archetype', '页面原型') + '：' + optionLabel('sbArchetype', d.archetype);
        if (k === 'trigger') return t('sb_ai_label_trigger', '触发频率') + '：' + optionLabel('sbTrigger', d.trigger);
        if (k === 'depth') return t('sb_ai_label_depth', '子页深度') + '：' + (d.depth != null ? d.depth : '');
        if (k.indexOf('fields.') === 0) {
            const name = k.slice('fields.'.length);
            const row = Array.isArray(d.fields) ? d.fields.find((f) => f && String(f.key) === name) : null;
            return t('sb_ai_label_field', '字段') + ' ' + name + '：' + (row ? row.css + ' ' + row.value : '');
        }
        if (k.indexOf('links.') === 0) {
            return t('sb_ai_label_link_rule', '子页链接规则') + '：' + k.slice('links.'.length);
        }
        if (k.indexOf('filters.') === 0) {
            return t('sb_ai_label_filters', '过滤规则') + '：' + k.slice('filters.'.length);
        }
        if (k === 'filters') return t('sb_ai_label_filters', '过滤规则');
        return k;
    }

    function renderAppliedResult(result, draft, summary) {
        const nodes = [];
        const applied = Array.isArray(result.applied) ? result.applied : [];
        const skipped = Array.isArray(result.skipped) ? result.skipped : [];

        if (applied.length) {
            nodes.push(makeLine('nws-sb-ai-result-label', t('sb_ai_applied_count', '已填充（$1 项）：', [applied.length])));
            const list = document.createElement('ul');
            list.className = 'nws-sb-ai-result-list';
            applied.forEach((item) => {
                const li = document.createElement('li');
                li.textContent = describeApplied(item, draft);
                list.appendChild(li);
            });
            nodes.push(list);
        }
        if (skipped.length) {
            nodes.push(makeLine('nws-sb-ai-result-label', t('sb_ai_skipped_count', '已跳过（$1 项）：', [skipped.length])));
            const list = document.createElement('ul');
            list.className = 'nws-sb-ai-result-list';
            skipped.forEach((item) => {
                const li = document.createElement('li');
                const key = item && item.key ? String(item.key) : '?';
                const reason = item && item.reason ? String(item.reason) : '';
                const reasonKey = SKIP_REASON_KEYS[reason];
                const reasonText = reasonKey ? t(reasonKey, reason) : reason;
                li.textContent = reasonText ? describeApplied(key, draft) + ' — ' + reasonText : describeApplied(key, draft);
                list.appendChild(li);
            });
            nodes.push(list);
        }
        appendValidationSummary(nodes, summary);
        nodes.push(makeLine('nws-sb-ai-result-hint', t('sb_ai_preview_hint', '请点真实预览核对后再保存导入。')));
        showResult(nodes);
    }

    // ===== 测试抓取（不依赖 AI 模型，不自动提交） =====
    const TEST_DETAIL_MAX_LEN = 120;

    function showTestResult(nodes) {
        if (!els.testResult) return;
        els.testResult.innerHTML = '';
        if (!nodes || !nodes.length) {
            els.testResult.hidden = true;
            return;
        }
        nodes.forEach((node) => els.testResult.appendChild(node));
        els.testResult.hidden = false;
    }

    function truncateText(text, max) {
        const s = String(text == null ? '' : text);
        return s.length > max ? s.slice(0, max) + '…' : s;
    }

    async function testCrawl() {
        const bridge = window.SourceBuilderBridge;
        if (!bridge || typeof bridge.testCrawl !== 'function') {
            setStatus('sb_ai_test_error', '测试抓取不可用：SourceBuilderBridge.testCrawl 未实现。');
            showTestResult([]);
            return;
        }
        // 跨源子页代理抓取的权限前置：必须在点击手势最前面发起（bridge 内部
        // 若有 await 会丢失手势）。拒绝时不阻断：继续测试抓取，content script
        // 会回报 need_permission 并由下方结果 UI 提示。
        if (bridge && typeof bridge.ensureOriginsPermission === 'function') {
            await bridge.ensureOriginsPermission(
                typeof bridge.pendingChildOrigins === 'function' ? bridge.pendingChildOrigins() : []
            );
        }
        let draft = null;
        try {
            draft = typeof bridge.getDraft === 'function' ? bridge.getDraft() : null;
        } catch (error) {
            draft = null;
        }
        const itemSelector = draft && draft.itemSelector ? String(draft.itemSelector).trim() : '';
        if (!itemSelector) {
            setStatus('sb_ai_test_error', '未配置列表选择器，请先填写列表选择器或先用 AI 生成。');
            showTestResult([]);
            return;
        }
        setStatus('sb_ai_status_testing', '正在测试抓取…');
        showTestResult([]);
        let res = null;
        try {
            res = await bridge.testCrawl({ limit: 3 });
        } catch (error) {
            res = { ok: false, error: { code: 'E_GENERIC', message: String((error && error.message) || error) } };
        }
        if (!res || typeof res !== 'object') {
            res = { ok: false, error: { code: 'E_GENERIC' } };
        }
        if (!res.ok) {
            const err = res.error || {};
            setStatus('sb_ai_test_error', err.message ? String(err.message) : '测试抓取失败。');
            const nodes = [makeLine('nws-sb-ai-result-hint', err.message ? String(err.message) : t('sb_ai_test_error', '测试抓取失败。'))];
            showTestResult(nodes);
            return;
        }
        const data = res.data && typeof res.data === 'object' ? res.data : {};
        const records = Array.isArray(data.records) ? data.records : [];
        renderTestResult(records);
    }

    function renderTestResult(records) {
        const nodes = [];
        if (!records.length) {
            setStatus('sb_ai_test_empty', '未抓到任何列表项。');
            showTestResult([makeLine('nws-sb-ai-result-hint', t('sb_ai_test_empty', '未抓到任何列表项。'))]);
            return;
        }
        nodes.push(makeLine('nws-sb-ai-result-label', t('sb_ai_test_result_title', '测试抓取结果（$1 条）', [records.length])));
        let anyDetail = false;
        records.forEach((record, index) => {
            if (!record || typeof record !== 'object') return;
            const list = record.list && typeof record.list === 'object' ? record.list : {};
            const detail = record.detail && typeof record.detail === 'object' ? record.detail : null;
            if (detail) anyDetail = true;
            nodes.push(makeLine('nws-sb-ai-result-label', t('sb_ai_test_record', '记录') + ' ' + (index + 1) + '/' + records.length));
            const title = list.title != null && String(list.title).trim() !== '' ? String(list.title).trim() : '';
            const link = list.link != null ? String(list.link) : '';
            if (title) nodes.push(makeLine('nws-sb-ai-result-list', t('sb_ai_test_list_title', '列表标题') + '：' + title));
            if (link && link !== title) nodes.push(makeLine('nws-sb-ai-result-list', t('sb_ai_test_list_link', '链接') + '：' + link));
            if (!title && !link) nodes.push(makeLine('nws-sb-ai-result-list', '—'));
            if (detail) {
                if (detail.title != null && String(detail.title).trim() !== '') {
                    nodes.push(makeLine('nws-sb-ai-result-list', t('sb_ai_test_detail_title', '子页标题') + '：' + truncateText(detail.title, TEST_DETAIL_MAX_LEN)));
                }
                if (detail.content != null && String(detail.content).trim() !== '') {
                    nodes.push(makeLine('nws-sb-ai-result-list', t('sb_ai_test_detail_content', '子页内容') + '：' + truncateText(detail.content, TEST_DETAIL_MAX_LEN)));
                }
                if (detail.published_at != null && String(detail.published_at).trim() !== '') {
                    // 「2026-12-02 17:32 来源： 新华社 …」→ 截掉「来源」及之后，只留日期时间
                    let pub = String(detail.published_at).trim();
                    const srcIdx = pub.indexOf('来源');
                    if (srcIdx !== -1) pub = pub.slice(0, srcIdx).trim();
                    if (pub) {
                        nodes.push(makeLine('nws-sb-ai-result-list', t('sb_ai_test_detail_date', '子页时间') + '：' + truncateText(pub, TEST_DETAIL_MAX_LEN)));
                    }
                }
                if (detail.source != null && String(detail.source).trim() !== '') {
                    // 去掉开头的「来源：」「来源:」与前导空格，只显示实际来源
                    const src = String(detail.source).replace(/^\s*来源\s*[:：]?\s*/, '');
                    if (src) {
                        nodes.push(makeLine('nws-sb-ai-result-list', t('sb_ai_test_detail_source', '子页发布源') + '：' + truncateText(src, TEST_DETAIL_MAX_LEN)));
                    }
                }
            }
            if (record.error != null && String(record.error).trim() !== '') {
                nodes.push(makeLine('nws-sb-ai-result-hint', '错误：' + String(record.error).trim()));
            }
        });
        if (!anyDetail) {
            // 按原因分流：权限缺失 / 跨源无法代理（兜底） / 未配置子页链接规则
            const errText = records
                .map((r) => (r && r.error != null ? String(r.error) : ''))
                .join(' ');
            if (/need_permission|E_PERMISSION/.test(errText)) {
                nodes.push(makeLine('nws-sb-ai-result-hint', t('sb_ai_test_need_permission', '缺少子页网站访问权限，请重新点击测试并允许访问')));
            } else if (/cross_origin/.test(errText)) {
                nodes.push(makeLine('nws-sb-ai-result-hint', t('sb_ai_test_cross_origin', '子页与列表页不同源且无法代理抓取')));
            } else {
                nodes.push(makeLine('nws-sb-ai-result-hint', t('sb_ai_test_list_only', '仅测到列表，配置子页链接规则后再测')));
            }
        }
        setStatus('sb_ai_status_test_done', '测试完成');
        showTestResult(nodes);
        if (els.testResult && typeof els.testResult.scrollIntoView === 'function') {
            els.testResult.scrollIntoView({ block: 'nearest' });
        }
    }

    // ===== 撤销 =====
    function undo() {
        const bridge = window.SourceBuilderBridge;
        if (!state.snapshot || !bridge || typeof bridge.restore !== 'function') return;
        bridge.restore(state.snapshot);
        state.snapshot = null;
        showResult(null);
        showTestResult([]);
        if (els.btnUndo) els.btnUndo.hidden = true;
        if (els.btnNext) els.btnNext.hidden = true;
        setStatus('sb_ai_status_undo_done', '已撤销 AI 修改。');
    }

    // 滚动到「真实预览」分组（不改表单）
    function scrollToPreview() {
        const target = document.querySelector('[data-sb-group="preview"]');
        if (target && typeof target.scrollIntoView === 'function') {
            target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }

    // ===== 事件绑定与初始化 =====
    function bindEvents() {
        if (els.btnGenerate) els.btnGenerate.addEventListener('click', generate);
        if (els.btnCancel) els.btnCancel.addEventListener('click', cancelGenerate);
        if (els.btnUndo) els.btnUndo.addEventListener('click', undo);
        if (els.btnSettings) els.btnSettings.addEventListener('click', openOptionsPage);
        if (els.btnTest) els.btnTest.addEventListener('click', testCrawl);
        if (els.btnNext) els.btnNext.addEventListener('click', scrollToPreview);
    }

    function cacheElements() {
        els.card = $('sbAiAssistant');
        els.status = $('sbAiStatus');
        els.intent = $('sbAiIntent');
        els.btnGenerate = $('sbAiGenerate');
        els.btnCancel = $('sbAiCancel');
        els.btnUndo = $('sbAiUndo');
        els.btnSettings = $('sbAiSettings');
        els.btnTest = $('sbAiTest');
        els.btnNext = $('sbAiNext');
        els.result = $('sbAiResult');
        els.testResult = $('sbAiTestResult');
    }

    function init() {
        cacheElements();
        if (!els.card) return;
        bindEvents();
        loadAiModelConfig();
    }

    // DOMContentLoaded 后初始化；元素缺失时短暂轮询兜底（本文件在 control-panel.js 前加载，
    // script 标签在 body 末尾，元素通常已就绪）
    function waitForDom(attempt) {
        const n = attempt || 0;
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => init());
            return;
        }
        if ($('sbAiAssistant')) {
            init();
            return;
        }
        if (n > 50) return;
        setTimeout(() => waitForDom(n + 1), 100);
    }

    waitForDom(0);
})();