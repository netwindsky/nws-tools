/**
 * js/app/panel/source-agent-core.js — 「添加源」Agent 编排核心（纯逻辑，无 DOM/chrome 依赖）
 *
 * 契约（以 tests/source-agent-core.test.js 为准）：
 *   run(request, deps)：discover → (chat list_plan → parseModelJson → sanitizeListPlan →
 *   validateList)* → fetchDetails →
 *   (chat detail_plan → parse → sanitizeDetailPlan → validateDetails)* → suggestion。
 *   默认无调用次数上限：循环直到成功、取消或不可重试错误；每轮携带上次失败/校验指标
 *   作为 repair 反馈。仅当调用方显式传入正整数 request.maxLlmCalls（总调用上限）或
 *   request.maxStageAttempts（单阶段尝试上限，测试/高级配置用）时才启用上限，
 *   耗尽返回 E_LLM_BUDGET；默认均为 Infinity。
 *   不调用 apply；finally 调用 dispose({runId, sampleSetId})（若提供）。
 *   取消：每个 await 后检查 deps.isCancelled()，返回 status:'cancelled'。
 *   不可重试 chat 错误码：E_PERMISSION / E_CONFIG / E_AUTH（直接透传返回）。
 *   上限耗尽：E_LLM_BUDGET；childUrls 为空：E_NO_DETAIL_LINKS；
 *   fetchDetails 权限缺失：status:'needs_permission' + resume；pages < 2：E_DETAILS_FAILED。
 *
 * 导出：run / buildListMessages / buildDetailMessages / sanitizeListPlan /
 * sanitizeDetailPlan / parseModelJson / normalizeUrl / urlsMatch。
 *
 * IIFE，无 ES module；浏览器下挂 window.SourceAgentCore，CommonJS 下 module.exports。
 */
(function () {
    'use strict';

    // ===== 常量 =====
    const MAX_CANDIDATES = 5;
    const MAX_SAMPLES_PER_CANDIDATE = 2;
    const MAX_STRING_LENGTH = 200;
    const MAX_INTENT_LENGTH = 500;
    const MAX_SELECTOR_LENGTH = 512;
    const MAX_FIELD_KEYS = 32;
    const MAX_LINKS = 3;
    // 默认无调用次数上限：仅显式传正整数才启用（见 run 的 budget/stageLimit 解析）
    const MAX_NAME_LENGTH = 128;
    const MAX_FILTERS = 32;
    // prompt 压缩时数组截断的元素个数（compactValue 的数组分支）
    const MAX_ARRAY_ITEMS = 4;

    // 允许的字段取值 token（与 source-builder 的 JSON_TOKENS 严格一致）
    const VALUE_PATTERN = /^@(text|html|href|datetime|x)$/;

    // 不可重试的 chat 错误码（权限/配置/认证：重试无意义）
    const NON_RETRYABLE_CHAT_CODES = ['E_PERMISSION', 'E_CONFIG', 'E_AUTH'];

    // prompt 压缩时剔除的键（含 html 的键一律丢弃，防原始 HTML 进入 prompt）
    const HTML_KEY_PATTERN = /html/i;

    const LIST_SYSTEM_PROMPT =
        'You are a web scraping rule assistant for the LIST page stage. ' +
        'Output ONLY a JSON object, no explanations, no markdown fences. ' +
        'Output schema: {"candidate_id":string,"item_selector":string,' +
        '"fields":{key:{"css":string,"value":string}},' +
        '"links":[{"selector":string,"method":"requests"|"playwright","filters":string[]}],' +
        '"filters":string[],"name":string,"kind":string,"archetype":string,"trigger":string,"depth":number}. ' +
        'value must be exactly one of: @text, @html, @href, @datetime, @x. ' +
        'If the context has candidates, item_selector MUST be exactly one of candidates[].selector values ' +
        '(or set candidate_id to the matching candidate id); do not invent free selectors unless no candidate fits. ' +
        'Describe detail-page links ONLY in "links"; never put a link key in "fields". ' +
        'Fields must be built only from tags/classes appearing in the provided samples; ' +
        'omit a field entirely if you cannot determine it. Leave uncertain values as empty string.';

    const DETAIL_SYSTEM_PROMPT =
        'You are a web scraping rule assistant for the DETAIL page stage. ' +
        'Output ONLY a JSON object, no explanations, no markdown fences. ' +
        'Output schema: {"child_fields":{key:{"css":string,"value":string}}}. ' +
        'child_fields MUST include "title" and "content"; recommended extra keys: published_at, author, summary. ' +
        'child_fields selectors MUST be chosen from the field_candidates provided in the context ' +
        '(each candidate has id/selector/sample); do not invent selectors. ' +
        'value must be exactly one of: @text, @html, @href, @datetime, @x. ' +
        'Omit a field entirely if you cannot determine it.';

    // ===== URL 规范化与匹配 =====
    function normalizeUrl(raw) {
        let s = String(raw == null ? '' : raw).trim();
        if (!s) return '';
        // 去 hash（必须在 URL 解析前处理，部分场景 URL 对象会保留 hash）
        const hashIdx = s.indexOf('#');
        if (hashIdx !== -1) s = s.slice(0, hashIdx);
        let parsed;
        try {
            parsed = new URL(s);
        } catch (error) {
            return '';
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        let host = parsed.hostname.toLowerCase();
        const port = parsed.port;
        let scheme = parsed.protocol === 'https:' ? 'https:' : 'http:';
        // 端口 443 → 强制 https 协议；端口 80 → 强制 http 协议；均丢弃端口
        if (port === '443') {
            scheme = 'https:';
        } else if (port === '80') {
            scheme = 'http:';
        } else if (port) {
            host = host + ':' + port;
        }
        let pathname = parsed.pathname || '/';
        if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
        return scheme + '//' + host + pathname + (parsed.search || '');
    }

    function urlsMatch(a, b) {
        const na = normalizeUrl(a);
        const nb = normalizeUrl(b);
        if (!na || !nb) return false;
        // 比较时忽略协议（http/https 视为同一页面）
        return na.replace(/^http[s]?:/, '') === nb.replace(/^http[s]?:/, '');
    }

    // ===== JSON 解析 =====
    // 去 ```json 围栏，取首个 { 到最后一个 }；失败返回 {ok:false, error}
    function parseModelJson(text) {
        const raw = String(text == null ? '' : text).trim();
        let body = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
        const first = body.indexOf('{');
        const last = body.lastIndexOf('}');
        if (first === -1 || last === -1 || last < first) {
            return { ok: false, error: { code: 'E_PARSE', message: '内容中未找到 JSON 对象。' } };
        }
        try {
            return { ok: true, value: JSON.parse(body.slice(first, last + 1)) };
        } catch (error) {
            return { ok: false, error: { code: 'E_PARSE', message: String((error && error.message) || error) } };
        }
    }

    // ===== prompt 压缩 =====
    function truncateString(value, max) {
        const s = String(value == null ? '' : value);
        return s.length > max ? s.slice(0, max) : s;
    }

    // 递归压缩任意结构：剔除含 html 的键、字符串截断、数组限长
    function compactValue(value, depth) {
        if (depth > 6) return '';
        if (value == null) return '';
        if (typeof value === 'string') return truncateString(value, MAX_STRING_LENGTH);
        if (typeof value === 'number' || typeof value === 'boolean') return value;
        if (Array.isArray(value)) {
            return value.slice(0, MAX_ARRAY_ITEMS).map((v) => compactValue(v, depth + 1));
        }
        if (typeof value === 'object') {
            const out = {};
            Object.keys(value).forEach((key) => {
                if (HTML_KEY_PATTERN.test(key)) return; // 剔除 html/outerHTML/rawHtml 等键
                out[key] = compactValue(value[key], depth + 1);
            });
            return out;
        }
        return '';
    }

    function compactCandidates(candidates) {
        const list = Array.isArray(candidates) ? candidates : [];
        return list.slice(0, MAX_CANDIDATES).map((c) => {
            if (!c || typeof c !== 'object') return {};
            const out = {};
            ['id', 'selector', 'count'].forEach((key) => {
                if (c[key] != null) out[key] = c[key];
            });
            const samples = Array.isArray(c.sample) ? c.sample : [];
            out.sample = samples.slice(0, MAX_SAMPLES_PER_CANDIDATE).map((s) => compactValue(s, 1));
            if (c.fields && typeof c.fields === 'object') out.fields = compactValue(c.fields, 1);
            return out;
        });
    }

    function buildRepairBlock(repair) {
        if (!repair) return null;
        const errors = Array.isArray(repair.errors) ? repair.errors : [];
        const lines = [];
        if (repair.stage) lines.push('stage: ' + String(repair.stage));
        if (errors.length) {
            lines.push('last attempt errors: ' + errors.map((e) => truncateString(e, 200)).join('; '));
        }
        if (repair.reason) lines.push('reason: ' + truncateString(repair.reason, 200));
        if (!lines.length) return null;
        return 'REPAIR: previous attempt failed. ' + lines.join(' | ') +
            ' Fix the errors and output ONLY a corrected JSON object.';
    }

    // repair 信息必须并入 user content 的 JSON payload（测试对 messages[1].content 做 JSON.parse）
    function buildUserContent(payload, repair) {
        const block = buildRepairBlock(repair);
        if (!block) return JSON.stringify(payload);
        const out = Object.assign({}, payload);
        out.repair = block;
        return JSON.stringify(out);
    }

    function buildListMessages(discovery, intent, draft, repair) {
        const ctx = discovery && typeof discovery === 'object' ? discovery : {};
        const payload = {
            task: 'list_plan',
            url: ctx.page && ctx.page.url ? ctx.page.url : '',
            pageTitle: ctx.page && ctx.page.title ? ctx.page.title : '',
            intent: truncateString(intent, MAX_INTENT_LENGTH),
            candidates: compactCandidates(ctx.candidates),
            linkPatterns: Array.isArray(ctx.linkPatterns)
                ? ctx.linkPatterns.slice(0, MAX_ARRAY_ITEMS).map((p) => compactValue(p, 1))
                : [],
        };
        if (draft && typeof draft === 'object') {
            payload.currentDraft = compactValue(draft, 1);
        }
        const messages = [
            { role: 'system', content: LIST_SYSTEM_PROMPT },
            { role: 'user', content: buildUserContent(payload, repair) },
        ];
        return messages;
    }

    function compactDetailPages(pages) {
        const list = Array.isArray(pages) ? pages : [];
        return list.slice(0, 2).map((p) => {
            if (!p || typeof p !== 'object') return {};
            const out = { url: truncateString(p.url, MAX_STRING_LENGTH) };
            if (p.field_candidates && typeof p.field_candidates === 'object') {
                const fc = {};
                Object.keys(p.field_candidates).slice(0, MAX_FIELD_KEYS).forEach((key) => {
                    const entries = Array.isArray(p.field_candidates[key]) ? p.field_candidates[key] : [];
                    fc[key] = entries.slice(0, 2).map((e) => compactValue(e, 2));
                });
                out.field_candidates = fc;
            }
            return out;
        });
    }

    function buildDetailMessages(detailContext, listPlan, intent, repair) {
        const ctx = detailContext && typeof detailContext === 'object' ? detailContext : {};
        const payload = {
            task: 'detail_plan',
            sampleSetId: ctx.sampleSetId != null ? ctx.sampleSetId : '',
            intent: truncateString(intent, MAX_INTENT_LENGTH),
            listPlan: listPlan && typeof listPlan === 'object'
                ? {
                    item_selector: truncateString(listPlan.item_selector, MAX_STRING_LENGTH),
                    fields: compactValue(listPlan.fields, 1),
                    links: Array.isArray(listPlan.links) ? listPlan.links.slice(0, MAX_LINKS).map((l) => compactValue(l, 1)) : [],
                }
                : null,
            pages: compactDetailPages(ctx.pages),
        };
        const messages = [
            { role: 'system', content: DETAIL_SYSTEM_PROMPT },
            { role: 'user', content: buildUserContent(payload, repair) },
        ];
        return messages;
    }

    // ===== sanitize =====
    function sanitizeSelector(value) {
        const s = String(value == null ? '' : value).trim();
        if (!s) return '';
        if (s.length > MAX_SELECTOR_LENGTH) return '';
        if (/javascript:/i.test(s)) return '';
        // '>' 是合法子代选择器（div > a）；仅拦截 '<'（防 HTML 注入）
        if (s.indexOf('<') !== -1) return '';
        return s;
    }

    function sanitizeValueToken(value) {
        const s = String(value == null ? '' : value).trim();
        return VALUE_PATTERN.test(s) ? s : '@text';
    }

    function sanitizeFieldMap(rawFields) {
        const out = {};
        if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) return out;
        Object.keys(rawFields).slice(0, MAX_FIELD_KEYS).forEach((key) => {
            const fieldKey = String(key).trim().slice(0, 64);
            if (!fieldKey) return;
            const entry = rawFields[key];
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
            if (!css) return; // 空/非法 css 丢弃
            out[fieldKey] = { css: css, value: sanitizeValueToken(tokenRaw) };
        });
        return out;
    }

    function sanitizeStringArray(list) {
        if (!Array.isArray(list)) return [];
        return list
            .map((f) => String(f == null ? '' : f).trim())
            .filter((f) => f && f.length <= MAX_SELECTOR_LENGTH && f.indexOf('<') === -1 && !/javascript:/i.test(f))
            .slice(0, MAX_FILTERS);
    }

    function sanitizeListPlan(raw, discovery) {
        const errors = [];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { ok: false, errors: ['plan 必须为对象'], plan: null };
        }
        const candidates = discovery && Array.isArray(discovery.candidates) ? discovery.candidates : [];
        void candidates;

        // item_selector：显式非空优先（须通过安全校验）；否则 candidate_id 映射到同 id 候选
        let itemSelector = sanitizeSelector(raw.item_selector);
        if (!itemSelector && raw.candidate_id != null && raw.candidate_id !== '') {
            const cid = String(raw.candidate_id);
            const matched = candidates.find((c) => c && String(c.id) === cid);
            if (matched) itemSelector = sanitizeSelector(matched.selector);
        }
        if (!itemSelector && raw.candidate_id != null && raw.candidate_id !== '') {
            errors.push('candidate_id 无法映射到候选 selector');
        }
        if (!itemSelector) {
            errors.push('item_selector 缺失或非法');
        }

        const fields = sanitizeFieldMap(raw.fields);

        // links：最多 3 条；method 非法回退 requests；filters 规整为字符串数组
        const links = [];
        const seenSelectors = Object.create(null);
        if (Array.isArray(raw.links)) {
            raw.links.forEach((entry) => {
                if (links.length >= MAX_LINKS) return;
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
                const selector = sanitizeSelector(entry.selector != null ? entry.selector
                    : entry.css != null ? entry.css : entry.link);
                if (!selector || seenSelectors[selector]) return;
                seenSelectors[selector] = true;
                let method = String(entry.method == null ? '' : entry.method).trim().toLowerCase();
                if (method !== 'requests' && method !== 'playwright') method = 'requests';
                links.push({ selector: selector, method: method, filters: sanitizeStringArray(entry.filters) });
            });
        }

        const name = String(raw.name == null ? '' : raw.name).trim().slice(0, MAX_NAME_LENGTH);
        const depthRaw = Number(raw.depth);
        const depth = Number.isFinite(depthRaw) ? Math.min(2, Math.max(0, Math.floor(depthRaw))) : null;

        if (errors.length) {
            return { ok: false, errors: errors, plan: null };
        }
        const plan = {
            item_selector: itemSelector,
            fields: fields,
            links: links,
            filters: sanitizeStringArray(raw.filters),
            depth: depth,
            name: name,
            trigger: typeof raw.trigger === 'string' ? raw.trigger.trim() : '',
            kind: typeof raw.kind === 'string' ? raw.kind.trim() : '',
            archetype: typeof raw.archetype === 'string' ? raw.archetype.trim() : '',
        };
        return { ok: true, errors: [], plan: plan };
    }

    function sanitizeDetailPlan(raw) {
        const errors = [];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { ok: false, errors: ['plan 必须为对象'], plan: null };
        }
        const childFields = sanitizeFieldMap(raw.child_fields);
        if (!childFields.title) errors.push('child_fields 缺 title（或 title css 为空被丢弃）');
        if (!childFields.content) errors.push('child_fields 缺 content（或 content css 为空被丢弃）');
        if (errors.length) {
            return { ok: false, errors: errors, plan: null };
        }
        return { ok: true, errors: [], plan: { child_fields: childFields } };
    }

    // ===== 结果构造 =====
    function makeError(code, message, extra) {
        const err = { code: code, message: message || '' };
        if (extra) Object.assign(err, extra);
        return err;
    }

    function makeResult(report) {
        return { ok: false, status: 'error', error: null, report: report };
    }

    // suggestion 组装：detail plan 的 child_fields 合并进 links[0]；
    // depth = clamp0-2(max(请求值, links 存在 ? 1 : 0))；空值规范化。
    function buildSuggestion(listPlan, detailPlan, requestedDepth) {
        const suggestion = {
            item_selector: listPlan.item_selector,
            fields: listPlan.fields,
            links: listPlan.links.map((l) => ({ selector: l.selector, method: l.method, filters: l.filters, child_fields: {} })),
            filters: listPlan.filters,
            depth: null,
            trigger: listPlan.trigger,
            kind: listPlan.kind,
            archetype: listPlan.archetype,
        };
        if (listPlan.name) suggestion.name = listPlan.name;

        if (detailPlan && detailPlan.child_fields && suggestion.links.length) {
            suggestion.links[0].child_fields = detailPlan.child_fields;
        }

        const requested = Number(requestedDepth);
        const base = Number.isFinite(requested) ? Math.floor(requested) : 0;
        const hasLinks = suggestion.links.length > 0 ? 1 : 0;
        suggestion.depth = Math.min(2, Math.max(0, Math.max(base, hasLinks)));
        return suggestion;
    }

    // 仅显式传入正整数才启用上限；否则 Infinity（默认无上限）
    function positiveLimit(value) {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? n : Infinity;
    }

    // ===== 编排 =====
    async function run(request, deps) {
        const req = request && typeof request === 'object' ? request : {};
        const d = deps && typeof deps === 'object' ? deps : {};
        // 默认无上限：总调用上限与单阶段尝试上限均为 Infinity；
        // 仅显式传入正整数 request.maxLlmCalls / request.maxStageAttempts 时启用。
        const budget = positiveLimit(req.maxLlmCalls);
        const listLimit = positiveLimit(req.maxStageAttempts);
        const detailLimit = positiveLimit(req.maxStageAttempts);
        const runId = req.runId != null ? req.runId : 'run-' + Date.now();
        const report = { llmCalls: 0, attempts: { list: 0, detail: 0 }, stages: [] };
        let sampleSetId = null;

        const isCancelled = typeof d.isCancelled === 'function'
            ? () => d.isCancelled() === true
            : () => false;

        const cancelledResult = () => ({ ok: false, status: 'cancelled', report: report });
        const fail = (code, message, extra) => {
            const r = makeResult(report);
            r.error = makeError(code, message, extra);
            return r;
        };

        try {
            // ---- 阶段 1：discover ----
            report.stages.push('discover');
            if (typeof d.onStage === 'function') d.onStage('discover', {});
            const discovery = await d.discover({ url: req.url, intent: req.intent || '' });
            if (isCancelled()) return cancelledResult();
            if (!discovery || discovery.ok !== true) {
                const code = discovery && discovery.error && discovery.error.code ? discovery.error.code : 'E_DISCOVER_FAILED';
                return fail(code, discovery && discovery.error && discovery.error.message ? discovery.error.message : 'discover 失败');
            }
            // request.url 为空时跳过 URL 匹配比较（入口 URL 未知的场景不强制校验）
            if (req.url && !urlsMatch(discovery.page && discovery.page.url, req.url)) {
                return fail('E_URL_MISMATCH', 'discover 返回的页面 URL 与请求 URL 不匹配。');
            }

            // ---- 阶段 2：list_plan 循环（解析/sanitize/validate 失败消耗预算重试） ----
            let listPlan = null;
            let listRepair = null;
            let listValidation = null;
            while (!listPlan) {
                if (report.llmCalls >= budget) {
                    return fail('E_LLM_BUDGET', 'LLM 调用上限耗尽（maxLlmCalls=' + budget + '）。');
                }
                if (report.attempts.list >= listLimit) {
                    return fail('E_LLM_BUDGET', 'list_plan 阶段尝试上限耗尽（maxStageAttempts=' + listLimit + '）。');
                }
                report.attempts.list += 1;
                report.stages.push('list_plan');
                if (typeof d.onStage === 'function') d.onStage('list_plan', { attempt: report.attempts.list });
                const messages = buildListMessages(discovery, req.intent || '', null, listRepair);
                const chatRes = await d.chat({ stage: 'list_plan', messages: messages, url: req.url });
                report.llmCalls += 1;
                if (isCancelled()) return cancelledResult();

                if (!chatRes || chatRes.ok !== true) {
                    const code = chatRes && chatRes.error && chatRes.error.code ? chatRes.error.code : 'E_CHAT_FAILED';
                    if (NON_RETRYABLE_CHAT_CODES.indexOf(code) !== -1) {
                        return fail(code, chatRes && chatRes.error && chatRes.error.message ? chatRes.error.message : 'chat 失败');
                    }
                    listRepair = { stage: 'list_plan', errors: ['chat 请求失败：' + code] };
                    continue;
                }

                const parsed = parseModelJson(chatRes.content);
                if (!parsed.ok) {
                    listRepair = { stage: 'list_plan', errors: ['返回内容无法解析为 JSON：' + (parsed.error && parsed.error.message || '')] };
                    continue;
                }
                const sanitized = sanitizeListPlan(parsed.value, discovery);
                if (!sanitized.ok) {
                    listRepair = { stage: 'list_plan', errors: sanitized.errors };
                    continue;
                }

                report.stages.push('validate_list');
                if (typeof d.onStage === 'function') d.onStage('validate_list', {});
                const validation = await d.validateList({ plan: sanitized.plan, discovery: discovery, url: req.url });
                if (isCancelled()) return cancelledResult();
                if (!validation || validation.ok !== true) {
                    listRepair = {
                        stage: 'list_plan',
                        errors: Array.isArray(validation && validation.errors) && validation.errors.length
                            ? validation.errors
                            : ['validateList 失败'],
                    };
                    continue;
                }
                // ok 但 childUrls 为空：结构性问题，不可通过重试修复，直接返回 E_NO_DETAIL_LINKS
                if (!Array.isArray(validation.childUrls) || !validation.childUrls.length) {
                    return fail('E_NO_DETAIL_LINKS', 'validateList 通过但未发现任何子页链接（childUrls 为空）。');
                }
                listPlan = sanitized.plan;
                listValidation = validation;
            }

            // ---- 阶段 3：fetchDetails ----
            report.stages.push('fetch_details');
            if (typeof d.onStage === 'function') d.onStage('fetch_details', {});
            const details = await d.fetchDetails({
                url: req.url,
                listPlan: listPlan,
                childUrls: listValidation.childUrls,
                origins: Array.isArray(listValidation.origins) ? listValidation.origins : [],
            });
            if (isCancelled()) return cancelledResult();

            if (!details || details.ok !== true) {
                const code = details && details.error && details.error.code ? details.error.code : 'E_DETAILS_FAILED';
                if (code === 'E_PERMISSION') {
                    return {
                        ok: false,
                        status: 'needs_permission',
                        resume: {
                            runId: runId,
                            listPlan: listPlan,
                            childUrls: listValidation.childUrls,
                            origins: Array.isArray(details && details.origins) ? details.origins
                                : (Array.isArray(listValidation.origins) ? listValidation.origins : []),
                        },
                        report: report,
                    };
                }
                return fail('E_DETAILS_FAILED', details && details.error && details.error.message ? details.error.message : '子页抓取失败');
            }

            const pages = Array.isArray(details.pages) ? details.pages : [];
            if (pages.length < 2) {
                return fail('E_DETAILS_FAILED', '子页抓取成功页面不足 2 条（实际 ' + pages.length + '），无法分析详情字段。');
            }
            sampleSetId = details.sampleSetId != null ? details.sampleSetId : null;

            // ---- 阶段 4：detail_plan 循环 ----
            let detailPlan = null;
            let detailRepair = null;
            while (!detailPlan) {
                if (report.llmCalls >= budget) {
                    return fail('E_LLM_BUDGET', 'LLM 调用上限耗尽（maxLlmCalls=' + budget + '）。');
                }
                if (report.attempts.detail >= detailLimit) {
                    return fail('E_LLM_BUDGET', 'detail_plan 阶段尝试上限耗尽（maxStageAttempts=' + detailLimit + '）。');
                }
                report.attempts.detail += 1;
                report.stages.push('detail_plan');
                if (typeof d.onStage === 'function') d.onStage('detail_plan', { attempt: report.attempts.detail });
                const detailContext = {
                    sampleSetId: sampleSetId,
                    pages: pages,
                    origins: Array.isArray(details.origins) ? details.origins : [],
                };
                const messages = buildDetailMessages(detailContext, listPlan, req.intent || '', detailRepair);
                const chatRes = await d.chat({ stage: 'detail_plan', messages: messages, url: req.url });
                report.llmCalls += 1;
                if (isCancelled()) return cancelledResult();

                if (!chatRes || chatRes.ok !== true) {
                    const code = chatRes && chatRes.error && chatRes.error.code ? chatRes.error.code : 'E_CHAT_FAILED';
                    if (NON_RETRYABLE_CHAT_CODES.indexOf(code) !== -1) {
                        return fail(code, chatRes && chatRes.error && chatRes.error.message ? chatRes.error.message : 'chat 失败');
                    }
                    detailRepair = { stage: 'detail_plan', errors: ['chat 请求失败：' + code] };
                    continue;
                }

                const parsed = parseModelJson(chatRes.content);
                if (!parsed.ok) {
                    detailRepair = { stage: 'detail_plan', errors: ['返回内容无法解析为 JSON：' + (parsed.error && parsed.error.message || '')] };
                    continue;
                }
                const sanitized = sanitizeDetailPlan(parsed.value);
                if (!sanitized.ok) {
                    detailRepair = { stage: 'detail_plan', errors: sanitized.errors };
                    continue;
                }

                report.stages.push('validate_details');
                if (typeof d.onStage === 'function') d.onStage('validate_details', {});
                const validation = await d.validateDetails({ plan: sanitized.plan, pages: pages, url: req.url });
                if (isCancelled()) return cancelledResult();
                if (!validation || validation.ok !== true) {
                    detailRepair = {
                        stage: 'detail_plan',
                        errors: Array.isArray(validation && validation.errors) && validation.errors.length
                            ? validation.errors
                            : ['validateDetails 失败'],
                    };
                    continue;
                }
                detailPlan = sanitized.plan;
            }

            // ---- 组装 suggestion ----
            const suggestion = buildSuggestion(listPlan, detailPlan, req.depth);
            report.suggestion = suggestion;
            return { ok: true, status: 'ok', suggestion: suggestion, report: report };
        } finally {
            if (typeof d.dispose === 'function') {
                try {
                    await d.dispose({ runId: runId, sampleSetId: sampleSetId });
                } catch (error) {
                    // dispose 失败不阻断结果返回
                }
            }
        }
    }

    // ===== 导出 =====
    const api = {
        run: run,
        buildListMessages: buildListMessages,
        buildDetailMessages: buildDetailMessages,
        sanitizeListPlan: sanitizeListPlan,
        sanitizeDetailPlan: sanitizeDetailPlan,
        parseModelJson: parseModelJson,
        normalizeUrl: normalizeUrl,
        urlsMatch: urlsMatch,
    };

    if (typeof module !== 'undefined' && module && typeof module.exports === 'object') {
        module.exports = api;
    }
    if (typeof window !== 'undefined') {
        window.SourceAgentCore = api;
    }
})();