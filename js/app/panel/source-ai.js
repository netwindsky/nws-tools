/**
 * js/app/panel/source-ai.js — 侧边栏「添加源」AI 辅助卡片
 *
 * 行为：采集页面结构（SourceBuilderBridge.collectAiContext）→ background AI 代理
 * （chrome.runtime.sendMessage action:'aiChat'）→ 解析建议 → 通过
 * window.SourceBuilderBridge.applyAiSuggestions 回填表单，带 snapshot/restore 撤销。
 * 绝不自动提交、不自动预览、不写 hermesBaseUrl/hermesToken。
 *
 * 契约（并行任务实现，本文件只调用）：
 *   window.SourceBuilderBridge.getDraft() / applyAiSuggestions(s) / snapshot()
 *   / restore(s) / collectAiContext({sendSamples, maxCandidates})
 *   window.AIModelConfig.loadModels() / pickModel(models, preferred)
 * 权限：manifest 仅 optional_host_permissions；chrome.permissions.request 必须在
 * 用户点击手势内同步发起，因此模型配置在初始化时缓存到内存。
 *
 * IIFE，无 ES module，不新增裸全局；由 control-panel.html 在 control-panel.js 之前加载。
 */
(function () {
    'use strict';

    // ===== 常量 =====
    const DEFAULT_SETTINGS = { enabled: true, model: '', sendSamples: false, adoptThreshold: 0.8 };
    const REQUEST_TIMEOUT_MS = 60000;
    const MAX_CANDIDATES = 5;
    const MAX_SELECTOR_LENGTH = 512;
    const MAX_FIELD_KEYS = 32;
    const MAX_NAME_LENGTH = 128;
    const MAX_LINKS = 3;

    // 允许的字段取值 token（与 source-builder 的 JSON_TOKENS 严格一致；
    // 字段行 select 只有这 5 个 option，任意 @属性名 回填会静默丢失）
    const VALUE_PATTERN = /^@(text|html|href|datetime|x)$/;

    const SYSTEM_PROMPT =
        'You are a web scraping rule assistant. Analyze the given page structure and output ONLY a JSON object, no explanations, no markdown fences. ' +
        'Output schema: {"name":string,"item_selector":string,"fields":{key:{"css":string,"value":string}},"links":[{"selector":string,"method":"requests"|"browser","filters":string[],"child_fields":{key:{"css":string,"value":string}}}],"filters":string[],"depth":number,"trigger":string,"kind":string,"archetype":string}. ' +
        'Field keys preferably: title, link, published_at, author, summary, category, tags, source. ' +
        'links: each entry describes a child-page (detail) link rule. "selector" is a selector INSIDE one list item pointing to the detail page (e.g. "a.title" or "a"); "method" defaults to "requests", use "browser" only if the detail page requires JS rendering; ' +
        '"child_fields" MUST use the selectors from page context detail.fields when present (do not invent them); recommended keys: title, content, published_at, author, summary, source (source comes from detail.fields.source when present). If no detail context exists, give only selector with an empty child_fields object. ' +
        'value must be exactly one of: @text, @html, @href, @datetime, @x. ' +
        'Selectors must be built only from tags/classes appearing in the provided page samples. ' +
        'If page context has candidates, item_selector MUST be exactly one of candidates[].selector values; never leave it empty when a candidate exists. ' +
        'fields values must always include a non-empty css/selector; omit the field entirely if you cannot determine it. ' +
        'Leave other values as empty string when uncertain. ' +
        'Example: {"name":"Example News","item_selector":".list > li","fields":{"title":{"css":"a.title","value":"@text"},"link":{"css":"a","value":"@href"}},"links":[{"selector":"a","method":"requests","filters":[],"child_fields":{"title":{"css":"h1","value":"@text"},"content":{"css":".article","value":"@text"}}}],"filters":[],"depth":1,"trigger":"","kind":"news","archetype":"portal_list"}';

    // ===== 状态 =====
    const state = {
        settings: Object.assign({}, DEFAULT_SETTINGS), // chrome.storage.sync sourceAiSettings
        model: null,        // { basename, baseurl, apikey, modelname } 缓存（点击手势内使用）
        hasModel: false,    // 缓存加载时是否已拿到可用模型
        snapshot: null,     // applyAiSuggestions 前的表单快照（撤销用）
        busy: false,        // 生成中防重入
    };

    let els = {};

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

    function setStatus(key, fallback) {
        if (!els.status) return;
        els.status.textContent = t(key, fallback);
        // data-state 供 CSS 着色：error/ok/默认（ink-2）
        const errorKeys = ['sb_ai_error_permission', 'sb_ai_error_timeout', 'sb_ai_error_network',
            'sb_ai_error_http', 'sb_ai_error_parse', 'sb_ai_error_generic',
            'sb_ai_status_no_candidates', 'sb_ai_status_disabled', 'sb_ai_status_no_model'];
        els.status.dataset.state = errorKeys.indexOf(key) !== -1 ? 'error'
            : (key === 'sb_ai_status_ready' || key === 'sb_ai_status_applied' || key === 'sb_ai_status_undo_done' ? 'ok' : '');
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

    // ===== 页面上下文采集 =====
    function collectContext() {
        const bridge = window.SourceBuilderBridge;
        if (!bridge || typeof bridge.collectAiContext !== 'function') {
            return Promise.resolve({ ok: false, error: 'SourceBuilderBridge.collectAiContext 不可用。' });
        }
        return bridge.collectAiContext({
            sendSamples: state.settings.sendSamples === true,
            maxCandidates: MAX_CANDIDATES,
        });
    }

    // ===== AI 请求 =====
    // 表单枚举（trigger/kind/archetype 的 select option value）：让模型只能填真实存在的值，
    // 避免编造值被 bridge 跳过。控件缺失时跳过该项。
    function collectEnumValues() {
        const out = { trigger: [], kind: [], archetype: [] };
        [['trigger', 'sbTrigger'], ['kind', 'sbKind'], ['archetype', 'sbArchetype']].forEach((pair) => {
            const sel = document.getElementById(pair[1]);
            if (!sel || typeof sel.options !== 'object') return;
            out[pair[0]] = Array.from(sel.options)
                .map((o) => o.value)
                .filter((v) => v !== '' && v != null);
        });
        return out;
    }

    function buildUserPrompt(context, intent) {
        return [
            'Page context JSON (list candidates with selectors, counts and samples):',
            JSON.stringify(context),
            'Current form draft JSON:',
            JSON.stringify((window.SourceBuilderBridge && typeof window.SourceBuilderBridge.getDraft === 'function')
                ? window.SourceBuilderBridge.getDraft() : {}),
            'Available enum values (use exact value or empty string): ' + JSON.stringify(collectEnumValues()),
            'candidates[].fields are analyzer-suggested relative selectors; prefer them for field mapping.',
            intent ? 'User intent: ' + intent : 'User intent: (none provided, infer from page structure).',
        ].join('\n\n');
    }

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
                        maxTokens: 1200,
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

    // ===== 解析与校验 =====
    function extractJson(text) {
        const raw = String(text || '').trim();
        // 去 ```json / ``` 围栏
        let body = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
        const first = body.indexOf('{');
        const last = body.lastIndexOf('}');
        if (first === -1 || last === -1 || last < first) return null;
        try {
            return JSON.parse(body.slice(first, last + 1));
        } catch (error) {
            return null;
        }
    }

    function sanitizeSelector(value) {
        const s = String(value == null ? '' : value).trim();
        if (!s) return '';
        if (s.length > MAX_SELECTOR_LENGTH) return '';
        if (/javascript:/i.test(s)) return '';
        // '>' 是合法子代选择器（div > a）；仅拦截 '<'（防 HTML 注入）
        if (s.indexOf('<') !== -1) return '';
        return s;
    }

    function sanitizeSuggestion(data) {
        if (!data || typeof data !== 'object') return null;
        const out = {};
        const name = String(data.name == null ? '' : data.name).trim();
        out.name = name.slice(0, MAX_NAME_LENGTH);

        // 容错 item selector：模型可能用 itemSelector/selector/list_selector 等键名
        out.item_selector = sanitizeSelector(
            data.item_selector != null && data.item_selector !== '' ? data.item_selector
                : data.itemSelector != null && data.itemSelector !== '' ? data.itemSelector
                    : data.selector != null && data.selector !== '' ? data.selector
                        : data.list_selector != null && data.list_selector !== '' ? data.list_selector
                            : data.listSelector);

        // 容错字段表：fields / field_mapping / attr 依次取第一个非空对象
        let rawFields = null;
        ['fields', 'field_mapping', 'attr'].forEach((key) => {
            if (rawFields) return;
            const candidate = data[key];
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) && Object.keys(candidate).length) {
                rawFields = candidate;
            }
        });
        if (!rawFields) rawFields = {};

        const fields = {};
        const keys = Object.keys(rawFields).slice(0, MAX_FIELD_KEYS);
        keys.forEach((key) => {
            const entry = rawFields[key];
            // 字段项容错：
            //   对象   {css|selector|css_selector, value|token}
            //   数组   [css, token]
            //   字符串 整串作 css，token 默认 @text
            let cssRaw = '';
            let tokenRaw = '';
            if (Array.isArray(entry)) {
                cssRaw = entry[0];
                tokenRaw = entry[1];
            } else if (entry && typeof entry === 'object') {
                cssRaw = entry.css || entry.selector || entry.css_selector || '';
                tokenRaw = entry.value || entry.token || '';
            } else if (typeof entry === 'string') {
                cssRaw = entry;
            }
            const css = sanitizeSelector(cssRaw);
            if (!css) return;
            let value = String(tokenRaw || '').trim();
            if (!VALUE_PATTERN.test(value)) value = '@text';
            const fieldKey = String(key).trim().slice(0, 64);
            if (!fieldKey) return;
            fields[fieldKey] = { css: css, value: value };
        });
        out.fields = fields;

        out.filters = Array.isArray(data.filters)
            ? data.filters.map((f) => sanitizeSelector(f)).filter(Boolean).slice(0, 32)
            : [];

        // 子页链接规则 links：最多 3 条，selector 去重；method 只接受 requests/browser；
        // child_fields 每项 {css|selector, value|token}，空 css 丢弃，非法 token 默认 @text
        const links = [];
        const seenSelectors = Object.create(null);
        if (Array.isArray(data.links)) {
            data.links.forEach((entry) => {
                if (links.length >= MAX_LINKS) return;
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
                const selector = sanitizeSelector(entry.selector != null ? entry.selector
                    : entry.css != null ? entry.css
                        : entry.link);
                if (!selector || seenSelectors[selector]) return;
                seenSelectors[selector] = true;
                let method = String(entry.method == null ? '' : entry.method).trim().toLowerCase();
                if (method !== 'requests' && method !== 'browser') method = 'requests';
                const filters = Array.isArray(entry.filters)
                    ? entry.filters.map((f) => sanitizeSelector(f)).filter(Boolean).slice(0, 32)
                    : [];
                const childFields = {};
                const rawChild = entry.child_fields && typeof entry.child_fields === 'object' && !Array.isArray(entry.child_fields)
                    ? entry.child_fields : null;
                if (rawChild) {
                    Object.keys(rawChild).slice(0, MAX_FIELD_KEYS).forEach((key) => {
                        const childEntry = rawChild[key];
                        let cssRaw = '';
                        let tokenRaw = '';
                        if (Array.isArray(childEntry)) {
                            cssRaw = childEntry[0];
                            tokenRaw = childEntry[1];
                        } else if (childEntry && typeof childEntry === 'object') {
                            cssRaw = childEntry.css || childEntry.selector || '';
                            tokenRaw = childEntry.value || childEntry.token || '';
                        } else if (typeof childEntry === 'string') {
                            cssRaw = childEntry;
                        }
                        const css = sanitizeSelector(cssRaw);
                        if (!css) return; // 空 css 丢弃
                        let value = String(tokenRaw || '').trim();
                        if (!VALUE_PATTERN.test(value)) value = '@text';
                        const fieldKey = String(key).trim().slice(0, 64);
                        if (!fieldKey) return;
                        childFields[fieldKey] = { css: css, value: value };
                    });
                }
                links.push({ selector: selector, method: method, filters: filters, child_fields: childFields });
            });
        }
        out.links = links;

        const depth = Number(data.depth);
        out.depth = Number.isFinite(depth) ? Math.min(2, Math.max(0, Math.floor(depth))) : null;

        out.trigger = typeof data.trigger === 'string' ? data.trigger.trim() : '';
        out.kind = typeof data.kind === 'string' ? data.kind.trim() : '';
        out.archetype = typeof data.archetype === 'string' ? data.archetype.trim() : '';
        return out;
    }

    // ===== 分析器兜底（确定性）=====
    // 分析器 suggestFields 产出候选级字段建议：{title:'h2', link:'a[href]', date:'span.date',
    // summary:'p.desc', tags:'a.tag', image:'img.thumb'}（相对列表项的选择器）。
    // 模型可能不给或给错字段选择器，此函数保证字段能填：
    //   - item_selector 不在候选列表中（空/容器选择器/幻觉）→ 强制改为选中候选的 selector；
    //   - fields 只补缺失 key，不覆盖 AI 已给的同名 key；image 跳过（UI 无 @src token）。
    function applyAnalyzerFallback(suggestion, contextData, draft) {
        const candidates = contextData && Array.isArray(contextData.candidates) ? contextData.candidates : [];
        if (!candidates.length) return suggestion || { item_selector: '', fields: {}, filters: [], depth: null, trigger: '', kind: '', archetype: '', name: '' };

        const sugg = suggestion || { item_selector: '', fields: {}, filters: [], depth: null, trigger: '', kind: '', archetype: '', name: '' };

        // 候选选择：suggestion.item_selector 精确命中 → draft.itemSelector 精确命中 → candidates[0]
        let chosen = null;
        const sSel = String(sugg.item_selector || '').trim();
        if (sSel) {
            chosen = candidates.find((c) => c && String(c.selector || '').trim() === sSel) || null;
        }
        if (!chosen) {
            const dSel = String((draft && draft.itemSelector) || '').trim();
            if (dSel) {
                chosen = candidates.find((c) => c && String(c.selector || '').trim() === dSel) || null;
            }
        }
        if (!chosen) chosen = candidates[0];
        const chosenSelector = chosen && String(chosen.selector || '').trim();
        // item_selector 为空或不在候选中 → 改为选中候选的 selector
        if (!sSel || !chosen || sSel !== chosenSelector) {
            sugg.item_selector = chosenSelector;
        }

        const candFields = chosen && chosen.fields && typeof chosen.fields === 'object' ? chosen.fields : null;
        if (!candFields) return sugg;

        // 兜底 links：AI 未给 links 时，用候选/draft 的 link 选择器自动构造一条子页链接规则。
        // detail.fields 存在时填 child_fields；detail 缺失（如子页 fetch 失败/CSP/跨域）时
        // 仍构造空 child_fields 的规则，至少让子页链接规则落到表单。
        const linksEmpty = !Array.isArray(sugg.links) || !sugg.links.length;
        if (linksEmpty) {
            let linkSel = candFields.link != null ? String(candFields.link).trim() : '';
            if (!linkSel && draft && Array.isArray(draft.fields)) {
                const draftLink = draft.fields.find((f) => f && String(f.key || '').trim() === 'link');
                linkSel = draftLink && draftLink.css != null ? String(draftLink.css).trim() : '';
            }
            if (linkSel) {
                const detail = contextData && contextData.detail && typeof contextData.detail === 'object' ? contextData.detail : null;
                const detailFields = detail && detail.fields && typeof detail.fields === 'object' ? detail.fields : null;
                const childFields = {};
                if (detailFields) {
                    [['title', '@text'], ['content', '@text'], ['published_at', '@datetime'], ['source', '@text']].forEach((pair) => {
                        const css = detailFields[pair[0]] != null ? String(detailFields[pair[0]]).trim() : '';
                        if (css) childFields[pair[0]] = { css: css, value: pair[1] };
                    });
                }
                sugg.links = [{ selector: linkSel, method: 'requests', filters: [], child_fields: childFields }];
                const depth = Number(sugg.depth);
                if (!Number.isFinite(depth) || depth === 0) sugg.depth = 1;
            }
        }

        // 只补缺失 key（AI 已给的非空 key 不覆盖）；image 跳过（UI 无 @src token）
        const plan = [
            { srcKey: 'title', outKey: 'title', value: '@text' },
            { srcKey: 'link', outKey: 'link', value: '@href' },
            { srcKey: 'date', outKey: 'published_at', value: '@datetime' },
            { srcKey: 'summary', outKey: 'summary', value: '@text' },
            { srcKey: 'tags', outKey: 'tags', value: '@text' },
        ];
        if (!sugg.fields || typeof sugg.fields !== 'object') sugg.fields = {};
        plan.forEach((entry) => {
            const existing = sugg.fields[entry.outKey];
            const existingCss = existing ? String(existing.css || '').trim() : '';
            if (existingCss) return; // AI 已给同名 key，不覆盖
            const css = String(candFields[entry.srcKey] || '').trim();
            if (!css) return;
            sugg.fields[entry.outKey] = { css: css, value: entry.value };
        });
        return sugg;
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

        state.busy = true;
        if (els.btnGenerate) els.btnGenerate.disabled = true;
        showResult(null);
        showTestResult([]);
        els.btnUndo.hidden = true;
        if (els.btnNext) els.btnNext.hidden = true;
        state.snapshot = null;

        // 权限请求必须同步发起（上面没有 await，手势仍在）；
        // 先给状态文案：Chrome 原生权限弹窗弹出时面板不会停在「就绪」
        setStatus('sb_ai_status_permission', '正在请求 AI 服务域名权限…');
        const perm = await requestProviderOriginSync(state.model);
        if (!perm.ok) {
            state.busy = false;
            if (els.btnGenerate) els.btnGenerate.disabled = false;
            setStatus(perm.code === 'E_CONFIG' ? 'sb_ai_error_generic' : 'sb_ai_error_permission',
                perm.code === 'E_CONFIG' ? '模型 Base URL 无效，请在设置中检查。' : '已拒绝访问 AI 服务域名的权限请求。');
            return;
        }

        try {
            setStatus('sb_ai_status_collecting', '正在采集页面结构…');
            const ctx = await collectContext();
            if (!ctx || !ctx.ok || !ctx.data) {
                setStatus('sb_ai_status_no_candidates', '未识别到候选列表，请先在页面上点选一个列表项。');
                return;
            }
            const candidates = Array.isArray(ctx.data.candidates) ? ctx.data.candidates : [];
            if (!candidates.length) {
                setStatus('sb_ai_status_no_candidates', '未识别到候选列表，请先在页面上点选一个列表项。');
                return;
            }

            setStatus('sb_ai_status_requesting', '正在请求 AI 生成建议…');
            const intent = els.intent ? els.intent.value.trim().slice(0, 500) : '';
            const messages = [
                { role: 'system', content: SYSTEM_PROMPT },
                { role: 'user', content: buildUserPrompt(ctx.data, intent) },
            ];
            const res = await callAiChatWithTimeout(state.model, messages);
            if (!res.ok) {
                const code = res.error && res.error.code ? res.error.code : 'E_GENERIC';
                setStatus(codeToStatusKey(code), 'AI 请求失败，请稍后重试。');
                return;
            }

            const data = extractJson(res.content);
            if (!data) {
                setStatus('sb_ai_error_parse', 'AI 返回内容无法解析为 JSON。');
                return;
            }

            // 兜底顺序：解析 → sanitize（null 不抛错，构造空对象）→ 取 draft → 分析器兜底 → apply
            const suggestion = sanitizeSuggestion(data) || { item_selector: '', fields: {}, filters: [], depth: null, trigger: '', kind: '', archetype: '', name: '' };
            const draft = (window.SourceBuilderBridge && typeof window.SourceBuilderBridge.getDraft === 'function')
                ? window.SourceBuilderBridge.getDraft() : null;
            const merged = applyAnalyzerFallback(suggestion, ctx.data, draft);

            const bridge = window.SourceBuilderBridge;
            if (!bridge || typeof bridge.applyAiSuggestions !== 'function') {
                setStatus('sb_ai_error_generic', '表单桥接不可用，无法填充建议。');
                return;
            }

            // 兜底后仍无可用规则（无候选且 AI 未给 selector/fields）：展示原始响应诊断
            if (!merged.item_selector && !Object.keys(merged.fields || {}).length) {
                showResult([
                    makeLine('nws-sb-ai-result-label', t('sb_ai_raw_label', 'AI 原始响应')),
                    makeRawResponseNode(res.content),
                ]);
                setStatus('sb_ai_error_generic', 'AI 未给出可用的列表选择器或字段，请重试或补充需求描述。');
                return;
            }

            const snap = typeof bridge.snapshot === 'function' ? bridge.snapshot() : null;
            const result = bridge.applyAiSuggestions(merged);
            state.snapshot = snap;

            // 应用后取 draft 快照，供 renderAppliedResult 描述实际写入值
            const draftAfter = typeof bridge.getDraft === 'function' ? bridge.getDraft() : null;
            renderAppliedResult(result || { applied: [], skipped: [] }, draftAfter);
            setStatus('sb_ai_status_applied', '已填充 AI 建议，请核对。');
            if (els.btnUndo) els.btnUndo.hidden = !state.snapshot;
            if (els.btnNext) els.btnNext.hidden = false;
        } finally {
            state.busy = false;
            if (els.btnGenerate) els.btnGenerate.disabled = false;
        }
    }

    function codeToStatusKey(code) {
        const map = {
            E_PERMISSION: 'sb_ai_error_permission',
            E_TIMEOUT: 'sb_ai_error_timeout',
            E_NETWORK: 'sb_ai_error_network',
            E_HTTP: 'sb_ai_error_http',
            E_PARSE: 'sb_ai_error_parse',
        };
        return map[code] || 'sb_ai_error_generic';
    }

    // bridge skip() 的 reason 字符串（source-builder.js applyAiSuggestions 精确字符串）→ i18n key
    const SKIP_REASON_KEYS = {
        'name not empty': 'sb_ai_skip_name_not_empty',
        'empty value': 'sb_ai_skip_empty_value',
        'no matching option': 'sb_ai_skip_no_option',
        'select missing': 'sb_ai_skip_select_missing',
        'not a number': 'sb_ai_skip_not_number',
        'empty filter': 'sb_ai_skip_empty_filter',
        'selector already exists': 'sb_ai_skip_duplicate',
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

    function renderAppliedResult(result, draft) {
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
        nodes.push(makeLine('nws-sb-ai-result-hint', t('sb_ai_preview_hint', '请点真实预览核对后再保存导入。')));
        showResult(nodes);
    }

    // 诊断信息：无可用规则时展示截断的原始响应（textContent，不用 innerHTML）
    function makeRawResponseNode(rawText) {
        const pre = document.createElement('pre');
        pre.className = 'nws-sb-ai-result-list';
        pre.textContent = String(rawText || '').slice(0, 800);
        return pre;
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
            nodes.push(makeLine('nws-sb-ai-result-hint', t('sb_ai_test_list_only', '仅测到列表，配置子页链接规则后再测')));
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
