/**
 * js/app/panel/source-builder.js — 侧边栏「添加源」视图
 *
 * 打开即绑定浏览器当前标签页，全部数据来自真实页面：
 *   侧边栏 → content：chrome.tabs.sendMessage(tabId, { type:'nwsSourcePicker', command:... })
 *     analyze  → { ok, page, candidates, tags, suggestions }
 *     start    → { ok }（用户在页面上点选，结果经 runtime 消息回来）
 *     stop     → { ok }
 *     preview  → { ok, count, records }
 *     getPage  → { ok, url }
 *   content → 侧边栏（点选完成）：chrome.runtime.sendMessage({
 *       type:'nwsSourcePickResult', mode, fieldKey, payload, pageUrl })
 *
 * 导入：chrome.runtime.sendMessage({ action:'hermesImportSource', payload:{ source, recipe } })
 *   → background 真实 POST {baseUrl}/api/sources/import（source-import-api §3）。
 * 无 mock 数据；任何拿不到的信息都显示空态/错误。
 *
 * IIFE，无 ES module，不新增 window 全局；由 control-panel.html 在 control-panel.js 之前加载。
 */
(function () {
    'use strict';

    // ===== 常量 =====
    // 预注册触发器全表（crawl-config-reference §5）；未知名称服务端静默回落 every_hour，故仅限注册名。
    const TRIGGERS = [
        { value: '', label: '不选择（一次性立即执行，不填 trigger）' },
        { value: 'every_5_seconds', label: '每 5 秒' },
        { value: 'every_30_seconds', label: '每 30 秒' },
        { value: 'every_45_seconds', label: '每 45 秒' },
        { value: 'every_1_minute', label: '每 1 分钟' },
        { value: 'every_5_minutes', label: '每 5 分钟' },
        { value: 'every_10_minutes', label: '每 10 分钟' },
        { value: 'every_15_minutes', label: '每 15 分钟' },
        { value: 'every_30_minutes', label: '每 30 分钟' },
        { value: 'every_45_minutes', label: '每 45 分钟' },
        { value: 'every_hour', label: '每小时' },
        { value: 'every_2_hours', label: '每 2 小时' },
        { value: 'every_4_hours', label: '每 4 小时' },
        { value: 'every_6_hours', label: '每 6 小时' },
        { value: 'every_8_hours', label: '每 8 小时' },
        { value: 'every_12_hours', label: '每 12 小时' },
        { value: 'every_day_8', label: '每天 08:00' },
        { value: 'every_day_12', label: '每天 12:00' },
        { value: 'every_day_16', label: '每天 16:00' },
        { value: 'every_day_20', label: '每天 20:00' },
        { value: 'every_week_monday', label: '每周一 00:00' },
        { value: 'every_week_wednesday', label: '每周三 00:00' },
        { value: 'every_week_friday', label: '每周五 00:00' },
        { value: 'every_week_sunday', label: '每周日 00:00' },
        { value: 'every_month_first_day', label: '每月 1 日 00:00' },
        { value: 'every_month_15th_day', label: '每月 15 日 00:00' },
        { value: 'every_month_last_day', label: '每月最后一天 00:00' },
    ];

    // 常用过滤节点开关（进入 template.filters，抽取前 decompose）
    const COMMON_FILTERS = [
        { key: 'script', css: 'script' },
        { key: 'style', css: 'style' },
        { key: 'nav', css: 'nav' },
        { key: 'header', css: 'header' },
        { key: 'footer', css: 'footer' },
        { key: 'aside', css: 'aside' },
        { key: 'ad', css: '.ad' },
        { key: 'ads', css: '.ads' },
        { key: 'comment', css: '.comment' },
        { key: 'share', css: '.share' },
        { key: 'related', css: '.related' },
        { key: 'pagination', css: '.pagination' },
    ];

    const JSON_TOKENS = ['@text', '@html', '@href', '@datetime', '@x'];

    // 取值 token 校验：不在 JSON_TOKENS 内（select 无对应 option）一律回退 '@text'，
    // 避免写入后提交时被静默改值/丢失
    function safeToken(raw) {
        const v = String(raw == null ? '' : raw).trim();
        return JSON_TOKENS.indexOf(v) !== -1 ? v : '@text';
    }

    // 子页抓取方式归一：后端只接受 requests / playwright / selenium；
    // 旧值 'browser' 归一为 'playwright'（保留浏览器渲染意图），其余未知值回退 'requests'
    function normalizeLinkMethod(raw) {
        const v = String(raw == null ? '' : raw).trim().toLowerCase();
        if (v === 'requests' || v === 'playwright' || v === 'selenium') return v;
        if (v === 'browser') return 'playwright';
        return 'requests';
    }

    const DEFAULT_BASE_URL = 'http://127.0.0.1:9001';

    // ===== 状态 =====
    const state = {
        tab: null,               // 当前活动标签页（页面卡数据源）
        page: null,              // content analyze 返回的 page（url 兜底来源）
        restricted: false,       // 受限页：不发消息，显示空态
        analyze: null,           // 最近一次 analyze 结果 { page, candidates, tags, suggestions }
        itemSelector: '',
        fields: [],              // [{ name, selector, token }]
        linkRules: [],           // [{ id, selector, method, filters[], childFields:[{name,selector,token,sample}], sampleHref }]
        activeLinkIndex: -1,     // 当前激活的链接规则（子页字段点选写回该规则；UI 高亮）
        linkSeq: 0,              // 链接规则自增 id
        filters: { custom: [], pick: [] },  // 自定义 CSS + 页面点选移除节点（进 template.filters）
        commonFilters: {},       // key -> bool
        tagFilters: [],          // [{ text, mode: 'include'|'exclude'|'ignore' }] 页面标签 chips
        tagField: null,          // tags 字段映射（映射标签元素）
        localTags: [],           // 本地标签（接口未定义，仅本地）
        pending: null,           // { kind, fieldKey } 等待点选结果
        // ===== 源页锁定（子页模式核心）=====
        sourceLocked: false,     // 已确认列表（候选「使用此列表」/页面点选/手动 itemSelector）后锁定源页
        sourceTabId: null,       // 锁定时的标签页 id
        sourceUrl: '',           // 锁定时的源页 URL（entry_url 兜底；子页不覆盖）
        sourcePage: null,        // { title, url, path, host } 源页信息（源卡持久显示）
        childMode: false,        // active tab 是子页（childTabId）时只更新子页卡，不 analyze/不渲染候选/不跑列表 preview
        childUrl: '',            // 子页 URL（link rule/子页字段样例用）
        pageSwitch: null,        // { tabId, url, title } 页面切换提示（非源非子页时显示）
        listSelector: '',        // 列表容器选择器（点选/候选带出，仅记录）
        preview: { count: 0, records: [], error: '', domCount: null, suggest: null },
        // ===== 子页预览（第 5 组真实预览的子页部分；testCrawl 前 3 条）=====
        detailPreview: { records: [], error: '', loading: false },
        detailPreviewSeq: 0,
        listTabId: null,
        childTabId: null,
        lastPayloadJson: '',
        lastResult: null,
        rpOpen: true,            // 「规则与请求预览」区块折叠状态（默认展开）
        previewFilters: [],      // 最近一次 preview 响应的 filters:[{selector,matched,records}]（picker 未返回时为空）
    };

    let els = {};
    let debounceTimers = {};

    // ===== 工具 =====
    const $ = (id) => document.getElementById(id);

    function esc(text) {
        const div = document.createElement('div');
        div.textContent = String(text == null ? '' : text);
        return div.innerHTML;
    }

    function showToast(message, variant) {
        const stack = document.querySelector('.nws-toast-stack');
        if (!stack) return;
        const toast = document.createElement('div');
        toast.className = 'nws-toast' + (variant ? ' nws-toast-' + variant : ' nws-toast-warn');
        toast.setAttribute('role', 'status');
        toast.textContent = message;
        stack.appendChild(toast);
        setTimeout(() => toast.remove(), 3200);
    }

    // 复制文本到剪贴板（navigator.clipboard 为主，非安全上下文回退 execCommand；成功/失败统一提示）
    function copyText(text) {
        const done = () => showToast('已复制请求 JSON。', 'ok');
        const fail = () => showToast('复制失败。', 'danger');
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, fail);
            return;
        }
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            ok ? done() : fail();
        } catch (error) {
            fail();
        }
    }

    function debounce(key, fn, ms) {
        clearTimeout(debounceTimers[key]);
        debounceTimers[key] = setTimeout(fn, ms == null ? 300 : ms);
    }

    // ===== i18n =====
    // 新增文案走 _locales（zh_CN/en）+ js/i18n/catalog.js；catalog 不可用时回退中文兜底。
    const t = (key, fallback, placeholders) => {
        if (window.I18nService && typeof window.I18nService.t === 'function') {
            const message = window.I18nService.t(key, placeholders == null ? null : placeholders, fallback);
            if (message) return message;
        }
        return fallback || key;
    };

    // ===== 样例 href 统一入口 =====
    // 所有入口（规则卡下拉 / 真实预览表 link / 子页预览卡 link / 预览自动回填）
    // 都经此函数写入链接规则的 sampleHref 并同步 state 与 DOM；不重复写状态同步代码。
    // 目标规则：有显式规则下标用该下标；否则优先 active 规则，再退到第一条有选择器的规则。
    // 自动回填（options.fillEmpty 且目标已有 sampleHref）不触发，保持「只补空」语义。
    // 无任何链接规则时返回 false（调用方可自行提示，如 opensample 的空守卫 toast）。
    function applySampleHref(url, options) {
        const opts = options && typeof options === 'object' ? options : {};
        const value = String(url == null ? '' : url).trim();
        if (!value) return false;
        let idx = typeof opts.ruleIndex === 'number' ? opts.ruleIndex : -1;
        if (idx < 0 || !state.linkRules[idx]) {
            idx = state.activeLinkIndex;
        }
        if (idx < 0 || !state.linkRules[idx]) {
            idx = state.linkRules.findIndex((r) => r && r.selector && r.selector.trim());
        }
        const rule = idx >= 0 ? state.linkRules[idx] : null;
        if (!rule) return false;
        if (opts.fillEmpty && rule.sampleHref) return false;
        if (rule.sampleHref === value) return false;
        rule.sampleHref = value;
        renderLinks();
        scheduleRequestPreview();
        return true;
    }

    // 已抓取记录中的可识别绝对 http(s) URL（下拉选项 / 预览表 / 子页卡共用判据）
    function crawledLinkRecords() {
        const records = state.preview && state.preview.records;
        if (!Array.isArray(records)) return [];
        const seen = {};
        const out = [];
        records.forEach((r) => {
            if (!r || typeof r !== 'object') return;
            const link = String(r.link == null ? '' : r.link).trim();
            if (!/^https?:\/\//i.test(link) || seen[link]) return;
            seen[link] = true;
            out.push(link);
        });
        return out;
    }

    // 下拉 option 可见文本：超长 URL 中间省略（value 仍是完整 URL）
    function shortUrlText(url) {
        const s = String(url || '');
        return s.length <= 80 ? s : s.slice(0, 48) + '…' + s.slice(-24);
    }

    // 无有效链接规则时点击 link 的提示（与 opensample 空守卫同语义）
    function sampleHrefNoRuleToast() {
        showToast(t('sb_sample_no_rule', '请先添加链接规则。'), 'warn');
    }

    // ===== 跨源子页 origin 权限（background 代理抓取前置） =====
    // content script 无 chrome.permissions；跨源子页代理抓取要求先授予子页
    // origin 的 host 权限。chrome.permissions.request 必须在用户手势内作为
    // 第一个异步动作发起，因此调用点都在点击处理函数最前面（见 bindEvents /
    // source-ai.js testCrawl）。用户拒绝不抛错，继续走抓取由 content script
    // 回报 need_permission 并由 UI 提示。

    // 当前列表页 origin（源页锁定 URL 优先，其次当前 tab/page URL）。
    function currentOrigin() {
        const urls = [state.sourceUrl, (state.tab && state.tab.url) || '', (state.page && state.page.url) || ''];
        for (const u of urls) {
            try {
                return new URL(u).origin;
            } catch (error) { /* 非法/空 URL 跳过 */ }
        }
        return '';
    }

    // 待授权的子页 origins：真实预览记录的 link + 链接规则 sampleHref，
    // 取 http(s) origin 去重，排除当前页 origin。
    function pendingChildOrigins() {
        const urls = [];
        const records = state.preview && state.preview.records;
        if (Array.isArray(records)) {
            records.forEach((r) => {
                if (r && typeof r === 'object' && r.link) urls.push(String(r.link));
            });
        }
        state.linkRules.forEach((rule) => {
            if (rule && rule.sampleHref) urls.push(String(rule.sampleHref));
        });
        const current = currentOrigin();
        const seen = {};
        const out = [];
        urls.forEach((u) => {
            try {
                const origin = new URL(u).origin;
                if (!/^https?:\/\//.test(origin) || origin === current || seen[origin]) return;
                seen[origin] = true;
                out.push(origin);
            } catch (error) { /* 非法 URL 跳过 */ }
        });
        return out;
    }

    // 确保子页 origins 已授权：直接 permissions.request，不做 contains 预检。
    // 原因：contains 回调在后续任务执行，用户手势已失效，后续 request 会失败
    // （"This function must be called during a user gesture"）。已授权时 Chrome
    // 立即回调 true 且不弹窗，因此无需预检。必须在用户手势内同步调用；不抛异常。
    // @param {string[]} origins origin 字符串（如 https://original.ifeng.com）
    // @returns {Promise<{ok: boolean, denied: string[]}>}
    function ensureOriginsPermission(origins) {
        const list = Array.isArray(origins) ? origins : [];
        if (!list.length) return Promise.resolve({ ok: true, denied: [] });
        const current = currentOrigin();
        const filtered = [];
        const seen = {};
        list.forEach((o) => {
            const origin = String(o || '');
            if (!/^https?:\/\/.+/.test(origin) || origin === current || seen[origin]) return;
            seen[origin] = true;
            filtered.push(origin);
        });
        if (!filtered.length) return Promise.resolve({ ok: true, denied: [] });
        return new Promise((resolve) => {
            try {
                // 同步发起，不加任何 await/回调层，保证调用点手势有效
                chrome.permissions.request({ origins: filtered.map((o) => o + '/*') }, (ok) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, denied: filtered, error: chrome.runtime.lastError.message });
                        return;
                    }
                    resolve(ok ? { ok: true, denied: [] } : { ok: false, denied: filtered });
                });
            } catch (error) {
                resolve({ ok: false, denied: filtered, error: String((error && error.message) || error) });
            }
        });
    }

    // 点击入口包装已内联到各监听器最前面（btnDetailPreview 点击 / source-ai.js
    // 测试抓取按钮经 bridge.ensureOriginsPermission），不再提供通用包装函数。

    // ===== 标签页绑定 =====
    function queryActiveTab() {
        return new Promise((resolve) => {
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                resolve(tabs && tabs[0] ? tabs[0] : null);
            });
        });
    }

    function isRestricted(url) {
        // 空 URL 不算受限：侧边栏上下文（无 tabs/activeTab 权限时）tabs.query 可能不返回 url，
        // 此时应继续 analyze 由 content script 回报真实页面信息，而不是显示受限文案。
        if (!url) return false;
        if (/^(chrome|chrome-extension|edge|about|moz|chrome-search|devtools|view-source|file):/i.test(url)) return true;
        if (/^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(url)) return true;
        if (/\.pdf(\?.*)?$/i.test(url)) return true;
        return false;
    }

    function pageUrl() {
        if (state.tab && state.tab.url) return state.tab.url;
        if (state.page && state.page.url) return state.page.url;
        return '';
    }

    // ===== 源页锁定与子页识别 =====
    // 规范化 URL：去 hash、去尾斜杠（比较用；显示保留原样）
    function normUrl(url) {
        return String(url || '').split('#')[0].replace(/\/+$/, '');
    }

    // 判断 url 是否命中已知子页：某规则 sampleHref，或源页试抽记录中的 link（忽略 hash/trailing slash）
    function isKnownChildUrl(url) {
        return findRuleIndexByUrl(url) >= 0 ||
            (() => {
                const n = normUrl(url);
                if (!n) return false;
                const records = state.preview && state.preview.records;
                return Array.isArray(records) && records.some((r) =>
                    r && typeof r === 'object' && r.link && normUrl(String(r.link)) === n);
            })();
    }

    // 按 sampleHref 找链接规则下标（忽略 hash/trailing slash），未命中返回 -1
    function findRuleIndexByUrl(url) {
        const n = normUrl(url);
        if (!n) return -1;
        return state.linkRules.findIndex((rule) => rule.sampleHref && normUrl(rule.sampleHref) === n);
    }

    // 新建一条链接规则（selector 默认取源 link 字段/候选 fields.link，可空）
    function makeLinkRule(selector, sampleHref) {
        state.linkSeq += 1;
        return {
            id: 'lr' + state.linkSeq,
            selector: selector || '',
            method: 'requests',
            filters: [],
            childFields: [],
            sampleHref: sampleHref || '',
        };
    }

    // 有效规则：selector 非空才进 payload/校验
    function validLinkRules() {
        return state.linkRules.filter((rule) => rule && rule.selector && rule.selector.trim());
    }

    // link 字段迁移：后端跳过 template.attr 的 'link' 键（链接必须放 template.links），
    // 故把字段映射中名为 'link' 且有选择器的行转为链接规则条目：
    //   - 按 selector 去重（已有同 selector 规则则复用，不重复添加）；
    //   - 从 state.fields 移除该行（DOM 为准 collectFieldsFromDom，state 同步后重建行）；
    //   - 迁移出规则且 depth 为 0 时抬到至少 1（depth=0 + 链接规则会被 validate 拦截）；
    //   - 有实际变更时重渲染 fields/links 并同步预览。
    // 调用时机：applyAiSuggestions 合并后、doImport 校验前、restore 之后。
    function migrateLinkFieldToRule() {
        if (!els.fields) return 0;
        // DOM 为准同步（用户可能刚输入未同步 state.fields）
        const domFields = collectFieldsFromDom();
        const linkRows = domFields.filter((f) => f.name.trim() === 'link');
        if (!linkRows.length) return 0;

        let migrated = 0;
        linkRows.forEach((f) => {
            const selector = (f.selector || '').trim();
            if (!selector) return; // 无选择器的空 link 行不迁移（validate 仍要求补全）
            const exists = state.linkRules.some((r) => r && r.selector && r.selector.trim() === selector);
            if (!exists) {
                const rule = makeLinkRule(selector, aiSampleHref());
                state.linkRules.push(rule);
                migrated += 1;
            }
        });

        state.fields = domFields.filter((f) => f.name.trim() !== 'link');
        renderFields();

        if (migrated > 0) {
            // depth=0 与链接规则冲突（validate 会拦）：自动抬到 1
            if (els.depth && (Number(els.depth.value) || 0) < 1) els.depth.value = '1';
            clampActiveLinkIndex();
            renderLinks();
        }
        scheduleRequestPreview();
        return migrated;
    }

    // active 下标合法性收敛（删规则/清空后调用）
    function clampActiveLinkIndex() {
        if (!state.linkRules.length) state.activeLinkIndex = -1;
        else if (state.activeLinkIndex < 0 || state.activeLinkIndex >= state.linkRules.length) {
            state.activeLinkIndex = 0;
        }
        return state.activeLinkIndex;
    }

    // 源页锁定：记录当前页为源（候选「使用此列表」/页面点选列表/手动确认 itemSelector 后调用）
    function lockSourcePage() {
        const url = pageUrl();
        if (!url) return;
        state.sourceLocked = true;
        state.sourceTabId = state.tab ? state.tab.id : null;
        state.sourceUrl = url;
        state.sourcePage = {
            title: (state.tab && state.tab.title) || (state.page && state.page.title) || '',
            url: url,
            path: parseUrlPath(url).path,
            host: parseUrlPath(url).host,
        };
        // 锁定即刷新页面卡（状态行「源页已锁定」）
        renderPageCard();
    }

    function parseUrlPath(url) {
        const out = { path: '', host: '' };
        try {
            const u = new URL(url);
            out.host = u.hostname;
            out.path = u.pathname + u.search;
        } catch (error) { /* 保留空串 */ }
        return out;
    }

    // 进入子页模式：不 analyze、不渲染候选/标签、不跑列表 preview。
    // active 规则解析：
    //   子页 URL 命中某规则 sampleHref → active=该规则；
    //   无任何规则 → 自动创建一条（selector 取源 link 字段/候选 fields.link，sampleHref=子页 URL），active=0；
    //   有规则但 URL 都不匹配 → active 保持 0/当前，不新增；用户可切换 active 或打开其他规则样例。
    function enterChildMode(tab, url) {
        state.childMode = true;
        state.childTabId = tab ? tab.id : null;
        state.childUrl = url || '';
        state.pageSwitch = null;
        renderChildBanner();
        renderPageSwitchBanner();
        renderPageCard();

        const matchedIdx = findRuleIndexByUrl(state.childUrl);
        if (matchedIdx >= 0) {
            state.activeLinkIndex = matchedIdx;
        } else if (!state.linkRules.length) {
            const linkField = state.fields.find((f) => f.name === 'link');
            const candFields = state.analyze && state.analyze.candidates && state.analyze.candidates[0] && state.analyze.candidates[0].fields;
            const selector = (linkField && linkField.selector) || (candFields && candFields.link) || '';
            state.linkRules.push(makeLinkRule(selector, state.childUrl));
            state.activeLinkIndex = 0;
            if (!selector) showToast('未找到链接选择器，请返回列表页选择链接。', 'warn');
        } else {
            clampActiveLinkIndex();
        }
        // 统一重渲染规则卡：更新 active 高亮与「当前子页」徽标（导航竞态下也会多次进入，幂等）
        renderLinks();
        scheduleRequestPreview();
        // 列表 preview 暂停：主动显示提示（不依赖遗留的 preview 调度）
        renderChildPreviewNotice();
    }

    // 返回列表页：先激活源 tab；URL 不符时 goBack 优先、失败再 update 回 sourceUrl。
    // 无 "tabs" 权限时 tabs.get 不返回 url，必须用 content script getPage 获取真实 URL。
    function backToListPage() {
        const tabId = state.sourceTabId != null ? state.sourceTabId : state.listTabId;
        if (typeof tabId !== 'number') {
            exitChildMode();
            return;
        }
        chrome.tabs.update(tabId, { active: true }, () => {
            if (chrome.runtime.lastError) {
                exitChildMode();
                return;
            }
            let decided = false;
            const goBackOrReload = () => {
                if (decided) return;
                decided = true;
                chrome.tabs.goBack(tabId, () => {
                    if (chrome.runtime.lastError) {
                        chrome.tabs.update(tabId, { url: state.sourceUrl }, () => exitChildMode());
                        return;
                    }
                    exitChildMode();
                });
            };
            try {
                chrome.tabs.sendMessage(tabId, { type: 'nwsSourcePicker', command: 'getPage' }, (resp) => {
                    if (chrome.runtime.lastError) {
                        // content script 不可用：无法判断 URL，优先 goBack（历史在源页时为 no-op）
                        goBackOrReload();
                        return;
                    }
                    const u = resp && resp.ok && resp.page && resp.page.url;
                    if (u && state.sourceUrl && normUrl(u) === normUrl(state.sourceUrl)) {
                        decided = true;
                        exitChildMode();
                        return;
                    }
                    goBackOrReload();
                });
            } catch (error) {
                goBackOrReload();
            }
        });
    }

    // 页面切换提示：非源非子页 → 显示提示（作为子页配置/返回列表页/重新绑定为新源页）
    function showPageSwitch(tab, url) {
        state.childMode = false;
        state.childTabId = null;
        state.childUrl = '';
        state.pageSwitch = {
            tabId: tab ? tab.id : null,
            url: url || '',
            title: (tab && tab.title) || (state.page && state.page.title) || '',
        };
        renderChildBanner();
        renderPageSwitchBanner();
    }

    // 重新绑定为新源页：清空源相关状态，用当前页重新 analyze（显式破坏性操作，需确认）
    async function rebindAsNewSource(tab) {
        const ok = window.confirm
            ? window.confirm('重新绑定会清空当前列表/字段/过滤/链接配置，以当前页面为新源页。确定继续？')
            : true;
        if (!ok) return;
        state.sourceLocked = false;
        state.sourceTabId = null;
        state.sourceUrl = '';
        state.sourcePage = null;
        state.itemSelector = '';
        state.fields = [];
        state.filters = { custom: [], pick: [] };
        state.linkRules = [];
        state.activeLinkIndex = -1;
        state.preview = { count: 0, records: [], error: '', domCount: null, suggest: null };
        state.previewFilters = [];
        state.childMode = false;
        state.childTabId = null;
        state.childUrl = '';
        state.pageSwitch = null;
        state.tab = tab || state.tab;
        els.itemSelector.value = '';
        // name/entry 预填当前页（源表单清空是显式操作）
        delete els.name.dataset.touched;
        els.name.value = '';
        const currentUrl = (state.tab && state.tab.url) || (state.page && state.page.url) || '';
        els.entryUrl.value = currentUrl.slice(0, 768);
        renderFields();
        renderLinks();
        renderPreview();
        renderChildBanner();
        renderPageSwitchBanner();
        const childCard = $('sbChildCard');
        if (childCard) childCard.hidden = true;
        els.btnAnalyze.hidden = false;
        await analyze(true);
        renderPageCard();
    }

    // 页面卡渲染：源模式显示当前页；子页模式显示「源列表页 + 当前子页」两卡
    function renderPageCard() {
        // 子页模式：由 renderChildPageCard 负责双卡渲染
        if (state.childMode) {
            renderChildPageCard();
            return;
        }
        const tab = state.tab || {};
        const page = state.page || {};
        const url = pageUrl();
        // 源已锁定但当前不是源页（pageSwitch 提示中）：源卡显示源页信息
        if (state.sourceLocked && state.sourcePage) {
            els.pageCardStatus.textContent = state.pageSwitch ? '页面切换（源已锁定）' : '源页已锁定';
            els.pageCardStatus.dataset.state = 'ok';
            els.btnAnalyze.hidden = !!state.pageSwitch;
            renderSourcePageCard();
            return;
        }
        if (state.restricted || !url) {
            els.pageCard.hidden = false;
            els.pageCardBody.hidden = true;
            els.pageCardEmpty.hidden = false;
            els.pageCardEmpty.textContent = state.restricted
                ? '当前页是浏览器内部页面 / 扩展页 / PDF / 应用商店，无法绑定。请切换到普通网页。'
                : '尚未获取到当前页面信息。点击「重新读取」重试。';
            els.pageCardStatus.textContent = '未连接';
            els.pageCardStatus.dataset.state = 'warn';
            return;
        }
        els.pageCardEmpty.hidden = true;
        els.pageCardBody.hidden = false;
        els.pageCardStatus.textContent = '已连接当前页';
        els.pageCardStatus.dataset.state = 'ok';
        els.btnAnalyze.hidden = false;
        renderCurrentPageCard(tab, page, url);
        // 名称按页面标题预填（仅首次，避免覆盖用户输入）
        const title = ((tab && tab.title) || (page && page.title) || '').trim();
        if (title && !els.name.value.trim() && !els.name.dataset.touched) {
            els.name.value = title.slice(0, 128);
        }
        // entry_url 预填当前页 URL（仅首次；子页模式下不覆盖列表的 entry_url）
        if (!els.entryUrl.value.trim() && !state.childMode) {
            els.entryUrl.value = url.slice(0, 768);
        }
    }

    // 未锁定时的「当前页」卡（原有单卡渲染，DOM 与 HTML 结构一致）
    function renderCurrentPageCard(tab, page, url) {
        const title = (tab.title || page.title || '').trim();
        const favicon = tab.favIconUrl || page.favicon || '';
        els.pageFavicon.src = favicon || '';
        els.pageFavicon.hidden = !favicon;
        els.pageTitle.textContent = title || url;
        els.pageUrl.textContent = url;
        const parsed = parseUrlPath(url);
        els.pagePath.textContent = parsed.path || '—';
        els.pageHost.textContent = parsed.host || '—';
    }

    // 源锁定后的源页卡：持久显示源 title/url/path（不随子页变化）
    function renderSourcePageCard() {
        const src = state.sourcePage || {};
        els.pageCardEmpty.hidden = true;
        els.pageCardBody.hidden = false;
        els.pageFavicon.src = '';
        els.pageFavicon.hidden = true;
        els.pageTitle.textContent = src.title || src.url || '';
        els.pageUrl.textContent = src.url || '';
        els.pagePath.textContent = src.path || '—';
        els.pageHost.textContent = src.host || '—';
    }

    // ===== 子页模式 UI：源列表页 + 当前子页双卡 =====
    // 复用静态 DOM（cacheElements 缓存的 els.* 始终有效）：
    //   源卡 = 现有 pageCard 结构（显示 sourcePage）；子页卡 = 新增 #sbChildCard 节点。
    // childMode 结束时恢复源卡文案并隐藏子页卡。
    function renderChildPageCard() {
        els.pageCard.hidden = false;
        els.pageCardEmpty.hidden = true;
        els.pageCardBody.hidden = false;
        els.btnAnalyze.hidden = true;

        const childTitle = (state.tab && state.tab.title) || '';
        const childUrl = (state.tab && state.tab.url) || state.childUrl || '';

        // 源卡：显示源页信息（持久，不随子页变化）
        els.pageCardStatus.textContent = '源页已锁定';
        els.pageCardStatus.dataset.state = 'ok';
        renderSourcePageCard();

        // 子页卡：静态声明于 HTML（#sbChildCard），缺失时懒创建；之后只更新内容
        let childCard = $('sbChildCard');
        if (!childCard) {
            childCard = document.createElement('section');
            childCard.id = 'sbChildCard';
            childCard.className = 'nws-sb-pagecard nws-sb-pagecard-child';
            childCard.setAttribute('aria-label', '当前子页');
            childCard.innerHTML =
                '<div class="nws-sb-pagecard-head">' +
                    '<span class="nws-sb-pagecard-status" data-state="ok">子页</span>' +
                    '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm" data-role="sbback">返回列表页</button>' +
                '</div>' +
                '<div class="nws-sb-pagecard-body">' +
                    '<div class="nws-sb-pagecard-title">' +
                        '<span class="nws-sb-pagecard-name" data-role="sbchildtitle"></span>' +
                    '</div>' +
                    '<p class="nws-sb-pagecard-url" data-role="sbchildurl"></p>' +
                '</div>';
            els.pageCard.parentNode.insertBefore(childCard, els.pageCard.nextSibling);
        }
        // 按钮事件绑定一次（静态卡或懒创建卡）
        const backBtn = childCard.querySelector('[data-role="sbback"]');
        if (backBtn && !backBtn.dataset.bound) {
            backBtn.dataset.bound = '1';
            backBtn.addEventListener('click', backToListPage);
        }
        childCard.hidden = false;
        childCard.querySelector('[data-role="sbchildtitle"]').textContent = childTitle || childUrl;
        childCard.querySelector('[data-role="sbchildurl"]').textContent = childUrl;
    }

    // 退出子页模式：恢复页面卡静态结构（文案由 renderPageCard 重填），隐藏子页卡
    function exitChildMode() {
        state.childMode = false;
        state.childTabId = null;
        state.childUrl = '';
        const childCard = $('sbChildCard');
        if (childCard) childCard.hidden = true;
        els.btnAnalyze.hidden = false;
        els.pageCardStatus.textContent = '已连接当前页';
        els.pageCardStatus.dataset.state = 'ok';
        renderChildBanner();
        renderPageSwitchBanner();
        renderPageCard();
        renderLinks();
        schedulePreview();
    }

    // 子页模式「重新读取」：只刷新当前子页卡/URL，不覆盖源
    async function refreshChildCard() {
        if (!state.childTabId) { bindCurrentTab({ force: true }); return; }
        const res = await sendToContent({ command: 'getPage' }, state.childTabId);
        if (res && res.ok && res.page) {
            state.childUrl = res.page.url || state.childUrl;
            if (state.tab && state.tab.id === state.childTabId) {
                state.page = res.page;
            }
        }
        const tab = await queryActiveTab();
        if (tab && state.childTabId && tab.id === state.childTabId) {
            state.tab = tab;
            if (!tab.url && res && res.ok && res.page) state.tab.url = res.page.url;
            state.childMode = true;
        }
        renderChildPageCard();
        scheduleRequestPreview();
    }

    // 子页模式 banner：配置提示（列表规则保持不变）
    function renderChildBanner() {
        let banner = $('sbChildBanner');
        if (!banner) {
            banner = document.createElement('p');
            banner.id = 'sbChildBanner';
            banner.className = 'nws-sb-childbanner';
            banner.hidden = true;
            banner.setAttribute('role', 'status');
            els.pageCard.parentNode.insertBefore(banner, els.pageCard);
        }
        if (state.childMode) {
            const srcTitle = (state.sourcePage && state.sourcePage.title) || '列表';
            const childTitle = (state.tab && state.tab.title) || state.childUrl || '';
            banner.textContent = '已进入子页模式：' + childTitle + ' — 正在为列表「' + srcTitle +
                '」配置子页字段；列表规则保持不变。';
            banner.hidden = false;
        } else {
            banner.textContent = '';
            banner.hidden = true;
        }
    }

    // 页面切换提示 banner：作为子页配置 / 返回列表页 / 重新绑定为新源页
    function renderPageSwitchBanner() {
        let banner = $('sbPageSwitchBanner');
        if (!banner) {
            banner = document.createElement('div');
            banner.id = 'sbPageSwitchBanner';
            banner.className = 'nws-sb-pageswitch';
            banner.hidden = true;
            els.pageCard.parentNode.insertBefore(banner, els.pageCard);
        }
        const sw = state.pageSwitch;
        if (!sw) {
            banner.hidden = true;
            banner.innerHTML = '';
            return;
        }
        banner.hidden = false;
        banner.innerHTML =
            '<p class="nws-sb-pageswitch-text">检测到页面切换：' + esc(sw.title || sw.url || '') +
                (sw.title && sw.url ? ' / ' + esc(sw.url) : '') + '</p>' +
            '<div class="nws-sb-pageswitch-actions">' +
                '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm" data-role="sbassub">作为子页配置</button>' +
                '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm" data-role="sbsourcelist">返回列表页</button>' +
                '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm nws-sb-pageswitch-danger" data-role="sbbindnew">重新绑定为新源页</button>' +
            '</div>';
        // innerHTML 每次重建节点，事件用 data-role 委托到容器（bindEvents 中一次性绑定）
    }

    async function bindCurrentTab(opts) {
        const tab = await queryActiveTab();
        if (!tab) {
            state.tab = null;
            state.restricted = false;
            renderPageCard();
            setAnalyzeEmpty('无法获取当前标签页。');
            return;
        }
        state.tab = tab;

        // 源未锁定：正常流程，分析当前页
        if (!state.sourceLocked) {
            if (isRestricted(tab.url)) {
                state.restricted = true;
                state.page = null;
                state.analyze = null;
                renderPageCard();
                setAnalyzeEmpty('受限页面，无法分析。');
                return;
            }
            state.restricted = false;
            renderPageCard();
            await analyze(true);
            return;
        }

        // ===== 源已锁定：handlePageForSource，绝不用子页 DOM 覆盖源状态 =====
        const url = tab.url || '';
        // tab.url 为空（侧边栏上下文）：用 content script getPage 拿真实 URL/title，拿不到则显示切换提示
        let page = null;
        let realUrl = url;
        if (!realUrl) {
            const res = await sendToContent({ command: 'getPage' }, tab.id);
            if (res && res.ok && res.page) {
                page = res.page;
                realUrl = res.page.url || '';
                tab.url = realUrl;
                tab.title = tab.title || res.page.title;
            }
        }
        if (page) state.page = page;

        // 回源页：以 URL 为唯一判据（同 tab 导航到子页后 tab.id 不变，不能凭 id 判断）；
        // realUrl 拿不到（getPage 失败）时不猜，落到页面切换提示。
        const isSourceTab = !!(state.sourceUrl && normUrl(realUrl) && normUrl(realUrl) === normUrl(state.sourceUrl));
        if (isSourceTab) {
            state.childMode = false;
            state.childTabId = null;
            state.childUrl = '';
            state.pageSwitch = null;
            state.restricted = false;
            renderPageCard();
            // 源页内容可能已变化（如用户手动刷新）：重新 analyze 以刷新候选/标签（不覆盖已确认的 itemSelector/fields）
            await analyze(true);
            return;
        }

        // 子页识别：
        //   1) 新 tab 场景：显式登记的 childTabId（与 sourceTabId 不同）命中当前 tab；
        //   2) 已在子页模式且 tab/URL 未变（含「作为子页配置」显式进入的同 tab 场景）；
        //   3) 同 tab 场景：URL 匹配 preview 记录 link / link 规则 sampleHref。
        const isChildTab = state.childTabId != null && state.sourceTabId != null &&
            state.childTabId !== state.sourceTabId && tab.id === state.childTabId;
        const staysChild = state.childMode && state.childTabId != null &&
            tab.id === state.childTabId && !!state.childUrl &&
            normUrl(realUrl) === normUrl(state.childUrl);
        if (isChildTab || staysChild || isKnownChildUrl(realUrl)) {
            state.restricted = false;
            enterChildMode(tab, realUrl);
            return;
        }

        // 其他页面：页面切换提示，不动源状态
        state.restricted = isRestricted(realUrl);
        renderPageCard();
        showPageSwitch(tab, realUrl);
    }

    // ===== 与 content script 通信 =====
    // 失败分类（调用方按 reason 区分文案）：
    //   'no_content'  chrome.tabs.sendMessage 抛错 / lastError（content script 不存在或旧版本未刷新）
    //   'no_response' 消息送达但无响应（content 未注册 nwsSourcePicker case）
    function sendToContent(message, tabIdOverride) {
        return new Promise((resolve) => {
            const tabId = typeof tabIdOverride === 'number' ? tabIdOverride : (state.tab && state.tab.id);
            if (typeof tabId !== 'number') {
                resolve({ ok: false, error: '无法确定当前标签页。', reason: 'no_tab' });
                return;
            }
            try {
                chrome.tabs.sendMessage(tabId, Object.assign({ type: 'nwsSourcePicker' }, message), (response) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, error: '请刷新当前页面后重试', reason: 'no_content' });
                        return;
                    }
                    if (!response || typeof response !== 'object') {
                        resolve({ ok: false, error: '页面未返回结果，请刷新当前页面后重试。', reason: 'no_response' });
                        return;
                    }
                    resolve(response);
                });
            } catch (error) {
                resolve({ ok: false, error: '请刷新当前页面后重试', reason: 'no_content' });
            }
        });
    }

    async function analyze(force) {
        if (state.restricted) return;
        // 源锁定后：子页模式/页面切换提示期间绝不 analyze（候选/标签必须保持源页数据）
        if (state.sourceLocked && (state.childMode || state.pageSwitch)) return;
        const res = await sendToContent({ command: 'analyze' });
        // 旧版 content script 可能返回 { success: false } / { ok: false, error: 'unsupported_command' }
        // （无 nwsSourcePicker case 的旧 toolsbar）：统一提示刷新，不透出英文错误码
        if (res.success === false || res.error === 'unsupported_command') {
            state.analyze = null;
            setAnalyzeEmpty('当前页面不支持分析，请刷新当前页面后重试。');
            return;
        }
        if (!res.ok) {
            // content script 不存在/旧版本（no_content/no_response）：提示刷新
            state.analyze = null;
            setAnalyzeEmpty(res.reason === 'no_content' || res.reason === 'no_response'
                ? (res.error || '请刷新当前页面后重试。')
                : (res.error || '分析失败。'));
            return;
        }
        state.analyze = res;
        if (res.page && res.page.url && (!state.tab || !state.tab.url)) {
            state.page = res.page;
            renderPageCard();
        }
        renderCandidates();
        renderTagChips();
        applySuggestions(res.suggestions);
        schedulePreview();
    }

    function setAnalyzeEmpty(text) {
        els.candidates.hidden = false;
        els.candidatesList.innerHTML = '';
        els.candidatesEmpty.hidden = false;
        els.candidatesEmpty.textContent = text || '当前页暂无可识别的列表。可直接点选列表项。';
    }

    function renderCandidates() {
        const list = state.analyze && state.analyze.candidates;
        els.candidates.hidden = false;
        els.candidatesList.innerHTML = '';
        if (!list || !list.length) {
            els.candidatesEmpty.hidden = false;
            els.candidatesEmpty.textContent = '未识别到候选列表。可在页面上直接点选列表项。';
            return;
        }
        els.candidatesEmpty.hidden = true;
        list.forEach((c, i) => {
            const card = document.createElement('article');
            card.className = 'nws-sb-cand';
            const sampleLink = (c.sample && c.sample.link) || '';
            const fieldKeys = candidateFieldKeys(c);
            card.innerHTML =
                '<div class="nws-sb-cand-head">' +
                    '<span class="nws-sb-cand-count">' + esc(c.count != null ? c.count : '?') + ' 项</span>' +
                    (c.sample && c.sample.title ? '<span class="nws-sb-cand-title">' + esc(c.sample.title) + '</span>' : '') +
                '</div>' +
                (sampleLink ? '<p class="nws-sb-cand-href">' + esc(sampleLink) + '</p>' : '') +
                (fieldKeys.length
                    ? '<p class="nws-sb-cand-fields">字段建议：' + fieldKeys.map((k) => esc(k)).join('、') + '</p>' : '') +
                '<div class="nws-sb-cand-actions">' +
                    '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm" data-role="use" data-idx="' + i + '">使用此列表</button>' +
                '</div>';
            els.candidatesList.appendChild(card);
        });
    }

    /**
     * picker 的字段建议是对象 { title:"h3 a", link:"a", date:"time", tags:".tag", ... }。
     * 统一转成 [{ name, selector, token }]：link 用 @href，其余 @text；跳过 image（当前 token 无法取 src）。
     */
    function normalizeFieldSuggestions(fields) {
        const out = [];
        if (!fields || typeof fields !== 'object') return out;
        Object.keys(fields).forEach((name) => {
            if (name === 'image') return;
            const selector = String(fields[name] || '').trim();
            if (!selector) return;
            out.push({ name: name, selector: selector, token: name === 'link' ? '@href' : '@text' });
        });
        return out;
    }

    /** 应用字段建议：仅在 state.fields 为空时填充，不覆盖用户已编辑的字段。 */
    function applyFieldSuggestions(fields) {
        if (state.fields.length > 0) return;
        const normalized = normalizeFieldSuggestions(fields);
        if (!normalized.length) return;
        state.fields = normalized;
        renderFields();
        schedulePreview();
    }

    function applySuggestions(suggestions) {
        // picker 的 suggestions 只有 { name, archetype, kind }，没有 fields。
        // 仅在用户未手动编辑（无 touched 标记）时应用；字段预填只由「使用此列表」/列表点选触发。
        if (!suggestions) return;
        if (suggestions.name && !els.name.dataset.touched && !els.name.value.trim()) {
            els.name.value = String(suggestions.name).slice(0, 128);
        }
        if (suggestions.archetype) {
            const opt = Array.from(els.archetype.options).find((o) => o.value === String(suggestions.archetype));
            if (opt) els.archetype.value = opt.value;
        }
        if (suggestions.kind) {
            const opt = Array.from(els.kind.options).find((o) => o.value === String(suggestions.kind));
            if (opt) els.kind.value = opt.value;
        }
    }

    // ===== 页面点选 =====
    // 页面点选启动。sourceLocked 时子页模式/切换提示期间只允许子页字段点选；
    // 源页模式（回源）或字段/链接/过滤点选需要源页上下文，禁止在子页上执行。
    async function startPick(kind, fieldKey, tabIdOverride, linkIndex) {
        if (state.restricted) {
            showToast('受限页面无法点选。', 'warn');
            return;
        }
        const targetTabId = typeof tabIdOverride === 'number' ? tabIdOverride : null;
        // 点选目标 tab 与 active tab 不一致时（子页字段点选场景）不依赖 active 页
        if (state.sourceLocked && kind !== 'childField' && (state.childMode || state.pageSwitch)) {
            showToast(state.childMode ? '请先返回列表页再选择列表/字段。' : '请先处理页面切换提示。', 'warn');
            return;
        }
        // 链接/子页字段点选归属规则下标：显式传入，否则取 active，再否则取 0
        let pendingLinkIndex = -1;
        if (kind === 'link' || kind === 'childField') {
            pendingLinkIndex = typeof linkIndex === 'number' ? linkIndex
                : (state.activeLinkIndex >= 0 ? state.activeLinkIndex : 0);
            if (kind === 'childField' && !state.linkRules[pendingLinkIndex]) {
                showToast('请先添加链接规则。', 'warn');
                return;
            }
        }
        // 子页字段点选仅允许在 childTabId 对应 tab 上执行
        if (kind === 'childField') {
            const activeTab = state.tab;
            const targetId = typeof tabIdOverride === 'number' ? tabIdOverride : (activeTab ? activeTab.id : null);
            if (state.childTabId == null || targetId !== state.childTabId) {
                showToast('请先切换到子页再选择子页字段。', 'warn');
                return;
            }
        }
        const msg = { command: 'start', mode: kind };
        if (fieldKey) msg.fieldKey = fieldKey;
        // picker 只读 request.itemSelector 作为 field/link/tag/filter 的 scope
        if (kind === 'field' || kind === 'link' || kind === 'filter') {
            if (!state.itemSelector) {
                showToast(kind === 'filter' ? '请先选择列表，再点选要移除的节点。' : '请先选择列表。', 'warn');
                return;
            }
            msg.itemSelector = state.itemSelector;
            msg.scope = state.itemSelector; // 兼容旧键
        }
        const res = await sendToContent(msg, targetTabId);
        if (!res.ok) {
            showToast(res.error === 'scope_not_found' ? '选区未找到：请先在页面上设置有效的列表选择器。' : (res.error || '点选启动失败。'), 'danger');
            return;
        }
        state.pending = { kind: kind, fieldKey: fieldKey || '', linkIndex: pendingLinkIndex };
        setPickHint('请在页面上点击要选取的' + pickLabel(kind) + '…', true);
    }

    function pickLabel(kind) {
        return ({ list: '列表项', field: '字段', link: '链接', filter: '要移除的节点', childField: '子页字段' })[kind] || '元素';
    }

    function stopPick() {
        sendToContent({ command: 'stop' });
        state.pending = null;
        setPickHint('', false);
    }

    function setPickHint(text, active) {
        els.pickHint.hidden = !text;
        els.pickHint.textContent = text;
        els.btnPickList.classList.toggle('nws-btn-primary', !!active);
    }

    function handlePickResult(message) {
        const pending = state.pending;
        if (!pending) return;
        state.pending = null;
        setPickHint('', false);

        if (pending.kind === 'list') {
            // picker 回传 payload:{ listSelector, itemSelector, count, sample, fields, samples, tags }
            const payload = message.payload && typeof message.payload === 'object' ? message.payload : {};
            if (payload.itemSelector) {
                state.itemSelector = String(payload.itemSelector);
                state.listSelector = payload.listSelector ? String(payload.listSelector) : state.listSelector;
                els.itemSelector.value = state.itemSelector;
                applyFieldSuggestions(payload.fields);
                // 页面点选列表 → 源页锁定（候选「使用此列表」/手动 itemSelector 同样锁定）
                lockSourcePage();
            }
            showToast('已填入列表选择器。', 'ok');
            schedulePreview();
            return;
        }
        if (pending.kind === 'field' && pending.fieldKey) {
            const sel = (message.payload && (message.payload.selector || message.payload.css)) || message.payload;
            if (sel) {
                const row = state.fields.find((f) => f.name === pending.fieldKey);
                if (row) row.selector = String(sel);
                renderFields();
                schedulePreview();
                scheduleRequestPreview();
            }
            return;
        }
        if (pending.kind === 'link') {
            const sel = (message.payload && (message.payload.selector || message.payload.css)) || message.payload;
            const href = message.payload && message.payload.href;
            if (sel) {
                let idx = typeof pending.linkIndex === 'number' ? pending.linkIndex : -1;
                let rule = state.linkRules[idx];
                if (!rule) {
                    rule = makeLinkRule('', href || '');
                    state.linkRules.push(rule);
                    idx = state.linkRules.length - 1;
                }
                rule.selector = String(sel);
                if (href) rule.sampleHref = String(href);
                state.activeLinkIndex = idx;
                renderLinks();
                scheduleRequestPreview();
            }
            return;
        }
        if (pending.kind === 'filter') {
            const sel = (message.payload && (message.payload.selector || message.payload.css)) || message.payload;
            if (sel) {
                const s = String(sel);
                if (state.filters.pick.indexOf(s) === -1) state.filters.pick.push(s);
                renderFilterChips();
                schedulePreview();
                scheduleRequestPreview();
            }
            return;
        }
        if (pending.kind === 'childField') {
            // 子页字段：名称来自发送时带的 fieldKey（规则卡内输入框），picker 原样回传。
            // 结果写回 pending.linkIndex 指定规则的 childFields（多规则互相隔离）。
            const name = message.fieldKey || '';
            const sel = message.payload && typeof message.payload.selector === 'string' ? message.payload.selector : '';
            const sampleText = message.payload && message.payload.text;
            const rule = state.linkRules[typeof pending.linkIndex === 'number' ? pending.linkIndex : state.activeLinkIndex];
            if (name && sel && rule) {
                const fields = rule.childFields || (rule.childFields = []);
                const existing = fields.find((f) => f.name === name);
                if (existing) {
                    existing.selector = String(sel);
                    existing.sample = sampleText ? String(sampleText) : existing.sample;
                } else {
                    fields.push({ name: String(name), selector: String(sel), token: '@text', sample: sampleText ? String(sampleText) : '' });
                }
                renderRuleFields(state.linkRules.indexOf(rule));
                renderLinksActive();
                scheduleRequestPreview();
                showToast('已为规则 ' + (state.linkRules.indexOf(rule) + 1) + ' 添加子页字段「' + name + '」。', 'ok');
            } else if (!name) {
                showToast('子页字段缺少名称，请在子页字段区填写名称后再点选。', 'warn');
            } else if (!rule) {
                showToast('对应链接规则已删除，请重新选择规则后再点子页字段。', 'warn');
            }
            return;
        }
    }

    // ===== 字段映射 =====
    // picker 的 fields 是对象 { title, link, date, tags, summary, image }（值为选择器字符串），不是数组。
    function candidateFieldKeys(c) {
        if (!c || !c.fields || typeof c.fields !== 'object') return [];
        return Object.keys(c.fields).filter((k) => k !== 'image');
    }

    function fieldRowHtml(f) {
        return (
            '<div class="nws-sb-frow" data-name="' + esc(f.name) + '">' +
                '<div class="nws-sb-frow-top">' +
                    '<input type="text" class="nws-input" data-role="name" aria-label="字段名" placeholder="字段名" value="' + esc(f.name) + '" maxlength="64">' +
                    '<button type="button" class="nws-sb-iconbtn" data-role="pick" aria-label="页面选择字段选择器">' +
                        '<svg class="nws-icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z"/></svg>' +
                    '</button>' +
                    '<button type="button" class="nws-sb-iconbtn nws-sb-iconbtn-danger" data-role="del" aria-label="删除字段">' +
                        '<svg class="nws-icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
                    '</button>' +
                '</div>' +
                '<div class="nws-sb-frow-bottom">' +
                    '<input type="text" class="nws-input nws-sb-mono" data-role="selector" aria-label="字段选择器（相对列表项）" placeholder="相对列表项的选择器，如 .title" value="' + esc(f.selector) + '">' +
                    '<select class="nws-select" data-role="token" aria-label="取值 token">' +
                        JSON_TOKENS.map((t) => '<option value="' + t + '"' + (t === f.token ? ' selected' : '') + '>' + t + '</option>').join('') +
                    '</select>' +
                '</div>' +
            '</div>'
        );
    }

    function renderFields() {
        els.fields.innerHTML = state.fields.map(fieldRowHtml).join('');
    }

    function collectFieldsFromDom() {
        return Array.from(els.fields.querySelectorAll('.nws-sb-frow')).map((row) => ({
            name: row.querySelector('[data-role="name"]').value.trim(),
            selector: row.querySelector('[data-role="selector"]').value.trim(),
            token: row.querySelector('[data-role="token"]').value,
        }));
    }

    // ===== 过滤标签（页面 chips + tags 字段映射） =====
    // picker 的 tags 是对象数组 { value, count, source }（旧版可能为字符串数组）；
    // 统一取 value 显示（兼容字符串），tagFilters 存 value，避免 [object Object]。
    function tagText(t) {
        if (t == null) return '';
        if (typeof t === 'string') return t;
        if (typeof t === 'object') {
            const v = t.value != null ? t.value : (t.text != null ? t.text : '');
            return String(v);
        }
        return String(t);
    }

    function renderTagChips() {
        const tags = (state.analyze && state.analyze.tags) || [];
        els.tagChips.innerHTML = '';
        if (!tags.length) {
            els.tagChipsEmpty.hidden = false;
            return;
        }
        els.tagChipsEmpty.hidden = true;
        tags.forEach((t) => {
            const text = tagText(t);
            if (!text) return;
            const entry = state.tagFilters.find((f) => f.text === text);
            const mode = entry ? entry.mode : 'ignore';
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'nws-sb-tagchip' + (mode !== 'ignore' ? ' nws-sb-tagchip-' + mode : '');
            chip.textContent = text + (mode === 'ignore' ? '' : mode === 'include' ? '（包含）' : '（排除）');
            chip.setAttribute('aria-pressed', String(mode !== 'ignore'));
            chip.addEventListener('click', () => {
                let cur = 'ignore';
                const existing = state.tagFilters.find((f) => f.text === text);
                if (existing) cur = existing.mode;
                const next = cur === 'ignore' ? 'include' : cur === 'include' ? 'exclude' : 'ignore';
                const idx = state.tagFilters.findIndex((f) => f.text === text);
                const rec = { text: text, mode: next };
                if (idx >= 0) state.tagFilters[idx] = rec; else state.tagFilters.push(rec);
                renderTagChips();
                renderPreview();
            });
            els.tagChips.appendChild(chip);
        });
    }

    // ===== 过滤规则 =====
    function allFilterCss() {
        const out = [];
        COMMON_FILTERS.forEach((f) => {
            if (state.commonFilters[f.key]) out.push(f.css);
        });
        state.filters.custom.forEach((c) => { if (c) out.push(c); });
        state.filters.pick.forEach((p) => { if (p) out.push(p); });
        return out;
    }

    function renderFilterChips() {
        els.filterPick.innerHTML = '';
        state.filters.pick.forEach((css, i) => {
            const chip = document.createElement('span');
            chip.className = 'nws-sb-tagchip';
            chip.textContent = css;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.setAttribute('aria-label', '移除 ' + css);
            btn.innerHTML = '<svg class="nws-icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
            btn.addEventListener('click', () => {
                state.filters.pick.splice(i, 1);
                renderFilterChips();
                schedulePreview();
            });
            chip.appendChild(btn);
            els.filterPick.appendChild(chip);
        });
    }

    // ===== 子页面抓取（多条链接规则，各规则独立子页字段） =====
    function renderLinks() {
        els.links.innerHTML = state.linkRules.map((rule, i) => linkRuleCardHtml(rule, i)).join('');
        state.linkRules.forEach((rule, i) => renderRuleFields(i));
        renderLinksActive();
    }

    // 「从已抓取列表选择」下拉：选项来自 state.preview.records 的 link（去重保序）；
    // 无可用链接时禁用并显示占位项。value 为完整 URL，可见文本超长中间省略。
    function samplePickOptionsHtml(rule) {
        const links = crawledLinkRecords();
        if (!links.length) {
            return '<option value="" disabled selected>' + esc(t('sb_sample_pick_empty', '暂无已抓取链接')) + '</option>';
        }
        return links.map((link) =>
            '<option value="' + esc(link) + '"' + (rule && rule.sampleHref === link ? ' selected' : '') + '>' + esc(shortUrlText(link)) + '</option>'
        ).join('');
    }

    // 下拉 change 后重建选项：当前规则已有 sampleHref 时恢复为选中态
    function refreshSamplePick(rule) {
        const pick = els.links.querySelector('[data-role="samplepick"]');
        if (!pick) return;
        pick.innerHTML = samplePickOptionsHtml(rule);
    }

    function linkRuleCardHtml(rule, i) {
        const isCurrentChild = state.childMode && state.childUrl &&
            rule.sampleHref && normUrl(rule.sampleHref) === normUrl(state.childUrl);
        return (
            '<div class="nws-sb-lrow" data-rule-idx="' + i + '">' +
                '<div class="nws-sb-lrow-head">' +
                    '<button type="button" class="nws-sb-rule-tab" data-role="setactive" aria-pressed="false">' +
                        '<span class="nws-sb-rule-dot" aria-hidden="true"></span>规则 ' + (i + 1) +
                        (isCurrentChild ? '<span class="nws-sb-rule-badge">当前子页</span>' : '') +
                        (rule.selector ? '' : '<span class="nws-sb-rule-badge nws-sb-rule-badge-empty">未设置选择器</span>') +
                    '</button>' +
                    '<button type="button" class="nws-sb-iconbtn nws-sb-iconbtn-danger" data-role="dellink" aria-label="删除链接规则 ' + (i + 1) + '">' +
                        '<svg class="nws-icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
                    '</button>' +
                '</div>' +
                '<div class="nws-sb-frow-top">' +
                    '<input type="text" class="nws-input nws-sb-mono" data-role="selector" aria-label="链接选择器（相对列表项）" placeholder="链接选择器，如 a.detail" value="' + esc(rule.selector) + '">' +
                    '<select class="nws-select" data-role="method" aria-label="子页抓取方式">' +
                        '<option value="requests"' + (rule.method === 'requests' ? ' selected' : '') + '>requests</option>' +
                        '<option value="playwright"' + (rule.method === 'playwright' ? ' selected' : '') + '>playwright</option>' +
                    '</select>' +
                '</div>' +
                '<p class="nws-field-hint nws-sb-link-meta">' + esc(t('sb_sample_href_label', '样例 href：')) + (rule.sampleHref ? esc(rule.sampleHref) : esc(t('sb_sample_not_set', '未获取'))) + '</p>' +
                '<div class="nws-sb-lrow-samplepick">' +
                    '<label class="nws-field-label" for="sbSamplePick' + i + '">' + esc(t('sb_sample_pick_label', '从已抓取列表选择')) + '</label>' +
                    '<select class="nws-select" id="sbSamplePick' + i + '" data-role="samplepick" aria-label="' + esc(t('sb_sample_pick_label', '从已抓取列表选择')) + '">' +
                        samplePickOptionsHtml(rule) +
                    '</select>' +
                '</div>' +
                '<div class="nws-sb-lrow-actions">' +
                    '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm" data-role="picklink">' + esc(t('sb_sample_pick_page', '页面选择链接')) + '</button>' +
                    '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm" data-role="opensample">' + esc(t('sb_sample_open_child', '打开样例子页')) + '</button>' +
                '</div>' +
                '<div class="nws-sb-childfields" data-role="childwrap"></div>' +
            '</div>'
        );
    }

    // 高亮当前 active 规则卡
    function renderLinksActive() {
        els.links.querySelectorAll('.nws-sb-lrow').forEach((card) => {
            const i = Number(card.dataset.ruleIdx);
            const active = i === state.activeLinkIndex;
            card.classList.toggle('nws-sb-lrow-active', active);
            const tabBtn = card.querySelector('[data-role="setactive"]');
            if (tabBtn) tabBtn.setAttribute('aria-pressed', String(active));
        });
    }

    // 单条规则的子页字段区（点选结果返回时只刷新该规则，保留其他卡输入焦点）
    function renderRuleFields(ruleIdx) {
        const card = els.links.querySelector('.nws-sb-lrow[data-rule-idx="' + ruleIdx + '"]');
        if (!card) return;
        const wrap = card.querySelector('[data-role="childwrap"]');
        const rule = state.linkRules[ruleIdx];
        if (!wrap || !rule) return;
        const fields = rule.childFields || [];
        const childModeHint = state.childMode
            ? '<p class="nws-field-hint nws-sb-link-childmode">子页模式：子页字段点选写回当前规则（规则 ' + (ruleIdx + 1) + '）。</p>'
            : '<p class="nws-field-hint">打开该规则的样例子页后，填写字段名并点「选择子页字段」。</p>';
        const rowsHtml = fields.map((f, i) =>
            '<div class="nws-sb-frow" data-idx="' + i + '">' +
                '<div class="nws-sb-frow-top">' +
                    '<input type="text" class="nws-input" data-role="cname" aria-label="子页字段名" value="' + esc(f.name) + '">' +
                    '<select class="nws-select" data-role="ctoken" aria-label="子页取值 token">' +
                        JSON_TOKENS.map((t) => '<option value="' + t + '"' + (t === f.token ? ' selected' : '') + '>' + t + '</option>').join('') +
                    '</select>' +
                    '<button type="button" class="nws-sb-iconbtn nws-sb-iconbtn-danger" data-role="delchild" aria-label="删除子页字段">' +
                        '<svg class="nws-icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
                    '</button>' +
                '</div>' +
                '<input type="text" class="nws-input nws-sb-mono" data-role="csel" aria-label="子页字段选择器" value="' + esc(f.selector) + '">' +
                (f.sample ? '<p class="nws-field-hint">样例：' + esc(f.sample) + '</p>' : '') +
            '</div>'
        ).join('');
        wrap.innerHTML =
            '<p class="nws-field-label">子页字段（值取自点选样例，无法跨域预览）</p>' +
            childModeHint +
            rowsHtml +
            '<div class="nws-sb-lrow-actions">' +
                '<div class="nws-sb-inline">' +
                    '<input type="text" class="nws-input" data-role="newchildname" aria-label="子页字段名" placeholder="子页字段名，如 content" maxlength="64">' +
                    '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm" data-role="pickchild">选择子页字段</button>' +
                    '<button type="button" class="nws-btn nws-btn-ghost nws-btn-sm" data-role="backlist">返回列表页</button>' +
                '</div>' +
            '</div>';
    }

    // ===== 本地标签 =====
    function renderLocalTags() {
        els.localTags.innerHTML = '';
        state.localTags.forEach((t, i) => {
            const chip = document.createElement('span');
            chip.className = 'nws-sb-tagchip';
            const label = document.createElement('span');
            label.textContent = t;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.setAttribute('aria-label', '删除标签 ' + t);
            btn.innerHTML = '<svg class="nws-icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
            btn.addEventListener('click', () => {
                state.localTags.splice(i, 1);
                renderLocalTags();
            });
            chip.appendChild(label);
            chip.appendChild(btn);
            els.localTags.appendChild(chip);
        });
    }

    function addLocalTag(raw) {
        const tag = String(raw || '').trim().replace(/[，,]+$/g, '');
        if (!tag) return;
        if (state.localTags.length >= 10) { showToast('本地标签最多 10 个。', 'warn'); return; }
        if (tag.length > 32) { showToast('单个标签不能超过 32 字符。', 'warn'); return; }
        if (state.localTags.indexOf(tag) !== -1) return;
        state.localTags.push(tag);
        renderLocalTags();
    }

    // ===== 规则与请求预览（常驻） =====
    // 数据来源：表单 DOM（collectFieldsFromDom / allFilterCss / els.*）+ state.preview（真实试抽）+
    // state.previewFilters（picker preview 响应中的 filters:[{selector,matched,records}]，未返回时为空）。
    // 不伪造任何规则；无值显示「未设置 / 待试抽 / 未测试」。

    function rpRow(label, value, note) {
        const v = (value == null || value === '') ? '未设置' : String(value);
        const noteHtml = note ? '<span class="nws-sb-rp-note">' + esc(note) + '</span>' : '';
        return '<div class="nws-sb-rp-row"><span class="nws-sb-rp-label">' + esc(label) + '</span><span class="nws-sb-rp-value">' + esc(v) + noteHtml + '</span></div>';
    }

    function rpBlock(title, rowsHtml, emptyText) {
        return '<section class="nws-sb-rp-block"><h3 class="nws-sb-rp-block-title">' + esc(title) + '</h3>' +
            (rowsHtml ? rowsHtml : '<p class="nws-sb-rp-empty">' + esc(emptyText) + '</p>') + '</section>';
    }

    function rpSampleFor(name) {
        const rec = state.preview.records && state.preview.records[0];
        if (!rec || typeof rec !== 'object') return null;
        return rec[name] != null ? String(rec[name]) : null;
    }

    function rpFieldStatus(f) {
        if (!f.name || !f.selector) return '不完整';
        if (state.preview.error) return '待试抽';
        if (state.preview.count === 0) return '试抽 0 条';
        const sample = rpSampleFor(f.name);
        return sample != null && sample !== '' ? '已命中' : '试抽未命中';
    }

    function renderRequestPreview() {
        if (!els.rpChecklist || !els.rpJson) return;

        const fields = collectFieldsFromDom();
        const filters = allFilterCss();

        // 1. 字段映射
        let fieldsHtml = '';
        if (fields.length) {
            fieldsHtml = fields.map((f) => {
                const sample = rpSampleFor(f.name);
                const status = rpFieldStatus(f);
                return '<div class="nws-sb-rp-row"><span class="nws-sb-rp-label">' + esc(f.name || '（未命名）') + '</span>' +
                    '<span class="nws-sb-rp-value"><code class="nws-sb-rp-code">' + esc(f.selector || '未设置') + '</code>' +
                    '<span class="nws-sb-rp-tag">' + esc(f.token || '@text') + '</span>' +
                    '<span class="nws-sb-rp-sample">' + (sample != null && sample !== '' ? '样例：' + esc(sample.slice(0, 80)) : '试抽未命中') + '</span>' +
                    '<span class="nws-sb-rp-status" data-state="' + (status === '已命中' ? 'ok' : 'warn') + '">' + esc(status) + '</span></span></div>';
            }).join('');
        }

        // 2. 过滤规则（picker 返回 filters:[{selector,matched,records}] 时显示真实数字；否则「待试抽」）
        let filtersHtml = '';
        if (filters.length) {
            filtersHtml = filters.map((css) => {
                const m = Array.isArray(state.previewFilters)
                    ? state.previewFilters.find((x) => x && x.selector === css)
                    : null;
                let detail;
                if (m && typeof m.matched === 'number') {
                    detail = '命中 ' + m.matched + ' 条' + (typeof m.records === 'number' ? '（移除 ' + m.records + ' 条记录）' : '');
                } else {
                    detail = '待试抽';
                }
                return '<div class="nws-sb-rp-row"><span class="nws-sb-rp-label"><code class="nws-sb-rp-code">' + esc(css) + '</code></span>' +
                    '<span class="nws-sb-rp-value">' + esc(detail) + '</span></div>';
            }).join('');
        }

        // 3. 子页链接规则（多条，各规则独立子页字段；空 selector 规则标注「不提交」）
        let linksHtml = '';
        if (state.linkRules.length) {
            linksHtml = state.linkRules.map((rule, ri) => {
                const valid = !!(rule.selector && rule.selector.trim());
                let html = '<div class="nws-sb-rp-row"><span class="nws-sb-rp-label">链接规则 ' + (ri + 1) + '</span>' +
                    '<span class="nws-sb-rp-value"><code class="nws-sb-rp-code">' + esc(rule.selector || '未设置') + '</code>' +
                    '<span class="nws-sb-rp-tag">' + esc(rule.method || 'requests') + '</span>' +
                    (valid ? '' : '<span class="nws-sb-rp-tag">不提交</span>') +
                    '<span class="nws-sb-rp-sample">样例 href：' + (rule.sampleHref ? esc(rule.sampleHref) : '未获取') + '</span></span></div>';
                const childFields = rule.childFields || [];
                if (childFields.length) {
                    html += childFields.map((cf) =>
                        '<div class="nws-sb-rp-row nws-sb-rp-sub"><span class="nws-sb-rp-label">' + esc(cf.name || '（未命名）') + '</span>' +
                        '<span class="nws-sb-rp-value"><code class="nws-sb-rp-code">' + esc(cf.selector || '未设置') + '</code>' +
                        '<span class="nws-sb-rp-tag">' + esc(cf.token || '@text') + '</span>' +
                        '<span class="nws-sb-rp-sample">' + (cf.sample ? '样例：' + esc(cf.sample.slice(0, 80)) : '未测试') + '</span></span></div>'
                    ).join('');
                }
                return html;
            }).join('');
        }

        // 4. 调度与运行
        const triggerOpt = TRIGGERS.find((t) => t.value === els.trigger.value);
        const triggerText = els.trigger.value ? (triggerOpt ? triggerOpt.label : els.trigger.value) : '立即执行一次（不填 trigger）';
        const dedupText = els.dedupStrategy.value === 'fields'
            ? 'fields（' + (els.dedupFields.value.trim() || '未填字段') + '）'
            : els.dedupStrategy.value;
        const incText = els.incMode.value === 'none' ? '不启用'
            : els.incMode.value + (els.incField.value.trim() ? '（字段 ' + els.incField.value.trim() + '）' : '');
        const rateText = 'qps ' + (els.qps.value || '未设置') + ' / 并发 ' + (els.concurrency.value || '未设置') +
            ' / 间隔 ' + (els.interval.value || '未设置') + 'ms / 退避 ' + (els.backoff.value.trim() || '未设置');
        const retentionParts = [];
        if (els.retentionRecords.value.trim() !== '') retentionParts.push('records ' + els.retentionRecords.value.trim() + ' 天');
        if (els.retentionInternal.value.trim() !== '') retentionParts.push('内部 ' + els.retentionInternal.value.trim() + ' 天');
        if (els.retentionPublished.value.trim() !== '') retentionParts.push('已发布 ' + els.retentionPublished.value.trim() + ' 天');
        const scheduleHtml =
            rpRow('trigger', triggerText) +
            rpRow('depth', els.depth.value) +
            rpRow('dedup', dedupText) +
            rpRow('incremental', incText) +
            rpRow('rate_limit', rateText) +
            rpRow('compliance', 'robots: ' + els.robots.value + ' / tos: ' + els.tos.value) +
            rpRow('retention', retentionParts.length ? retentionParts.join('，') : '') +
            rpRow('note', els.note.value.trim());

        // 5. 源设置
        const ladder = collectLadder();
        const sourceHtml =
            rpRow('name', els.name.value.trim()) +
            rpRow('entry_url', els.entryUrl.value.trim()) +
            rpRow('archetype', els.archetype.value) +
            rpRow('risk_tier', els.riskTier.value) +
            rpRow('kind', els.kind.value ? els.kind.value : '未设置（默认 news）') +
            rpRow('ladder', ladder.length ? ladder.join('、') : '') +
            rpRow('enabled', els.enabled.checked ? '启用' : '停用');

        // 6. 本地标签与过滤标签（本地，不随导入提交）
        const localHtml =
            rpRow('本地标签', state.localTags.length ? state.localTags.join('、') : '', '本地，不随导入提交') +
            rpRow('过滤标签 include', state.tagFilters.filter((f) => f.mode === 'include').map((f) => f.text).join('、'), '本地，不随导入提交') +
            rpRow('过滤标签 exclude', state.tagFilters.filter((f) => f.mode === 'exclude').map((f) => f.text).join('、'), '本地，不随导入提交');
        // 页面标签字段若在 attr 中则照常显示
        let tagFieldRow = '';
        if (state.tagField && state.tagField.name && state.tagField.selector) {
            tagFieldRow = rpRow('标签字段 ' + state.tagField.name, state.tagField.selector + '（' + state.tagField.token + '）', '随导入提交');
        }

        // 试抽状态行
        let previewStatus = '尚未试抽';
        if (state.preview.error) previewStatus = '试抽失败：' + state.preview.error;
        else if (state.preview.count > 0) previewStatus = '试抽 ' + state.preview.count + ' 条';
        else if (state.itemSelector) previewStatus = '试抽 0 条';

        els.rpChecklist.innerHTML =
            '<div class="nws-sb-rp-row nws-sb-rp-previewstatus"><span class="nws-sb-rp-label">试抽状态</span><span class="nws-sb-rp-value">' + esc(previewStatus) + '</span></div>' +
            rpBlock('字段映射', fieldsHtml, '暂无字段映射。') +
            rpBlock('过滤规则', filtersHtml + tagFieldRow, '暂无过滤规则。') +
            rpBlock('子页链接规则', linksHtml, '暂无链接规则。') +
            rpBlock('调度与运行', scheduleHtml, '') +
            rpBlock('源设置', sourceHtml, '') +
            rpBlock('本地标签与过滤标签', localHtml, '暂无本地标签。');

        // 请求 JSON：buildPayload() 当前配置（未过校验也显示，不阻止）
        let jsonText = '';
        try {
            jsonText = JSON.stringify(buildPayload(), null, 2);
        } catch (error) {
            jsonText = '{\n  "error": "' + esc(String((error && error.message) || error)) + '"\n}';
        }
        els.rpJson.textContent = jsonText;
    }

    function scheduleRequestPreview() {
        debounce('requestPreview', renderRequestPreview, 200);
    }

    function setRpOpen(open) {
        state.rpOpen = !!open;
        if (els.rpBody) els.rpBody.hidden = !state.rpOpen;
        if (els.rpToggle) {
            els.rpToggle.textContent = state.rpOpen ? '收起' : '展开';
            els.rpToggle.setAttribute('aria-expanded', String(state.rpOpen));
        }
    }

    // ===== 预览 =====
    function schedulePreview() {
        debounce('preview', runPreview, 300);
    }

    async function runPreview() {
        if (state.restricted) {
            // 受限页不抓取；仅清空上一次预览的 DOM 命中数/建议字段，避免旧值残留误导（不重渲染，保持既有行为）
            if (state.preview) { state.preview.domCount = null; state.preview.suggest = null; }
            return;
        }
        // 子页模式：跳过对当前子页页面重新执行 preview 抓取（避免 records 被覆盖成空），
        // 但保留缓存记录：仍渲染真实预览表 / 子页预览卡 / 下拉选项，仅追加暂停说明。
        if (state.childMode) {
            renderPreview({ keepDetail: true });
            renderChildPreviewNotice();
            return;
        }
        if (!state.itemSelector) {
            state.preview = { count: 0, records: [], error: '尚未设置列表选择器。', domCount: null, suggest: null };
            state.previewFilters = [];
            renderPreview();
            scheduleRequestPreview();
            return;
        }
        const fields = collectFieldsFromDom();
        state.fields = fields;
        const attr = {};
        fields.forEach((f) => {
            if (!f.name || !f.selector) return;
            attr[f.name] = { selector: f.selector, token: f.token };
        });
        // tags 字段映射也要进预览，否则本地标签过滤拿不到 tags
        if (state.tagField && state.tagField.name && state.tagField.selector) {
            attr[state.tagField.name] = { selector: state.tagField.selector, token: state.tagField.token };
        }
        const filters = allFilterCss();
        const res = await sendToContent({
            command: 'preview',
            itemSelector: state.itemSelector,
            attr: attr,
            filters: filters,
            limit: 5,
        });
        if (!res.ok) {
            state.preview = { count: 0, records: [], error: res.error || '预览失败。', domCount: null, suggest: null };
            state.previewFilters = [];
            renderPreview();
            scheduleRequestPreview();
            return;
        }
        // 旧版 content script 无 domCount/suggest 字段：Number.isFinite 校验后降级 null，提示不显示
        state.preview = {
            count: res.count || 0,
            records: res.records || [],
            error: '',
            domCount: Number.isFinite(res.domCount) ? res.domCount : null,
            suggest: (res.suggest && typeof res.suggest.selector === 'string') ? res.suggest : null,
        };
        // picker preview 响应可带 filters:[{selector,matched,records}]（逐条过滤命中统计）；未返回时为空数组
        state.previewFilters = Array.isArray(res.filters) ? res.filters : [];
        // AI 填充后的一次性自动纠正（见 applyAiSuggestions）：命中不足时自动换成可信建议选择器。
        // 条件全部满足才替换；domCount >= 2 / 无 suggest / domCount 为 null（旧版 content）/ 已纠正过
        // → 只把 pending 置 false 并停止，绝不循环。
        tryAutoFixPreviewSelector();
        renderPreview();
        scheduleRequestPreview();
    }

    // AI 填充 item_selector 后的一次性自动纠正。仅在 applyAiSuggestions 写入成功后（pending）触发，
    // 用户手动输入不设置标记；最多纠正一次，纠正后 pending=false，不会循环。
    function tryAutoFixPreviewSelector() {
        const fix = state.previewAutoFix;
        if (!fix || !fix.pending) return;
        const domCount = state.preview.domCount;
        const sug = state.preview.suggest;
        const canFix = Number.isFinite(domCount) && domCount < 2
            && !!sug && typeof sug.selector === 'string' && sug.selector !== state.itemSelector
            && fix.attempts < 1;
        if (!canFix) {
            fix.pending = false; // 不需要纠正（命中达标 / 无建议 / 旧版 content 无 domCount / 已纠正过）：停止
            return;
        }
        // 沿用 renderSuggestHint 手动按钮的写法：写 els.itemSelector + state.itemSelector，派发 input/change
        els.itemSelector.value = sug.selector;
        state.itemSelector = sug.selector;
        fix.attempts += 1;
        fix.pending = false; // 一次性：纠正后不再触发，防循环
        els.itemSelector.dispatchEvent(new Event('input', { bubbles: true }));
        els.itemSelector.dispatchEvent(new Event('change', { bubbles: true }));
        // 提示挂在标记对象上（而非 state.preview）：派发 input/change 触发的下一次防抖预览会整体
        // 覆盖 state.preview，提示不会因重渲染丢失；下一次 AI 填充会重建标记对象，提示随之更新。
        fix.notified = { selector: sug.selector, count: Number.isFinite(sug.count) ? sug.count : 0 };
        renderPreview(); // 立即用纠正后的选择器重渲染，显示自动纠正提示
        scheduleRequestPreview();
    }

    // 预览区一行提示：AI 填充后已自动改用建议选择器（复用 .nws-sb-preview-suggest 容器）。
    function renderAutoFixNotice(info) {
        if (!els.previewSuggest || !info) return;
        els.previewSuggest.hidden = false;
        els.previewSuggest.textContent = '';
        const text = document.createElement('span');
        text.className = 'nws-sb-suggest-text';
        text.textContent = t('sb_preview_autofix_applied', '已自动改用建议选择器：$1（命中 $2 条）', [info.selector, info.count]);
        els.previewSuggest.appendChild(text);
    }

    // 子页模式预览区提示：保留源页最后一次 preview 记录（表格/子页卡不隐藏、不清空），
    // 仅在计数行追加暂停说明；返回列表页后 runPreview 会重新抓取覆盖。
    function renderChildPreviewNotice() {
        const hasRecords = Array.isArray(state.preview.records) && state.preview.records.length > 0 && !state.preview.error;
        if (hasRecords && els.previewTableWrap && !els.previewTableWrap.hidden) {
            els.previewCount.textContent = t('sb_child_preview_paused', '子页模式，列表预览暂停；返回列表页恢复') + '（保留 ' + state.preview.count + ' 条记录）';
            els.previewError.hidden = true;
            els.previewEmpty.hidden = true;
            return;
        }
        els.previewEmpty.hidden = false;
        els.previewEmpty.textContent = t('sb_child_preview_paused', '子页模式，列表预览暂停；返回列表页恢复');
        els.previewCount.textContent = '';
        els.previewError.hidden = true;
    }

    function recordText(r) {
        if (r == null) return '';
        if (typeof r === 'string') return r;
        return Object.values(r).map((v) => (v == null ? '' : String(v))).join(' ');
    }

    function renderPreview(opts) {
        // 每次列表渲染先清空子页预览：错误/无记录/本地过滤为空时旧子页卡不残留。
        // 子页模式（keepDetail）例外：保留已渲染的子页预览卡缓存展示，不清空。
        const keepDetail = !!(opts && opts.keepDetail);
        if (!keepDetail) clearDetailPreview();
        // 本地标签过滤（仅预览，不随导入提交）
        const includes = state.tagFilters.filter((f) => f.mode === 'include');
        const excludes = state.tagFilters.filter((f) => f.mode === 'exclude');
        let records = state.preview.records;
        if (includes.length || excludes.length) {
            records = records.filter((r) => {
                const text = recordText(r);
                if (includes.length && !includes.some((f) => text.indexOf(f.text) !== -1)) return false;
                if (excludes.some((f) => text.indexOf(f.text) !== -1)) return false;
                return true;
            });
        }

        const domCount = Number.isFinite(state.preview.domCount) ? state.preview.domCount : null;
        const extra = (domCount !== null && domCount !== state.preview.count)
            ? ' · ' + t('sb_preview_dom_count', '页面元素 $1 个', [domCount])
            : '';
        // 「选择器可能过窄」提示：仅当前无错误且有建议时显示（error/空态分支隐藏，旧值不残留）。
        // AI 自动纠正通知（previewAutoFix.notified）优先于普通建议，见 renderSuggestNotice。
        const showSuggest = renderSuggestNotice();
        els.previewCount.textContent = state.preview.error
            ? '' : '命中 ' + state.preview.count + ' 条' + extra + (records.length !== state.preview.count ? '（本地过滤后显示 ' + records.length + ' 条）' : '');
        els.previewError.hidden = !state.preview.error;
        els.previewError.textContent = state.preview.error;

        if (state.preview.error) {
            if (els.previewSuggest) { els.previewSuggest.textContent = ''; els.previewSuggest.hidden = true; }
            els.previewTableWrap.hidden = true;
            els.previewEmpty.hidden = false;
            els.previewEmpty.textContent = state.preview.error;
            clearDetailPreview();
            return;
        }
        if (!records.length) {
            if (els.previewSuggest) { els.previewSuggest.textContent = ''; els.previewSuggest.hidden = true; }
            els.previewTableWrap.hidden = true;
            els.previewEmpty.hidden = false;
            els.previewEmpty.textContent = state.preview.count === 0
                ? '当前选择器在当前页命中 0 条。请重新选择列表或调整字段。'
                : '本地过滤后无剩余记录。';
            clearDetailPreview();
            return;
        }
        els.previewEmpty.hidden = true;
        els.previewTableWrap.hidden = false;

        const names = [];
        records.forEach((r) => {
            if (r && typeof r === 'object') Object.keys(r).forEach((k) => { if (names.indexOf(k) === -1) names.push(k); });
        });
        let html = '<thead><tr>' + names.map((n) => '<th>' + esc(n) + '</th>').join('') + '</tr></thead><tbody>';
        records.forEach((r) => {
            html += '<tr>' + names.map((n) => {
                const raw = r && r[n];
                const text = recordText(raw);
                // link 列（键名 link 或可识别绝对 http(s) URL）渲染为可点选按钮：
                // 事件委托到表格容器（bindEvents），点击调 applySampleHref()。
                if (n === 'link' || /^https?:\/\/\S+$/i.test(text)) {
                    return '<td><button type="button" class="nws-sb-table-link" data-link="' + esc(text) + '">' + esc(text) + '</button></td>';
                }
                return '<td>' + esc(text) + '</td>';
            }).join('') + '</tr>';
        });
        html += '</tbody>';
        els.previewTable.innerHTML = html;

        // 预览拿到记录后补齐空 sampleHref 的链接规则（AI 回填场景）：
        // 统一走 applySampleHref（fillEmpty 只补空），不直接改 state，避免循环。
        const first = state.preview.records && state.preview.records[0];
        if (first && first.link) {
            state.linkRules.forEach((r) => {
                if (r && r.selector && !r.sampleHref) {
                    applySampleHref(first.link, { fillEmpty: true, ruleIndex: state.linkRules.indexOf(r) });
                }
            });
        }

        // 「选择器可能过窄」提示：新一次 preview 成功结果会整体覆盖 state.preview.suggest，
        // 旧提示随之消失（error/空态分支不显示）。
        if (showSuggest) renderSuggestHint();

        // 列表渲染完成后调度子页预览（无有效链接规则/depth=0 时 runDetailPreview 自行清空）
        scheduleDetailPreview();
    }

    // 列表选择器命中过少时（content 返回 suggest），给出可一键替换的建议选择器。
    // 必须用户点击按钮才替换；替换写回 els.itemSelector + state.itemSelector，
    // 并派发 input/change 触发既有防抖预览（与 applyAiSuggestions 写 item_selector 的写法一致）。
    function renderSuggestHint() {
        const sug = state.preview.suggest;
        const show = !!sug && !state.preview.error && !!els.previewSuggest;
        els.previewSuggest.hidden = !show;
        if (!show) {
            els.previewSuggest.textContent = '';
            return;
        }
        els.previewSuggest.textContent = '';
        const text = document.createElement('span');
        text.className = 'nws-sb-suggest-text';
        text.textContent = t('sb_preview_suggest_narrow', '列表选择器可能过窄，建议使用：$1（命中 $2 条）', [sug.selector, sug.count]);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'nws-btn nws-btn-ghost nws-btn-sm';
        btn.textContent = t('sb_preview_suggest_use', '使用建议选择器');
        btn.addEventListener('click', () => {
            if (!els.itemSelector) return;
            els.itemSelector.value = sug.selector;
            state.itemSelector = sug.selector;
            els.itemSelector.dispatchEvent(new Event('input', { bubbles: true }));
            els.itemSelector.dispatchEvent(new Event('change', { bubbles: true }));
        });
        els.previewSuggest.appendChild(text);
        els.previewSuggest.appendChild(btn);
    }

    // 提示渲染优先级：AI 自动纠正通知（fix.notified，一次性标记对象携带）优先于普通「过窄建议」。
    // 通知挂在标记对象而非 state.preview，避免下一次防抖预览覆盖 state.preview 后丢失。
    // 返回是否渲染了普通建议（供 renderPreview 尾部渲染表格后复用）。
    function renderSuggestNotice() {
        const fix = state.previewAutoFix;
        if (fix && fix.notified && els.previewSuggest) {
            renderAutoFixNotice(fix.notified);
            return false;
        }
        const show = !!state.preview.suggest && !state.preview.error && !!els.previewSuggest;
        if (els.previewSuggest) els.previewSuggest.hidden = !show;
        if (show) renderSuggestHint();
        else if (els.previewSuggest) els.previewSuggest.textContent = '';
        return show;
    }

    // ===== 子页预览（第 5 组：testCrawl 前 3 条子页，时间/正文/发布源）=====
    // 不改动 runPreview 列表逻辑；testCrawl 为既有函数声明（提升），复用既有 bridge，
    // 不另发 content 消息。seq 防旧响应覆盖新结果。

    function scheduleDetailPreview() {
        debounce('detailPreview', runDetailPreview, 400);
    }

    async function runDetailPreview() {
        // 受限页不抓；子页模式保留已渲染的子页预览卡（缓存展示，不清空），仅跳过重新抓取
        if (state.restricted) { clearDetailPreview(); return; }
        if (state.childMode) return;
        const links = state.linkRules.filter((r) => r && r.selector && r.childFields && r.childFields.length);
        const depth = Number(els.depth.value) || 0;
        // 无选择器 / 无记录 / depth<=0 / 无有效链接规则 → 清空，不发请求
        if (!state.itemSelector || !state.preview.records.length || depth <= 0 || !links.length) {
            clearDetailPreview();
            return;
        }
        const seq = ++state.detailPreviewSeq;
        state.detailPreview = { records: [], error: '', loading: true };
        renderDetailPreview();
        // 复用面板已渲染的列表记录（深拷贝一层浅结构，避免 content 侧改到面板引用），
        // 保证子页预览与上方真实预览同一数据源、同一口径。
        const res = await testCrawl({
            limit: 3,
            records: ((state.preview && state.preview.records) || []).map((r) => Object.assign({}, r)),
        });
        if (seq !== state.detailPreviewSeq) return; // 旧响应：已被新请求/清空取代
        if (!res || !res.ok) {
            const raw = res && res.error;
            const msg = (raw && (raw.message || raw)) || '子页抓取失败';
            state.detailPreview = { records: [], error: String(msg), loading: false };
            renderDetailPreview();
            return;
        }
        state.detailPreview = { records: (res.data && res.data.records) || [], error: '', loading: false };
        renderDetailPreview();
    }

    function clearDetailPreview() {
        state.detailPreviewSeq += 1;
        state.detailPreview = { records: [], error: '', loading: false };
        if (els.detailPreviewWrap) els.detailPreviewWrap.hidden = true;
        if (els.detailPreviewCount) els.detailPreviewCount.textContent = '';
        if (els.detailPreviewList) els.detailPreviewList.innerHTML = '';
    }

    // 时间清理：含「来源」时截断到「来源」之前并 trim（如「2026-12-02 17:32 来源：新华社」→「2026-12-02 17:32」）
    function detailPublishedAt(text) {
        const s = String(text == null ? '' : text).trim();
        const idx = s.indexOf('来源');
        return idx >= 0 ? s.slice(0, idx).trim() : s;
    }

    // 来源清理：去掉开头「来源：」「来源:」及前导空格（只显示「新华社」）
    function detailSourceText(text) {
        const s = String(text == null ? '' : text).trim();
        return s.replace(/^来源\s*[:：]\s*/, '').trim();
    }

    // 子页预览头部「来源」：当前标签页 URL 的 origin（不显示完整路径）。
    // 解析失败回退原文；无 URL 显示「未知页面」。
    function detailOriginText() {
        const url = (state.tab && state.tab.url) || '';
        if (!url) return t('sb_detail_preview_origin_unknown', '未知页面');
        try {
            return new URL(url).origin || url;
        } catch (error) {
            return url;
        }
    }

    function detailPreviewCard(rec) {
        const r = rec && typeof rec === 'object' ? rec : {};
        const detail = r.detail && typeof r.detail === 'object' ? r.detail : null;
        const list = r.list && typeof r.list === 'object' ? r.list : null;

        const card = document.createElement('div');
        card.className = 'nws-sb-detail-card';

        const title = document.createElement('p');
        title.className = 'nws-sb-detail-card-title';
        let titleText = detail ? String(detail.title == null ? '' : detail.title).trim() : '';
        if (!titleText && list) titleText = String(list.title == null ? '' : list.title).trim();
        title.textContent = titleText || '未识别标题';
        card.appendChild(title);

        if (detail) {
            const metaParts = [];
            const published = detailPublishedAt(detail.published_at);
            if (published) metaParts.push(published);
            const source = detailSourceText(detail.source);
            if (source) metaParts.push(source);
            if (metaParts.length) {
                const meta = document.createElement('p');
                meta.className = 'nws-sb-detail-card-meta';
                meta.textContent = metaParts.join(' · ');
                card.appendChild(meta);
            }
            const content = String(detail.content == null ? '' : detail.content).trim();
            if (content) {
                const body = document.createElement('p');
                body.className = 'nws-sb-detail-card-body';
                body.textContent = content.length > 160 ? content.slice(0, 160) + '…' : content;
                card.appendChild(body);
            }
        }

        if (r.error) {
            const err = document.createElement('p');
            err.className = 'nws-sb-detail-card-error';
            err.textContent = '抓取失败：' + String(r.error);
            card.appendChild(err);
        }
        if (r.link) {
            const link = document.createElement('button');
            link.type = 'button';
            link.className = 'nws-sb-detail-card-link';
            link.dataset.link = String(r.link);
            link.textContent = String(r.link);
            link.addEventListener('click', () => {
                if (!applySampleHref(link.dataset.link)) sampleHrefNoRuleToast();
            });
            card.appendChild(link);
        }
        return card;
    }

    function renderDetailPreview() {
        if (!els.detailPreviewWrap) return;
        const dp = state.detailPreview;

        if (dp.loading) {
            els.detailPreviewWrap.hidden = false;
            els.detailPreviewCount.textContent = '正在抓取子页…';
            els.detailPreviewList.innerHTML = '';
            return;
        }
        if (dp.error) {
            els.detailPreviewWrap.hidden = false;
            els.detailPreviewCount.textContent = '';
            els.detailPreviewList.innerHTML = '';
            const err = document.createElement('p');
            err.className = 'nws-sb-detail-preview-error';
            err.textContent = dp.error;
            els.detailPreviewList.appendChild(err);
            return;
        }
        if (!dp.records.length) { clearDetailPreview(); return; }

        els.detailPreviewWrap.hidden = false;
        // 头部同时显示口径与来源（origin 兜底：URL 解析失败显示原文，无 URL 显示「未知页面」）
        const listCount = (state.preview && state.preview.records && state.preview.records.length) || 0;
        els.detailPreviewCount.textContent = t('sb_detail_preview_count', '子页 $1 条 · 列表 $2 条 · 来源 $3', [
            dp.records.length,
            listCount,
            detailOriginText(),
        ]);
        els.detailPreviewList.innerHTML = '';
        dp.records.forEach((rec) => {
            els.detailPreviewList.appendChild(detailPreviewCard(rec));
        });
    }

    // ===== 校验与 payload =====
    function collectLadder() {
        return Array.from(els.ladderGroup.querySelectorAll('input[data-ladder]'))
            .filter((cb) => cb.checked)
            .map((cb) => cb.dataset.ladder);
    }

    function buildPayload() {
        const fields = collectFieldsFromDom();
        // entry_url 优先用户编辑值；为空时回退源页 URL（子页模式绝不覆盖）
        const entryUrl = els.entryUrl.value.trim() || state.sourceUrl || '';
        const source = {
            name: els.name.value.trim(),
            archetype: els.archetype.value,
            risk_tier: els.riskTier.value,
            entry_url: entryUrl,
            ladder: collectLadder(),
        };
        if (els.kind.value) source.kind = els.kind.value;
        source.enabled = els.enabled.checked;

        const rate = {
            qps: Number(els.qps.value),
            concurrency: Number(els.concurrency.value),
            min_interval_ms: Number(els.interval.value),
            backoff: els.backoff.value.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n)),
        };
        source.rate_limit = rate;
        source.compliance = { robots: els.robots.value, tos: els.tos.value };

        const retention = {};
        if (els.retentionRecords.value.trim() !== '') retention.records_days = Number(els.retentionRecords.value);
        if (els.retentionInternal.value.trim() !== '') retention.captures_internal_days = Number(els.retentionInternal.value);
        if (els.retentionPublished.value.trim() !== '') retention.captures_published_days = Number(els.retentionPublished.value);
        if (Object.keys(retention).length) source.retention = retention;

        if (els.note.value.trim()) source.note = els.note.value.trim();

        // template
        // selector.value 按后端文档要求固定 '@node'（'@text' 会额外写 value 字段且与 attr 冲突）
        const template = { selector: { css: state.itemSelector, value: '@node' } };
        const filters = allFilterCss();
        if (filters.length) template.filters = filters;
        const attr = {};
        fields.forEach((f) => {
            if (!f.name || !f.selector) return;
            attr[f.name] = { css: f.selector, value: f.token };
        });
        if (state.tagField && state.tagField.name && state.tagField.selector) {
            attr[state.tagField.name] = { css: state.tagField.selector, value: state.tagField.token };
        }
        template.attr = attr;

        // 仅提交 selector 非空的有效规则；空规则（用户尚未配置）不进 payload。
        // method 一律经 normalizeLinkMethod 归一（旧值 'browser' → 'playwright'）
        const validRules = validLinkRules();
        if (validRules.length) {
            template.links = validRules.map((rule) => {
                const linkAttr = {};
                (rule.childFields || []).forEach((f) => {
                    // childFields 无效项（缺名称/选择器）忽略
                    if (f.name && f.selector) linkAttr[f.name] = { css: f.selector, value: safeToken(f.token) };
                });
                return {
                    selector: { css: rule.selector.trim(), value: '@href' },
                    method: normalizeLinkMethod(rule.method),
                    filters: (rule.filters || []).slice(),
                    attr: linkAttr,
                };
            });
        }

        const recipe = { template };
        recipe.depth = Number(els.depth.value);
        if (els.trigger.value) recipe.trigger = { triggerName: els.trigger.value };
        const strategy = els.dedupStrategy.value;
        if (strategy === 'fields') {
            recipe.dedup = {
                strategy: 'fields',
                fields: els.dedupFields.value.split(',').map((s) => s.trim()).filter(Boolean),
            };
        } else {
            recipe.dedup = { strategy: strategy };
        }
        if (els.incMode.value !== 'none') {
            const inc = { mode: els.incMode.value };
            // field 仅 list_watermark 模式有效（后端其余 mode 会静默丢弃），非该模式不提交
            if (els.incMode.value === 'list_watermark' && els.incField.value.trim()) inc.field = els.incField.value.trim();
            recipe.incremental = inc;
        }

        return { source: source, recipe: recipe };
    }

    function showFieldError(key, message) {
        const el = document.querySelector('[data-sb-error="' + key + '"]');
        if (el) {
            el.textContent = message;
            el.hidden = false;
        }
    }

    function clearFieldErrors() {
        document.querySelectorAll('[data-sb-error]').forEach((el) => {
            el.textContent = '';
            el.hidden = true;
        });
    }

    function validate() {
        clearFieldErrors();
        const errors = [];
        const mark = (key, message, focusEl) => {
            showFieldError(key, message);
            errors.push(focusEl);
        };

        const name = els.name.value.trim();
        if (!name) mark('name', '名称不能为空。', els.name);
        else if (name.length > 128) mark('name', '名称不能超过 128 字符。', els.name);

        const entry = els.entryUrl.value.trim();
        if (!entry) mark('entry_url', '入口 URL 不能为空。', els.entryUrl);
        else if (entry.length > 768) mark('entry_url', '入口 URL 不能超过 768 字符。', els.entryUrl);
        else if (!/^https?:\/\//i.test(entry)) mark('entry_url', '入口 URL 必须以 http:// 或 https:// 开头。', els.entryUrl);

        if (els.note.value.length > 255) mark('note', '备注不能超过 255 字符。', els.note);

        if (!els.archetype.value) mark('archetype', '请选择原型。', els.archetype);
        if (!els.riskTier.value) mark('risk_tier', '请选择风险等级。', els.riskTier);

        const ladder = collectLadder();
        if (ladder.length < 1) mark('ladder', '至少勾选一级抓取阶梯。', els.ladderGroup.querySelector('input'));

        if (!state.itemSelector) mark('item_selector', '列表选择器不能为空。', els.itemSelector);

        const fields = collectFieldsFromDom();
        if (fields.length < 1) {
            mark('fields', '至少需要 1 个字段映射。', els.btnAddField);
        } else if (fields.some((f) => !f.name || !f.selector)) {
            mark('fields', '每个字段的名称与选择器均需填写。', els.fields.querySelector('.nws-sb-frow'));
        } else {
            // 字段名冲突校验：后端保留键 'link'、重名（attr 同名静默覆盖）、与 tags 字段映射重名
            const seen = Object.create(null);
            let dupName = '';
            let reserved = '';
            fields.forEach((f) => {
                if (f.name === 'link' && !reserved) reserved = f.name;
                if (!seen[f.name]) seen[f.name] = 1;
                else if (!dupName) dupName = f.name;
            });
            const tagName = state.tagField && state.tagField.name ? String(state.tagField.name).trim() : '';
            if (reserved) {
                mark('fields', '字段名「link」为后端保留键，请改用其他名称。', els.fields.querySelector('.nws-sb-frow'));
            } else if (dupName) {
                mark('fields', '字段名「' + dupName + '」重复，同名会互相覆盖，请改名。', els.fields.querySelector('.nws-sb-frow'));
            } else if (tagName && seen[tagName]) {
                mark('fields', 'tags 字段名「' + tagName + '」与字段映射重名，会互相覆盖，请改名。', els.tagFieldName);
            }
        }

        if (state.preview.count <= 0) {
            mark('preview', '真实预览命中 0 条，无法导入。请重新选择列表或调整字段。', els.itemSelector);
        }

        const depth = Number(els.depth.value);
        if (!Number.isInteger(depth) || depth < 0) mark('depth', '子页深度必须是 ≥0 的整数。', els.depth);
        else if (depth === 0 && validLinkRules().length > 0) mark('depth', 'depth=0 且存在链接规则时无法保存（服务端同款 400）。', els.depth);

        if (els.incMode.value === 'list_watermark' && !els.incField.value.trim()) {
            mark('incremental_field', 'list_watermark 模式需填写水位字段。', els.incField);
        }

        if (els.dedupStrategy.value === 'fields') {
            const parts = els.dedupFields.value.split(',').map((s) => s.trim()).filter(Boolean);
            if (!parts.length) mark('dedup_fields', '去重字段不能为空。', els.dedupFields);
        }

        const qps = Number(els.qps.value);
        if (!Number.isFinite(qps) || qps < 0) mark('rate_qps', 'QPS 必须 ≥0。', els.qps);
        const conc = Number(els.concurrency.value);
        if (!Number.isInteger(conc) || conc < 1) mark('rate_concurrency', '并发数必须 ≥1。', els.concurrency);
        const interval = Number(els.interval.value);
        if (!Number.isInteger(interval) || interval < 0) mark('rate_interval', '最小间隔必须 ≥0。', els.interval);

        [['retention_records', els.retentionRecords], ['retention_internal', els.retentionInternal], ['retention_published', els.retentionPublished]].forEach((pair) => {
            const v = pair[1].value.trim();
            if (v === '') return;
            const n = Number(v);
            if (!Number.isInteger(n) || n < 1 || n > 3650) mark(pair[0], pair[1].getAttribute('aria-label') + ' 需在 1–3650 之间。', pair[1]);
        });

        return { ok: errors.length === 0, errors: errors };
    }

    // ===== 导入 =====
    async function ensureHostPermission(origin) {
        const pattern = origin + '/*';
        const has = await new Promise((resolve) => chrome.permissions.contains({ origins: [pattern] }, resolve));
        if (has) return true;
        return new Promise((resolve) => {
            chrome.permissions.request({ origins: [pattern] }, (granted) => resolve(!!granted));
        });
    }

    async function doImport() {
        // 旧草稿/手动输入的 link 字段先迁移为链接规则（后端 attr.link 会被跳过），
        // 避免 validate 保留键校验拦截；迁移无变更时为空操作
        migrateLinkFieldToRule();
        const check = validate();
        if (!check.ok) {
            const first = check.errors.find(Boolean);
            if (first) {
                first.scrollIntoView({ behavior: 'smooth', block: 'center' });
                if (typeof first.focus === 'function') first.focus();
            }
            showToast('存在 ' + check.errors.length + ' 处错误，请检查表单。', 'danger');
            return;
        }

        const payload = buildPayload();
        // 服务地址从 chrome.storage.local 读取（由扩展选项页维护），归一化方式与 background.js 一致
        const stored = await chrome.storage.local.get(['hermesBaseUrl']);
        const baseUrl = String(stored.hermesBaseUrl || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
        let origin;
        try {
            origin = new URL(baseUrl).origin;
        } catch (error) {
            showToast('服务地址无效：' + baseUrl, 'danger');
            return;
        }

        els.btnImport.disabled = true;
        els.btnImport.textContent = '导入中…';

        try {
            const granted = await ensureHostPermission(origin);
            if (!granted) {
                showImportResult({ ok: false, error: '已拒绝访问 ' + origin + ' 的权限请求，无法导入。' });
                return;
            }

            const res = await new Promise((resolve) => {
                chrome.runtime.sendMessage(
                    { action: 'hermesImportSource', payload: payload },
                    (response) => {
                        if (chrome.runtime.lastError) {
                            resolve({ ok: false, error: chrome.runtime.lastError.message });
                            return;
                        }
                        resolve(response || { ok: false, error: '无响应。' });
                    }
                );
            });
            showImportResult(res, payload);
        } finally {
            els.btnImport.disabled = false;
            els.btnImport.textContent = '保存并导入';
        }
    }

    function bodyText(body) {
        if (typeof body === 'string') {
            return body.trim().slice(0, 300);
        }
        if (body && typeof body === 'object') {
            const candidates = [body.error, body.message, body.detail];
            for (let i = 0; i < candidates.length; i += 1) {
                const c = candidates[i];
                if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 300);
            }
            try {
                return JSON.stringify(body).slice(0, 300);
            } catch (error) {
                return '';
            }
        }
        return '';
    }

    function statusHint(status, body) {
        if (status === 400) {
            const fields = body && Array.isArray(body.fields) ? body.fields : [];
            if (fields.length) {
                return '字段校验错误（400）：\n' + fields.map((f) => (f.name || '?') + '：' + (f.message || '')).join('\n');
            }
            const text = bodyText(body);
            if (text) {
                return t('sb_import_400_text', '字段校验错误（400）。服务端返回：$1', [text]);
            }
            return '字段校验错误（400）。';
        }
        if (status === 401) {
            // 服务端对「env 未配置」与「token 不一致」返回完全相同的 401，
            // 两种排查方向都列出来。
            const text = bodyText(body);
            if (text) {
                return t('sb_import_401_text', '未认证（401）。服务端返回：$1。可能是服务端未配置 HERMES_EXTENSION_TOKEN（或未重启使其生效），或与已保存的 Token 不一致。', [text]);
            }
            return '未认证（401）。可能是服务端未配置 HERMES_EXTENSION_TOKEN（或未重启使其生效），或与已保存的 Token 不一致。';
        }
        if (status === 403) return '无权限（403）：需要 admin 角色。';
        if (status === 409) {
            // 409 唯一来源是 sources.name 唯一键冲突，服务端 detail 携带提交的名称；
            // 取值顺序须为 detail > error > message（与 bodyText 相反），避免取到 'conflict'。
            let text = '';
            if (typeof body === 'string') {
                text = body.trim().slice(0, 300);
            } else if (body && typeof body === 'object') {
                const candidates = [body.detail, body.error, body.message];
                for (let i = 0; i < candidates.length; i += 1) {
                    const c = candidates[i];
                    if (typeof c === 'string' && c.trim()) {
                        text = c.trim().slice(0, 300);
                        break;
                    }
                }
            }
            if (text) {
                return t('sb_import_409_text', '名称冲突（409）：$1 —— 同名源已存在，改名后重新导入（同链接不同名可导入）。', [text]);
            }
            return '名称冲突（409）：已存在同名源，请改名或使用更新接口。';
        }
        if (status === 500) return '服务端错误（500）。';
        if (status === 503) return '服务不可用（503）：注册表后端不可达。';
        return '请求失败（' + status + '）。';
    }

    function diagLine(res) {
        const diag = res && res.diag;
        if (!diag || typeof diag !== 'object') return '';
        const url = typeof diag.url === 'string' ? diag.url : '';
        if (diag.hasToken) {
            if (typeof diag.authScheme === 'string' && diag.authScheme) {
                return t('sb_import_diag_auth', '请求地址：$1 · Token 长度：$2 · 认证方式：$3', [url, String(diag.tokenLength), diag.authScheme]);
            }
            return t('sb_import_diag', '请求地址：$1 · Token 长度：$2', [url, String(diag.tokenLength)]);
        }
        return t('sb_import_diag_no_token', '请求地址：$1 · 未携带 Token', [url]);
    }

    function showImportResult(res, sentPayload) {
        els.scroll.hidden = true;
        els.result.hidden = false;
        els.result.scrollTop = 0;

        if (res && res.ok && res.status === 201) {
            const body = res.body || {};
            state.lastResult = body;
            state.lastPayloadJson = JSON.stringify({ source: (sentPayload && sentPayload.source) || {}, recipe: (sentPayload && sentPayload.recipe) || {} }, null, 2);
            els.resultHead.innerHTML =
                '<span class="nws-sb-result-status" data-state="ok">201</span>' +
                '<h2 class="nws-sb-result-title">导入成功</h2>';
            const kv = [
                ['source_id', body.source_id],
                ['recipe_version', body.recipe_version],
                ['job_id', body.job_id],
                ['scheduled', body.scheduled ? '已排期' : '未排期（无调度器实例）'],
            ];
            els.resultBody.innerHTML =
                '<dl class="nws-sb-result-fields">' + kv.map((p) =>
                    '<div class="nws-sb-result-kv"><dt>' + esc(p[0]) + '</dt><dd>' + esc(p[1]) + '</dd></div>'
                ).join('') + '</dl>' +
                '<pre class="nws-sb-json" aria-label="本次提交的请求 JSON">' + esc(state.lastPayloadJson) + '</pre>';
            els.resultContinue.hidden = false;
            els.resultCopy.hidden = false;
            els.resultBack.hidden = false;

            // 仅真实导入成功后写本地记录
            recordLocalImport(body);
        } else {
            const message = res && res.error ? res.error : (res && res.status ? statusHint(res.status, res.body) : '未知错误。');
            state.lastResult = null;
            els.resultHead.innerHTML =
                '<span class="nws-sb-result-status" data-state="err">' + esc(res && res.status ? String(res.status) : 'ERR') + '</span>' +
                '<h2 class="nws-sb-result-title">导入失败</h2>';
            const diagText = diagLine(res);
            els.resultBody.innerHTML =
                '<p class="nws-sb-warn">' + esc(message) + '</p>' +
                (diagText ? '<p class="nws-sb-warn">' + esc(diagText) + '</p>' : '');
            els.resultContinue.hidden = true;
            els.resultCopy.hidden = true;
            els.resultBack.hidden = false;
        }
    }

    function recordLocalImport(body) {
        const entry = {
            name: (body.source && body.source.name) || '',
            source_id: body.source_id != null ? body.source_id : null,
            job_id: body.job_id || '',
            scheduled: !!body.scheduled,
            imported_at: Date.now(),
        };
        chrome.storage.local.get('nws_imported_sources', (result) => {
            const list = Array.isArray(result.nws_imported_sources) ? result.nws_imported_sources : [];
            list.unshift(entry);
            chrome.storage.local.set({ nws_imported_sources: list.slice(0, 20) });
        });
    }

    function renderLocalImports() {
        chrome.storage.local.get('nws_imported_sources', (result) => {
            const list = Array.isArray(result.nws_imported_sources) ? result.nws_imported_sources : [];
            els.localImports.hidden = list.length === 0;
            els.localImportsList.innerHTML = list.map((e) =>
                '<li><span class="nws-sb-li-name">' + esc(e.name) + '</span>' +
                '<span class="nws-sb-li-meta">#' + esc(e.source_id) + ' · ' + esc(e.job_id) + (e.scheduled ? ' · 已排期' : '') + '</span></li>'
            ).join('');
        });
    }

    // ===== 视图切换 =====
    function showView(name) {
        const summary = name === 'summary';
        els.tabSummary.setAttribute('aria-selected', String(summary));
        els.tabBuilder.setAttribute('aria-selected', String(!summary));
        els.viewSummary.hidden = !summary;
        els.viewBuilder.hidden = summary;
        const root = document.querySelector('.nws-panel');
        if (root) root.dataset.nwsView = summary ? 'summary' : 'builder';
        if (summary) {
            // 切回摘要：不改动 footer.hidden，让 control-panel.js 的流状态自然生效。
            // （builder 视图下 CSS display:none 已隐藏页脚，无需修改属性。）
        } else {
            // 进入 builder：CSS [data-nws-view="builder"] #panelFooter 已强制隐藏，
            // 这里只记录进入前的状态供调试，不修改 footer.hidden。
            els.footer.dataset.wasHidden = els.footer.hidden ? '1' : '0';
            bindCurrentTab({ force: true });
        }
    }

    // ===== 事件绑定 =====
    function bindEvents() {
        els.tabSummary.addEventListener('click', () => showView('summary'));
        els.tabBuilder.addEventListener('click', () => showView('builder'));
        [els.tabSummary, els.tabBuilder].forEach((tab) => {
            tab.addEventListener('keydown', (e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                const target = e.key === 'ArrowLeft' ? els.tabSummary : els.tabBuilder;
                target.focus();
                showView(target === els.tabSummary ? 'summary' : 'builder');
            });
        });

        // 页面卡：重新读取。子页模式下只刷新当前子页卡/URL（不覆盖源），否则重新绑定当前页
        els.btnReload.addEventListener('click', () => {
            if (state.childMode) refreshChildCard();
            else bindCurrentTab({ force: true });
        });
        els.btnAnalyze.addEventListener('click', () => analyze(true));

        // 页面切换提示（banner 内容由 renderPageSwitchBanner 重建，事件委托到容器）
        $('sbPageSwitchBanner').addEventListener('click', (e) => {
            const subBtn = e.target.closest('[data-role="sbassub"]');
            const listBtn = e.target.closest('[data-role="sbsourcelist"]');
            const bindBtn = e.target.closest('[data-role="sbbindnew"]');
            if (subBtn) {
                const sw = state.pageSwitch;
                if (sw && sw.tabId) {
                    enterChildMode({ id: sw.tabId, title: sw.title }, sw.url);
                    bindCurrentTab({ force: true });
                }
                return;
            }
            if (listBtn) {
                backToListPage();
                return;
            }
            if (bindBtn) {
                rebindAsNewSource(state.tab);
            }
        });

        // 选择列表
        els.itemSelector.addEventListener('input', () => {
            state.itemSelector = els.itemSelector.value.trim();
            // 手动确认 itemSelector 同样锁定源页（仅首次，避免重复）
            if (state.itemSelector) lockSourcePage();
            schedulePreview();
        });
        els.btnPickList.addEventListener('click', () => {
            if (state.pending && state.pending.kind === 'list') stopPick();
            else startPick('list');
        });
        els.candidatesList.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-role="use"]');
            if (!btn) return;
            const c = (state.analyze && state.analyze.candidates[Number(btn.dataset.idx)]);
            if (!c) return;
            state.itemSelector = c.itemSelector || '';
            state.listSelector = c.listSelector || '';
            els.itemSelector.value = state.itemSelector;
            applyFieldSuggestions(c.fields);
            // 候选「使用此列表」→ 源页锁定
            lockSourcePage();
            schedulePreview();
        });

        // 字段映射
        els.btnAddField.addEventListener('click', () => {
            state.fields.push({ name: '', selector: '', token: '@text' });
            renderFields();
            schedulePreview();
            scheduleRequestPreview();
        });
        els.fields.addEventListener('click', (e) => {
            const del = e.target.closest('[data-role="del"]');
            if (del) {
                const row = del.closest('.nws-sb-frow');
                const name = row && row.dataset.name;
                state.fields = state.fields.filter((f) => f.name !== name);
                renderFields();
                schedulePreview();
                scheduleRequestPreview();
                return;
            }
            const pick = e.target.closest('[data-role="pick"]');
            if (pick) {
                const row = pick.closest('.nws-sb-frow');
                const name = row && row.querySelector('[data-role="name"]').value.trim();
                if (!name) { showToast('请先填写字段名再点选。', 'warn'); return; }
                startPick('field', name);
            }
        });
        els.fields.addEventListener('input', (e) => {
            if (e.target.matches('[data-role="name"]')) {
                // 同步所在行 data-name（删除按钮按 dataset.name 过滤，改名后不同步会删错行）
                const row = e.target.closest('.nws-sb-frow');
                if (row) row.dataset.name = e.target.value.trim();
            }
            if (e.target.matches('[data-role="name"], [data-role="selector"]')) { schedulePreview(); scheduleRequestPreview(); }
        });
        els.fields.addEventListener('change', (e) => {
            if (e.target.matches('[data-role="token"]')) { schedulePreview(); scheduleRequestPreview(); }
        });

        // tags 字段映射
        els.tagFieldName.addEventListener('change', () => {
            const name = els.tagFieldName.value.trim();
            if (!name) { state.tagField = null; return; }
            state.tagField = { name: name, selector: state.tagField ? state.tagField.selector : '', token: '@text' };
            renderTagField();
        });
        els.tagFieldSelector.addEventListener('input', () => {
            if (state.tagField) { state.tagField.selector = els.tagFieldSelector.value.trim(); schedulePreview(); }
        });

        // 过滤规则
        els.commonFilterGroup.addEventListener('change', (e) => {
            const cb = e.target.closest('input[data-filter-key]');
            if (!cb) return;
            state.commonFilters[cb.dataset.filterKey] = cb.checked;
            schedulePreview();
        });
        els.customFilterInput.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const v = els.customFilterInput.value.trim();
            if (!v) return;
            if (state.filters.custom.indexOf(v) === -1) state.filters.custom.push(v);
            els.customFilterInput.value = '';
            renderFilterChips();
            schedulePreview();
            scheduleRequestPreview();
        });
        els.btnPickFilter.addEventListener('click', () => startPick('filter'));

        // 本地标签
        els.btnLocalTagAdd.addEventListener('click', () => {
            addLocalTag(els.localTagInput.value);
            els.localTagInput.value = '';
        });
        els.localTagInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
                e.preventDefault();
                addLocalTag(els.localTagInput.value);
                els.localTagInput.value = '';
            }
        });

        // 链接 / 子页（多条规则；「添加链接规则」始终可用，追加空规则，不弹 toast。
        // 默认 selector 留空：多条规则通常指向不同链接，预填 link 字段会产生重复有效规则；
        // 进入子页模式时自动创建的首条规则才用 link 字段选择器兜底。）
        els.btnAddLink.addEventListener('click', () => {
            state.linkRules.push(makeLinkRule('', ''));
            state.activeLinkIndex = state.linkRules.length - 1;
            renderLinks();
            scheduleRequestPreview();
        });
        els.links.addEventListener('click', (e) => {
            const card = e.target.closest('.nws-sb-lrow');
            if (!card) return;
            const idx = Number(card.dataset.ruleIdx);
            const rule = state.linkRules[idx];
            if (!rule) return;
            if (e.target.closest('[data-role="setactive"]')) {
                state.activeLinkIndex = idx;
                renderLinksActive();
                scheduleRequestPreview();
                return;
            }
            if (e.target.closest('[data-role="picklink"]')) {
                state.activeLinkIndex = idx;
                startPick('link', '', null, idx);
                return;
            }
            if (e.target.closest('[data-role="opensample"]')) {
                // 打开该规则样例子页：新 tab 即子页，active 切到该规则并进入子页模式
                if (!rule.sampleHref) { showToast(t('sb_sample_open_empty', '尚无样例 href，请先点选链接。'), 'warn'); return; }
                state.activeLinkIndex = idx;
                chrome.tabs.create({ url: rule.sampleHref }, (tab) => {
                    state.listTabId = state.tab ? state.tab.id : null;
                    if (tab) {
                        state.childTabId = tab.id;
                        enterChildMode(tab, rule.sampleHref);
                    }
                });
                return;
            }
            if (e.target.closest('[data-role="dellink"]')) {
                state.linkRules.splice(idx, 1);
                // active 回退：删的是 active 之前的规则则前移；active 被删且仍有规则则指向新的同下标或末条
                if (state.activeLinkIndex === idx) {
                    state.activeLinkIndex = state.linkRules.length ? Math.min(idx, state.linkRules.length - 1) : -1;
                } else if (idx < state.activeLinkIndex) {
                    state.activeLinkIndex -= 1;
                }
                renderLinks();
                schedulePreview();
                scheduleRequestPreview();
                return;
            }
            if (e.target.closest('[data-role="pickchild"]')) {
                // 子页字段点选：名称来自该规则卡输入框；点击即把该规则置为 active；必须在子页 tab
                const childwrap = card.querySelector('[data-role="childwrap"]');
                const nameInput = childwrap ? childwrap.querySelector('[data-role="newchildname"]') : null;
                const name = nameInput ? nameInput.value.trim() : '';
                if (!name) { showToast('请先填写子页字段名。', 'warn'); return; }
                if (state.childTabId == null || !state.tab || state.tab.id !== state.childTabId) {
                    showToast('请先切换到样例子页。', 'warn');
                    return;
                }
                state.activeLinkIndex = idx;
                renderLinksActive();
                startPick('childField', name, state.childTabId, idx);
                return;
            }
            if (e.target.closest('[data-role="backlist"]')) {
                // 返回列表页：统一走 backToListPage（激活源 tab + goBack/update 兜底 + 恢复 preview）
                backToListPage();
                return;
            }
            const delchild = e.target.closest('[data-role="delchild"]');
            if (delchild) {
                const frow = delchild.closest('.nws-sb-frow');
                const fi = frow ? Number(frow.dataset.idx) : -1;
                if (fi >= 0 && rule.childFields) {
                    rule.childFields.splice(fi, 1);
                    renderRuleFields(idx);
                    scheduleRequestPreview();
                }
            }
        });
        // 链接规则容器任何编辑（selector/method/子页字段）→ 重调度子页预览（debounce 内自行判空清空）
        els.links.addEventListener('input', scheduleDetailPreview);
        els.links.addEventListener('change', scheduleDetailPreview);

        // 「从已抓取列表选择」下拉：change → applySampleHref（统一写入口）。
        // 该下拉在 els.links 内，上面的通用 change 监听也会触发一次 debounce 的子页预览重抓（期望行为：新 sampleHref 刷新子页预览）。
        els.links.addEventListener('change', (e) => {
            const pick = e.target.closest('[data-role="samplepick"]');
            if (!pick) return;
            const card = pick.closest('.nws-sb-lrow');
            if (!card) return;
            const idx = Number(card.dataset.ruleIdx);
            const ok = applySampleHref(pick.value, { ruleIndex: idx });
            if (!ok) refreshSamplePick(state.linkRules[idx]);
        });

        // 真实预览表：link 单元格按钮事件委托（一次绑定），点击 → applySampleHref
        els.previewTable.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-link]');
            if (!btn) return;
            if (!applySampleHref(btn.dataset.link)) sampleHrefNoRuleToast();
        });

        // 刷新子页预览按钮：立即重发（先清掉待触发的 debounce，避免重复 testCrawl）。
        // ensureOriginsPermission 在此点击手势的最前面（任何 await 之前）发起；
        // 权限结果不阻断刷新，拒绝时由抓取结果回报 need_permission。
        if (els.btnDetailPreview) {
            els.btnDetailPreview.addEventListener('click', async () => {
                await ensureOriginsPermission(pendingChildOrigins());
                clearTimeout(debounceTimers['detailPreview']);
                runDetailPreview();
            });
        }
        // 规则 selector/method 编辑
        els.links.addEventListener('change', (e) => {
            const card = e.target.closest('.nws-sb-lrow');
            if (!card) return;
            const rule = state.linkRules[Number(card.dataset.ruleIdx)];
            if (!rule) return;
            if (e.target.matches('[data-role="selector"]')) rule.selector = e.target.value.trim();
            if (e.target.matches('[data-role="method"]')) rule.method = e.target.value;
            scheduleRequestPreview();
        });
        // 子页字段编辑：定位所属规则卡（data-rule-idx）+ 字段行（data-idx），写回该规则 childFields
        els.links.addEventListener('input', (e) => {
            const frow = e.target.closest('.nws-sb-frow[data-idx]');
            if (!frow || !els.links.contains(frow)) return;
            const card = frow.closest('.nws-sb-lrow');
            const rule = card && state.linkRules[Number(card.dataset.ruleIdx)];
            const fi = Number(frow.dataset.idx);
            if (!rule || !rule.childFields[fi]) return;
            if (e.target.matches('[data-role="cname"]')) rule.childFields[fi].name = e.target.value.trim();
            if (e.target.matches('[data-role="csel"]')) rule.childFields[fi].selector = e.target.value.trim();
            scheduleRequestPreview();
        });
        els.links.addEventListener('change', (e) => {
            const frow = e.target.closest('.nws-sb-frow[data-idx]');
            if (!frow || !els.links.contains(frow)) return;
            const card = frow.closest('.nws-sb-lrow');
            const rule = card && state.linkRules[Number(card.dataset.ruleIdx)];
            const fi = Number(frow.dataset.idx);
            if (!rule || !rule.childFields[fi]) return;
            if (e.target.matches('[data-role="cname"]')) rule.childFields[fi].name = e.target.value.trim();
            if (e.target.matches('[data-role="ctoken"]')) rule.childFields[fi].token = e.target.value;
            if (e.target.matches('[data-role="csel"]')) rule.childFields[fi].selector = e.target.value.trim();
            scheduleRequestPreview();
        });

        // 源设置
        els.name.addEventListener('input', () => { els.name.dataset.touched = '1'; scheduleRequestPreview(); });
        els.note.addEventListener('input', () => {
            els.noteCount.textContent = els.note.value.length + ' / 255';
            scheduleRequestPreview();
        });
        els.dedupStrategy.addEventListener('change', refreshConditional);
        els.incMode.addEventListener('change', refreshConditional);
        els.trigger.addEventListener('change', syncTriggerWarn);
        // 其余源设置/调度/限流/保留控件变化 → 刷新规则表
        [els.entryUrl, els.archetype, els.riskTier, els.kind, els.enabled,
         els.depth, els.qps, els.concurrency, els.interval, els.backoff,
         els.robots, els.tos, els.retentionRecords, els.retentionInternal,
         els.retentionPublished, els.dedupFields, els.incField].forEach((el) => {
            el.addEventListener('input', scheduleRequestPreview);
            el.addEventListener('change', scheduleRequestPreview);
        });
        els.ladderGroup.addEventListener('change', scheduleRequestPreview);
        // 子页深度变化 → 重调度子页预览（depth=0 时 runDetailPreview 自行清空，不发请求）
        els.depth.addEventListener('input', scheduleDetailPreview);
        els.depth.addEventListener('change', scheduleDetailPreview);

        // 规则与请求预览：折叠 + 复制
        els.rpToggle.addEventListener('click', () => setRpOpen(!state.rpOpen));
        els.rpCopy.addEventListener('click', () => {
            const text = els.rpJson.textContent;
            if (!text) return;
            copyText(text);
        });

        els.btnImport.addEventListener('click', doImport);

        // 结果面板
        els.resultContinue.addEventListener('click', () => {
            els.result.hidden = true;
            els.scroll.hidden = false;
            state.preview = { count: 0, records: [], error: '', domCount: null, suggest: null };
            renderPreview();
        });
        els.resultCopy.addEventListener('click', () => {
            if (!state.lastPayloadJson) return;
            copyText(state.lastPayloadJson);
        });
        els.resultBack.addEventListener('click', () => {
            els.result.hidden = true;
            els.scroll.hidden = false;
            els.scroll.scrollTop = 0;
            // 焦点回到「保存并导入」按钮，保留已填表单内容，不重置 state
            if (els.btnImport && typeof els.btnImport.focus === 'function') els.btnImport.focus();
        });

        // 点选结果（content → 侧边栏 runtime 消息）
        chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
            // 热路径：面板已打开时，popup/工具条/background 广播切到「添加源」视图
            if (message && message.type === 'nwsOpenSourceBuilder') {
                showView('builder');
                return;
            }
            if (!message || message.type !== 'nwsSourcePickResult') return;
            handlePickResult(message);
            sendResponse({ received: true });
        });

        // 标签页切换/更新 → 200ms debounce 重新绑定
        chrome.tabs.onActivated.addListener(() => debounce('tab', () => bindCurrentTab({ force: true }), 200));
        chrome.tabs.onUpdated.addListener(() => debounce('tab', () => bindCurrentTab({ force: true }), 200));
    }

    function refreshConditional() {
        els.dedupFieldsWrap.hidden = els.dedupStrategy.value !== 'fields';
        syncIncFieldHint();
        scheduleRequestPreview();
    }

    // 水位字段仅 list_watermark 模式有效（后端其余 mode 静默丢弃 field）：
    // 非该模式时禁用输入并提示，避免用户填写后被丢弃；复用 incremental_field 错误槽展示提示
    function syncIncFieldHint() {
        if (!els.incField) return;
        const allowed = els.incMode && els.incMode.value === 'list_watermark';
        els.incField.disabled = !allowed;
        const errEl = document.querySelector('[data-sb-error="incremental_field"]');
        if (errEl) {
            errEl.textContent = allowed ? '' : '仅「list_watermark」模式使用水位字段；其他模式下该字段不会提交。';
            errEl.hidden = !allowed;
        }
    }

    function syncTriggerWarn() {
        els.triggerWarn.hidden = els.trigger.value !== '';
        scheduleRequestPreview();
    }

    function renderTagField() {
        els.tagFieldWrap.hidden = !els.tagFieldName.value.trim();
        if (state.tagField) els.tagFieldSelector.value = state.tagField.selector;
        scheduleRequestPreview();
    }

    // ===== 初始化 =====
    function cacheElements() {
        els.tabSummary = $('tabViewSummary');
        els.tabBuilder = $('tabViewCrawler');
        els.viewSummary = $('panelViewSummary');
        els.viewBuilder = $('panelViewCrawler');
        els.footer = $('panelFooter');
        els.scroll = $('sbScroll');

        els.pageCard = $('sbPageCard');
        els.pageCardStatus = $('sbPageCardStatus');
        els.pageCardBody = $('sbPageCardBody');
        els.pageCardEmpty = $('sbPageCardEmpty');
        els.pageFavicon = $('sbPageFavicon');
        els.pageTitle = $('sbPageTitle');
        els.pageUrl = $('sbPageUrl');
        els.pagePath = $('sbPagePath');
        els.pageHost = $('sbPageHost');
        els.btnReload = $('sbBtnReload');
        els.btnAnalyze = $('sbBtnAnalyze');
        els.pickHint = $('sbPickHint');

        els.candidates = $('sbCandidates');
        els.candidatesList = $('sbCandidatesList');
        els.candidatesEmpty = $('sbCandidatesEmpty');

        els.itemSelector = $('sbItemSelector');
        els.btnPickList = $('sbBtnPickList');

        els.tagChips = $('sbTagChips');
        els.tagChipsEmpty = $('sbTagChipsEmpty');
        els.tagFieldName = $('sbTagFieldName');
        els.tagFieldSelector = $('sbTagFieldSelector');
        els.tagFieldWrap = $('sbTagFieldWrap');

        els.commonFilterGroup = $('sbCommonFilters');
        els.customFilterInput = $('sbCustomFilter');
        els.filterPick = $('sbFilterPick');
        els.btnPickFilter = $('sbBtnPickFilter');

        els.fields = $('sbFields');
        els.btnAddField = $('sbBtnAddField');

        els.previewCount = $('sbPreviewCount');
        els.previewError = $('sbPreviewError');
        els.previewSuggest = $('sbPreviewSuggest');
        els.previewTableWrap = $('sbPreviewTableWrap');
        els.previewTable = $('sbPreviewTable');
        els.previewEmpty = $('sbPreviewEmpty');

        els.detailPreviewWrap = $('sbDetailPreviewWrap');
        els.detailPreviewCount = $('sbDetailPreviewCount');
        els.detailPreviewList = $('sbDetailPreviewList');
        els.btnDetailPreview = $('sbBtnDetailPreview');

        els.links = $('sbLinks');
        els.btnAddLink = $('sbBtnAddLink');

        els.localTags = $('sbLocalTags');
        els.localTagInput = $('sbLocalTagInput');
        els.btnLocalTagAdd = $('sbBtnLocalTagAdd');

        els.name = $('sbName');
        els.note = $('sbNote');
        els.noteCount = $('sbNoteCount');
        els.archetype = $('sbArchetype');
        els.riskTier = $('sbRiskTier');
        els.kind = $('sbKind');
        els.enabled = $('sbEnabled');
        els.entryUrl = $('sbEntryUrl');
        els.ladderGroup = $('sbLadder');

        els.depth = $('sbDepth');
        els.trigger = $('sbTrigger');
        els.triggerWarn = $('sbTriggerWarn');
        els.qps = $('sbQps');
        els.concurrency = $('sbConcurrency');
        els.interval = $('sbInterval');
        els.backoff = $('sbBackoff');
        els.robots = $('sbRobots');
        els.tos = $('sbTos');
        els.retentionRecords = $('sbRetentionRecords');
        els.retentionInternal = $('sbRetentionInternal');
        els.retentionPublished = $('sbRetentionPublished');
        els.dedupStrategy = $('sbDedupStrategy');
        els.dedupFieldsWrap = $('sbDedupFieldsWrap');
        els.dedupFields = $('sbDedupFields');
        els.incMode = $('sbIncMode');
        els.incField = $('sbIncField');

        els.btnImport = $('sbBtnImport');

        els.result = $('sbResult');
        els.resultHead = $('sbResultHead');
        els.resultBody = $('sbResultBody');
        els.resultContinue = $('sbResultContinue');
        els.resultCopy = $('sbResultCopy');
        els.resultBack = $('sbResultBack');

        els.localImports = $('sbLocalImports');
        els.localImportsList = $('sbLocalImportsList');

        els.rpChecklist = $('sbRpChecklist');
        els.rpJson = $('sbRpJson');
        els.rpBody = $('sbRpBody');
        els.rpToggle = $('sbRpToggle');
        els.rpCopy = $('sbRpCopy');
    }

    function fillTriggerOptions() {
        TRIGGERS.forEach((t) => {
            const opt = document.createElement('option');
            opt.value = t.value;
            opt.textContent = t.label;
            els.trigger.appendChild(opt);
        });
    }

    function fillCommonFilters() {
        COMMON_FILTERS.forEach((f) => {
            const label = document.createElement('label');
            label.className = 'nws-sb-filter-item';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.dataset.filterKey = f.key;
            const span = document.createElement('span');
            span.textContent = f.css;
            label.appendChild(cb);
            label.appendChild(span);
            els.commonFilterGroup.appendChild(label);
        });
    }

    function init() {
        cacheElements();
        if (!els.tabBuilder || !els.viewBuilder) return;
        fillTriggerOptions();
        fillCommonFilters();
        bindEvents();
        refreshConditional();
        syncTriggerWarn();
        renderPreview();
        renderLocalImports();
        renderRequestPreview();
        setRpOpen(state.rpOpen);

        showView('summary');

        // 冷启动路径：popup/工具条通过 pending 标记请求「添加源」视图
        chrome.storage.local.get('nwsPendingPanelView', (result) => {
            if (result && result.nwsPendingPanelView === 'builder') {
                showView('builder');
                chrome.storage.local.remove('nwsPendingPanelView');
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // ===== SourceBuilderBridge =====
    // 供 js/app/panel/source-ai.js 调用的最小表单 API。
    // 只暴露此 window 属性，不新增裸全局；不读取连接信息（服务地址/Token 由扩展选项页维护）。

    // 读取当前表单 DOM 快照（纯对象）。元素缺失时回退空值，不抛错。
    function getDraft() {
        const draft = {
            name: els.name ? els.name.value : '',
            entryUrl: els.entryUrl ? els.entryUrl.value : '',
            itemSelector: els.itemSelector ? els.itemSelector.value : state.itemSelector || '',
            fields: [],
            filters: [],
            depth: els.depth ? (Number(els.depth.value) || 0) : 0,
            trigger: els.trigger ? els.trigger.value : '',
            kind: els.kind ? els.kind.value : '',
            archetype: els.archetype ? els.archetype.value : '',
        };
        if (els.fields) {
            draft.fields = Array.from(els.fields.querySelectorAll('.nws-sb-frow')).map((row) => ({
                key: row.querySelector('[data-role="name"]').value.trim(),
                css: row.querySelector('[data-role="selector"]').value.trim(),
                value: row.querySelector('[data-role="token"]').value,
            }));
        }
        // 过滤规则 = 预置勾选 + 自定义 + 点选（取现有 UI 实际值）
        COMMON_FILTERS.forEach((f) => { if (state.commonFilters[f.key]) draft.filters.push(f.css); });
        state.filters.custom.forEach((c) => { if (c) draft.filters.push(c); });
        state.filters.pick.forEach((p) => { if (p) draft.filters.push(p); });
        // 子页面抓取链接规则（AI 回填/快照恢复用）
        draft.links = state.linkRules.map((r) => ({
            selector: r.selector,
            method: r.method,
            filters: Array.isArray(r.filters) ? r.filters.slice() : [],
            child_fields: (r.childFields || []).reduce((acc, f) => {
                if (f && f.name) acc[f.name] = { css: f.selector || '', value: safeToken(f.token) };
                return acc;
            }, {}),
        }));
        return draft;
    }

    // 在 select 中按 option value 或显示文本匹配，返回 option value；未命中返回 null。
    function matchOptionValue(select, raw) {
        const target = String(raw == null ? '' : raw).trim();
        if (!target) return null;
        const options = Array.from(select.options);
        const byValue = options.find((o) => o.value === target);
        if (byValue) return byValue.value;
        const byText = options.find((o) => o.textContent.trim() === target || o.textContent.trim().indexOf(target) === 0);
        return byText ? byText.value : null;
    }

    // 应用 AI 建议子集。只增不减：不删除用户已有字段/过滤；不触发校验/提交/预览。
    function applyAiSuggestions(s) {
        const applied = [];
        const skipped = [];
        const skip = (key, reason) => skipped.push({ key: key, reason: reason });
        const src = (s && typeof s === 'object') ? s : {};

        // item_selector：写 sbItemSelector，dispatch input + change
        if (src.item_selector != null) {
            const v = String(src.item_selector);
            if (els.itemSelector && v) {
                els.itemSelector.value = v;
                els.itemSelector.dispatchEvent(new Event('input', { bubbles: true }));
                els.itemSelector.dispatchEvent(new Event('change', { bubbles: true }));
                // AI 填充 item_selector 后启用一次性自动纠正：runPreview 成功分支若发现真实命中
                // 不足（domCount < 2）且 content 给出可信建议，自动替换为建议选择器，无需用户点按钮。
                // 只在真正写入时设置；用户手动输入不会设置该标记，标记最多纠正一次（attempts < 1）。
                state.previewAutoFix = { pending: true, attempts: 0 };
                applied.push('item_selector');
            } else {
                skip('item_selector', 'empty value');
            }
        }

        // fields：按 key 合并；同名行更新 css/value，不存在则新增；不删除已有字段。
        // 注意：字段行名可能被用户直接改过而未同步 state.fields（DOM 为准），先 collectFieldsFromDom 同步再合并，避免 renderFields 丢用户编辑或产生重复行。
        if (src.fields && typeof src.fields === 'object') {
            state.fields = collectFieldsFromDom();
            Object.keys(src.fields).forEach((key) => {
                const spec = src.fields[key] || {};
                const css = String(spec.css == null ? '' : spec.css).trim();
                // token 经 JSON_TOKENS 校验（AI 侧已校验，此处兜底；非法值回退 '@text'）
                const token = safeToken(spec.value);
                const existing = state.fields.find((f) => f.name === key);
                if (existing) {
                    existing.selector = css;
                    existing.token = token;
                } else {
                    state.fields.push({ name: key, selector: css, token: token });
                }
                applied.push('fields.' + key);
            });
            renderFields(); // 复用现有行创建函数（fieldRowHtml）重建，不派发 input 事件（避免触发试抽预览）
        }

        // name：仅当当前 sbName 为空时写入
        if (src.name != null && els.name) {
            const v = String(src.name).slice(0, 128);
            if (!els.name.value.trim() && v) {
                els.name.value = v;
                applied.push('name');
            } else if (v) {
                skip('name', 'name already set');
            }
        }

        // kind / archetype / trigger：目标值须命中 option value 或显示文本。
        // 直接写 value 并调用既有处理器同步关联 UI（syncTriggerWarn），不派发会触发试抽的事件。
        [['kind', els.kind], ['archetype', els.archetype], ['trigger', els.trigger]].forEach((pair) => {
            const key = pair[0];
            const select = pair[1];
            if (src[key] == null) return;
            if (!select) { skip(key, 'select missing'); return; }
            const value = matchOptionValue(select, src[key]);
            if (value == null) { skip(key, 'no matching option'); return; }
            select.value = value;
            applied.push(key);
        });
        syncTriggerWarn();

        // depth：整数，clamp 0-2
        if (src.depth != null) {
            if (!els.depth) { skip('depth', 'depth input missing'); }
            else {
                let n = Number(src.depth);
                if (!Number.isFinite(n)) { skip('depth', 'not a number'); }
                else {
                    n = Math.max(0, Math.min(2, Math.round(n)));
                    els.depth.value = String(n);
                    applied.push('depth');
                }
            }
        }

        // links（子页面抓取链接规则）：仅追加，不删用户已有规则；按 selector 去重。
        // 只刷新 UI（renderLinks + 请求预览），不提交、不发试抽请求。
        if (Array.isArray(src.links)) {
            let added = false;
            src.links.forEach((raw) => {
                const spec = (raw && typeof raw === 'object') ? raw : {};
                const selector = String(spec.selector == null ? '' : spec.selector).trim();
                if (!selector) { skip('links', 'empty selector'); return; }
                if (state.linkRules.some((r) => r && r.selector && r.selector.trim() === selector)) {
                    skip('links.' + selector, 'selector already exists');
                    return;
                }
                const method = normalizeLinkMethod(spec.method);
                const rule = makeLinkRule(selector, aiSampleHref());
                rule.method = method;
                // child_fields：{name:{css,value}} → childFields[{name,selector,token,sample}]；空 css 过滤，token 经 JSON_TOKENS 校验回退
                if (spec.child_fields && typeof spec.child_fields === 'object') {
                    Object.keys(spec.child_fields).forEach((name) => {
                        const cf = spec.child_fields[name] || {};
                        const css = String(cf.css == null ? '' : cf.css).trim();
                        if (!name || !css) return;
                        rule.childFields.push({ name: String(name), selector: css, token: safeToken(cf.value), sample: '' });
                    });
                }
                // filters：字符串数组，去重
                if (Array.isArray(spec.filters)) {
                    spec.filters.forEach((f) => {
                        const css = String(f == null ? '' : f).trim();
                        if (css && rule.filters.indexOf(css) === -1) rule.filters.push(css);
                    });
                }
                state.linkRules.push(rule);
                added = true;
                applied.push('links.' + selector);
            });
            if (added) {
                // depth=0 与链接规则冲突（validate 会拦）：自动抬到 1
                if (els.depth && (Number(els.depth.value) || 0) < 1) {
                    els.depth.value = '1';
                    applied.push('depth');
                }
            }
            if (added) {
                renderLinks();
                scheduleRequestPreview();
            }
        }

        // link 字段迁移：AI 若仍把链接放进 fields.link（后端保留键 attr.link 会被跳过），
        // 转为 template.links 的链接规则条目（与上方 links 按 selector 去重，不重复添加）
        migrateLinkFieldToRule();

        // filters：复用现有过滤规则 UI（预置 checkbox + 自定义）；只增不减。
        // 直接写 state.commonFilters / state.filters.custom 并勾选 checkbox，不派发 change（避免触发试抽预览）。
        if (Array.isArray(src.filters)) {
            src.filters.forEach((raw) => {
                const css = String(raw == null ? '' : raw).trim();
                if (!css) { skip('filters', 'empty filter'); return; }
                // 匹配预置：checkbox key 或对应 css
                const preset = COMMON_FILTERS.find((f) => f.key === css || f.css === css);
                if (preset) {
                    if (!state.commonFilters[preset.key]) {
                        state.commonFilters[preset.key] = true;
                        const cb = els.commonFilterGroup && els.commonFilterGroup.querySelector('input[data-filter-key="' + preset.key + '"]');
                        if (cb) cb.checked = true;
                    }
                    applied.push('filters.' + css);
                    return;
                }
                // 自定义：去重后追加（只增不减）
                if (state.filters.custom.indexOf(css) === -1) state.filters.custom.push(css);
                applied.push('filters.' + css);
            });
            renderFilterChips();
        }

        return { applied: applied, skipped: skipped };
    }

    // AI 回填链接规则的样例 href：优先预览第一条记录 link，其次字段 link 样例（rpSampleFor），没有就空串。
    function aiSampleHref() {
        const rec = state.preview && state.preview.records && state.preview.records[0];
        if (rec && rec.link) return String(rec.link);
        return rpSampleFor('link') || '';
    }

    // 快照：getDraft() 的深拷贝
    function snapshot() {
        return JSON.parse(JSON.stringify(getDraft()));
    }

    // 用快照恢复表单。清空并重建动态字段行；filters 已有预置项 setChecked，自定义项写回。
    // 不提交、不校验。
    function restore(snap) {
        if (!snap || typeof snap !== 'object') return;
        const d = snap;

        if (els.name) els.name.value = d.name != null ? String(d.name) : '';
        if (els.entryUrl) els.entryUrl.value = d.entryUrl != null ? String(d.entryUrl) : '';
        if (els.itemSelector) {
            els.itemSelector.value = d.itemSelector != null ? String(d.itemSelector) : '';
            state.itemSelector = els.itemSelector.value.trim();
        }

        // 动态字段行：清空重建（用现有行创建函数 fieldRowHtml + renderFields）；token 经 JSON_TOKENS 校验回退
        state.fields = Array.isArray(d.fields)
            ? d.fields.map((f) => ({
                name: String((f && f.key) || ''),
                selector: String((f && f.css) || ''),
                token: safeToken(f && f.value),
            }))
            : [];
        renderFields();

        // filters：先清空，再按快照恢复。
        // 直接写 state + setChecked，不派发 change（避免触发试抽预览）。
        state.commonFilters = {};
        state.filters.custom = [];
        state.filters.pick = [];
        if (Array.isArray(d.filters)) {
            d.filters.forEach((raw) => {
                const css = String(raw == null ? '' : raw).trim();
                if (!css) return;
                const preset = COMMON_FILTERS.find((f) => f.key === css || f.css === css);
                if (preset) {
                    state.commonFilters[preset.key] = true;
                } else if (state.filters.custom.indexOf(css) === -1) {
                    state.filters.custom.push(css);
                }
            });
        }
        if (els.commonFilterGroup) {
            els.commonFilterGroup.querySelectorAll('input[data-filter-key]').forEach((cb) => {
                cb.checked = !!state.commonFilters[cb.dataset.filterKey];
            });
        }
        renderFilterChips();

        // 链接规则：清空重建（makeLinkRule + method/filters/childFields），快照缺失时置空数组。
        // 只渲染 UI，不提交、不发试抽请求（末尾 scheduleRequestPreview 仅刷新请求预览区）。
        state.linkRules = Array.isArray(d.links)
            ? d.links.map((raw) => {
                const spec = (raw && typeof raw === 'object') ? raw : {};
                const rule = makeLinkRule(String(spec.selector == null ? '' : spec.selector), '');
                // 旧快照 method 'browser' 归一为 'requests'；token 经 JSON_TOKENS 校验回退
                rule.method = normalizeLinkMethod(spec.method);
                if (Array.isArray(spec.filters)) {
                    spec.filters.forEach((f) => {
                        const css = String(f == null ? '' : f).trim();
                        if (css && rule.filters.indexOf(css) === -1) rule.filters.push(css);
                    });
                }
                if (spec.child_fields && typeof spec.child_fields === 'object') {
                    Object.keys(spec.child_fields).forEach((name) => {
                        const cf = spec.child_fields[name] || {};
                        const css = String(cf.css == null ? '' : cf.css);
                        rule.childFields.push({ name: String(name), selector: css, token: safeToken(cf.value), sample: '' });
                    });
                }
                return rule;
            })
            : [];
        state.activeLinkIndex = state.linkRules.length ? 0 : -1;
        renderLinks();

        // depth / trigger / kind / archetype
        if (els.depth) els.depth.value = d.depth != null ? String(d.depth) : '1';
        // 总是设置 select.value：空串（含快照缺失）回到未选择，不保留旧值。
        [['trigger', els.trigger, d.trigger], ['kind', els.kind, d.kind], ['archetype', els.archetype, d.archetype]].forEach((pair) => {
            const select = pair[1];
            const val = pair[2];
            if (!select) return;
            const value = matchOptionValue(select, val);
            select.value = value != null ? value : '';
        });
        syncTriggerWarn();

        // 旧快照可能含 link 字段行：恢复后同步迁移为链接规则（无 link 行时为空操作）
        migrateLinkFieldToRule();

        // 通知规则/请求预览刷新（只刷新本地预览区，不发试抽请求；不校验、不提交）
        scheduleRequestPreview();
    }

    // 收集 AI 上下文：复用 sendToContent（chrome.tabs.sendMessage + 当前绑定 tabId）。
    function collectAiContext(opts) {
        return sendToContent({
            command: 'aiContext',
            opts: {
                sendSamples: !!(opts && opts.sendSamples),
                maxCandidates: (opts && opts.maxCandidates) || 5,
                currentItemSelector: (state.itemSelector || '').trim(),
            },
        }).then((res) => {
            if (res && res.ok) return { ok: true, data: res.data };
            return { ok: false, error: (res && res.error) || 'collectAiContext failed' };
        }).catch((error) => ({
            ok: false,
            error: { code: 'E_CONTEXT', message: String((error && error.message) || error) },
        }));
    }

    // 抓取测试：用当前表单配置向 content script 发 testCrawl 命令（只读，不提交）。
    // attr 形状与 runPreview 一致（{selector, token}）；links 取 getDraft().links（selector 非空）。
    function testCrawl(opts) {
        const draft = getDraft();
        const links = (draft.links || []).filter((r) => r && r.selector);
        const attr = {};
        draft.fields.forEach((f) => {
            if (!f.key || !f.css) return;
            attr[f.key] = { selector: f.css, token: f.value };
        });
        return sendToContent({
            command: 'testCrawl',
            itemSelector: draft.itemSelector,
            attr: attr,
            filters: draft.filters,
            links: links,
            depth: draft.depth,
            limit: (opts && opts.limit) || 3,
            // 可选：调用方已渲染的列表记录（深拷贝后下发）。非空时 content 侧
            // 直接用它做子页抓取源，不再重抓列表（runDetailPreview 单一数据源）；
            // 缺省时 content 侧保持内部 runPreview 重抓（source-ai.js 测试抓取路径）。
            records: Array.isArray(opts && opts.records) ? opts.records.map((r) => Object.assign({}, r)) : [],
        }).then((res) => {
            if (res && res.ok) return { ok: true, data: res.data };
            return { ok: false, error: (res && res.error) || 'testCrawl failed' };
        }).catch((error) => ({
            ok: false,
            error: { code: 'E_TEST', message: String((error && error.message) || error) },
        }));
    }

    // ===== Agent 工具接入（source-agent-core 编排；source-ai.js 调用） =====

    // 通用 agent 命令：走 sendToContent 发 {command, opts}（消息形状 {type:'nwsSourcePicker',command,opts}）。
    // tabId 可选：缺省用当前绑定 tab（state.tab.id）。
    function agentTool(command, opts, tabId) {
        return sendToContent({ command: command, opts: opts || {} }, tabId);
    }

    function sleepMs(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // URL 匹配：优先 SourceAgentCore.urlsMatch；缺失时用本地实现
    //（忽略 http/https 协议、末尾斜杠、hash、host 大小写）。
    function urlsMatchLocal(a, b) {
        const na = normUrl(a);
        const nb = normUrl(b);
        if (!na || !nb) return false;
        const strip = (u) => u.replace(/^https?:\/\//i, '').toLowerCase();
        return strip(na) === strip(nb);
    }

    function urlsMatchAny(a, b) {
        const core = window.SourceAgentCore;
        if (core && typeof core.urlsMatch === 'function') {
            return core.urlsMatch(a, b) === true;
        }
        return urlsMatchLocal(a, b);
    }

    // 确保存在一个可承载 agent 命令的标签页。
    // entryUrl 为空：用当前激活 tab（state.tab 或 queryActiveTab）。
    // entryUrl 非空：与当前激活 tab URL 匹配则复用；否则后台新建 tab，
    // 轮询等待加载完成并 agentPing 成功（每 300ms，总超时 15s）。
    // 失败/超时：关闭新建的 tab。
    // 返回 Promise<{ok, tabId, url, temp, error?}>。
    async function ensureSourceTab(entryUrl) {
        const entry = String(entryUrl == null ? '' : entryUrl).trim();
        const active = state.tab ? state.tab : await queryActiveTab();

        if (!entry) {
            if (!active || typeof active.id !== 'number') {
                return { ok: false, error: { code: 'E_NO_TAB' } };
            }
            return { ok: true, tabId: active.id, url: active.url || '', temp: false };
        }

        if (active && typeof active.id === 'number' && active.url && urlsMatchAny(entry, active.url)) {
            return { ok: true, tabId: active.id, url: active.url, temp: false };
        }

        let newTab = null;
        try {
            newTab = await new Promise((resolve) => {
                chrome.tabs.create({ url: entry, active: false }, (tab) => {
                    if (chrome.runtime.lastError) {
                        resolve(null);
                        return;
                    }
                    resolve(tab || null);
                });
            });
        } catch (error) {
            newTab = null;
        }
        if (!newTab || typeof newTab.id !== 'number') {
            return { ok: false, error: { code: 'E_TAB_CREATE_FAILED' } };
        }

        const tabId = newTab.id;
        const deadline = Date.now() + 15000;
        for (;;) {
            if (Date.now() > deadline) {
                closeTab(tabId);
                return { ok: false, error: { code: 'E_TAB_TIMEOUT' } };
            }
            await sleepMs(300);
            // 标签页可能已被用户关闭
            let tab = null;
            try {
                tab = await new Promise((resolve) => {
                    chrome.tabs.get(tabId, (t) => {
                        if (chrome.runtime.lastError) {
                            resolve(null);
                            return;
                        }
                        resolve(t || null);
                    });
                });
            } catch (error) {
                tab = null;
            }
            if (!tab) {
                closeTab(tabId);
                return { ok: false, error: { code: 'E_TAB_TIMEOUT' } };
            }
            if (tab.status !== 'complete') continue;
            const ping = await agentTool('agentPing', {}, tabId);
            if (ping && ping.ok === true) {
                return { ok: true, tabId: tabId, url: ping.url || tab.url || entry, temp: true };
            }
        }
    }

    // 把已加载完成的标签页（如 ensureSourceTab 开的后台临时 tab）采纳为面板当前
    // 标签页：更新 state.tab 并刷新页面卡。不激活 tab、不强制 analyze，只同步 UI
    // 上下文，使后续预览/试爬（sendToContent 默认用 state.tab.id）作用于正确页面。
    function adoptSourceTab(tabId, url) {
        if (typeof tabId !== 'number') return false;
        state.tab = { id: tabId, url: String(url || '') || (state.tab && state.tab.url) || '', title: (state.tab && state.tab.title) || '' };
        if (els.pageCard && !state.restricted) renderPageCard();
        return true;
    }

    // 关闭标签页（容错：tab 可能已关闭；吞掉 lastError）
    function closeTab(tabId) {
        if (typeof tabId !== 'number') return;
        try {
            chrome.tabs.remove(tabId, () => {
                // 吞掉 lastError（tab 可能已关闭）
                void (chrome.runtime.lastError && chrome.runtime.lastError.message);
            });
        } catch (error) {
            // chrome.tabs.remove 不可用时静默
        }
    }

    window.SourceBuilderBridge = {
        getDraft: getDraft,
        applyAiSuggestions: applyAiSuggestions,
        snapshot: snapshot,
        restore: restore,
        collectAiContext: collectAiContext,
        testCrawl: testCrawl,
        // 跨源子页代理抓取的权限前置：必须在调用方点击手势的最前面调用
        // （source-ai.js 测试抓取按钮）。拒绝时不阻断，由抓取结果回报 need_permission。
        ensureOriginsPermission: ensureOriginsPermission,
        pendingChildOrigins: pendingChildOrigins,
        // Agent 编排接入（source-agent-core deps 映射用）
        agentTool: agentTool,
        ensureSourceTab: ensureSourceTab,
        adoptSourceTab: adoptSourceTab,
        closeTab: closeTab,
    };
})();