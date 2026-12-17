/**
 * source-agent-tools.js - 抓取源自动分析工具（纯函数，无 DOM 全局依赖）
 *
 * 供侧边栏"添加抓取源"流程调用：列表页候选发现（discover）、列表计划校验
 * （validateList）、详情页字段推断（inferDetailFields）、详情页字段校验
 * （validateDetails）与单字段抽值（extractFieldValue）。
 *
 * 所有函数以传入的 doc 为唯一文档来源（不引用全局 document/location），
 * 因此可在 content script、扩展页与 Node 测试（jsdom）中复用。
 *
 * 导出：浏览器挂 window.NWSSourceAgentTools；CommonJS module.exports。
 */
(function () {
    'use strict';

    // ===== 常量 =====
    const MAX_STRING = 500;
    const MAX_SAMPLES_PER_CANDIDATE = 3;
    const MAX_CANDIDATES = 5;
    const MAX_LINK_PATTERNS = 10;
    const MAX_VALIDATE_SAMPLES = 5;
    const MAX_LIST_ITEMS = 500;

    // 列表页语境排除：导航/页脚/分页/版权/友链等（class 词边界匹配）
    const EXCLUDED_CLASS_PATTERN = /(^|[-_ ])(nav|navbar|menu|breadcrumb|crumb|pagination|pager|footer|newfooter|copyright|friendlink|sidebar|side-bar|advert|banner|toolbar|topbar|masthead|loginlist|btnlist)([-_ ]|$)/i;
    const EXCLUDED_ANCESTOR_SELECTOR = 'nav, header, footer, aside';

    // 子链过滤：频道页/版权/联系/分页等（validateList 用）
    const FILTERED_URL_PATTERN = /\/GB\/\d+\/index\.html|contact|copyright|关于我们|联系我们|page=|\/about/i;

    // detail 页字段候选选择器（顺序即优先级；content 中 #rm_txt_zw 必须先于泛化容器）
    const DETAIL_TITLE_SELECTORS = ['h1', 'article h1', '.title', 'h2'];
    const DETAIL_CONTENT_SELECTORS = [
        '#rm_txt_zw',
        '.article-content',
        'div.main',
        '.article',
        'article',
        '.content',
        '#content',
        '.post-content'
    ];
    const DETAIL_PUBLISHED_SELECTORS = [
        '#newstime',
        '.date',
        'time',
        '[datetime]',
        '.publish-date',
        '.pubtime',
        '.time'
    ];
    const DETAIL_SOURCE_SELECTORS = ['.info', '.source', '.author', '.pubinfo'];

    // ===== 基础工具 =====
    function truncate(value, max) {
        const s = typeof value === 'string' ? value : String(value == null ? '' : value);
        const limit = typeof max === 'number' && max > 0 ? max : MAX_STRING;
        return s.length <= limit ? s : s.slice(0, limit);
    }

    function normalizeWhitespace(value) {
        return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    }

    function docBase(doc) {
        if (!doc) return '';
        if (typeof doc.URL === 'string' && doc.URL) return doc.URL;
        if (typeof doc.baseURI === 'string' && doc.baseURI) return doc.baseURI;
        if (doc.location && typeof doc.location.href === 'string') return doc.location.href;
        return '';
    }

    function toAbsoluteUrl(href, base) {
        const raw = String(href == null ? '' : href).trim();
        if (!raw) return '';
        try {
            return new URL(raw, base || undefined).href;
        } catch (error) {
            return raw;
        }
    }

    function originOf(url) {
        try {
            return new URL(url).origin;
        } catch (error) {
            return null;
        }
    }

    /**
     * URL 形态模式：origin + pathname/search 中数字串归一为 N。
     * 例：/n1/2026/1216/c1004-40560101.html → /n1/N/NNNN/cN-N.html
     */
    function patternOf(url) {
        try {
            const u = new URL(url);
            const path = u.pathname.replace(/\d+/g, 'N');
            const search = u.search ? u.search.replace(/\d+/g, 'N') : '';
            return (path + search).toLowerCase();
        } catch (error) {
            return String(url || '').toLowerCase();
        }
    }

    /** 组内代表性原始路径（保留 /n1/ /n2/ 等字面段，供 linkPatterns 输出） */
    function representativePath(url) {
        try {
            const u = new URL(url);
            return (u.pathname + (u.search || '')).toLowerCase();
        } catch (error) {
            return String(url || '').toLowerCase();
        }
    }

    function safeQueryAll(context, selector) {
        try {
            return Array.from(context.querySelectorAll(selector));
        } catch (error) {
            return [];
        }
    }

    function stableClassesOf(el) {
        const raw = typeof el.className === 'string' ? el.className : '';
        return raw.split(/\s+/).filter((cls) => cls && /^[a-zA-Z][\w-]*$/.test(cls));
    }

    function escapeCssIdentifier(value) {
        if (typeof window !== 'undefined' && window.CSS && typeof window.CSS.escape === 'function') {
            return window.CSS.escape(value);
        }
        return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\' + ch);
    }

    function isBadHref(href) {
        const raw = String(href || '').trim();
        if (!raw) return true;
        if (raw === '#' || raw.startsWith('#')) return true;
        if (/^javascript:/i.test(raw)) return true;
        if (/^mailto:/i.test(raw) || /^tel:/i.test(raw)) return true;
        return false;
    }

    /** 排除语境：nav/header/footer/aside 祖先，或自身/祖先 class 命中排除模式（向上 4 层） */
    function isExcluded(el, doc) {
        if (!el || !doc) return true;
        try {
            if (el.closest && el.closest(EXCLUDED_ANCESTOR_SELECTOR)) return true;
        } catch (error) {
            // jsdom 支持 closest；异常时不做此层过滤
        }
        // id 语境（如 top_nav）与 class 语境同样排除；向上 4 层
        let node = el;
        for (let depth = 0; node && depth <= 4; depth += 1) {
            const id = node.id ? String(node.id).toLowerCase() : '';
            if (id && /(nav|footer|copyright|pagination|pager|sidebar|friendlink|banner|toolbar|topbar)/.test(id)) return true;
            const cls = typeof node.className === 'string' ? node.className : '';
            if (cls && EXCLUDED_CLASS_PATTERN.test(cls)) return true;
            node = node.parentElement;
        }
        return false;
    }

    /**
     * 收集页面锚点：排除语境与坏链（javascript:/#/空/mailto/tel），
     * 绝对化后仅保留 http/https。
     */
    function collectAnchors(doc) {
        const base = docBase(doc);
        const out = [];
        if (!doc || !doc.querySelectorAll) return out;
        const anchors = safeQueryAll(doc, 'a[href]');
        for (const a of anchors) {
            if (isExcluded(a, doc)) continue;
            const href = (a.getAttribute('href') || '').trim();
            if (isBadHref(href)) continue;
            const abs = toAbsoluteUrl(href, base);
            if (!/^https?:\/\//i.test(abs)) continue;
            out.push({ el: a, href: href, absUrl: abs, pattern: patternOf(abs) });
        }
        return out;
    }

    /**
     * 从锚点向上找"列表项"元素：第一个在同父内有 >=2 个同名兄弟的祖先；
     * 找不到则退回锚点父元素。
     */
    function itemForAnchor(anchorEl) {
        let node = anchorEl.parentElement;
        while (node && node.parentElement) {
            const tag = node.tagName;
            const siblings = Array.from(node.parentElement.children).filter((s) => s.tagName === tag);
            if (siblings.length >= 2) return node;
            node = node.parentElement;
        }
        return anchorEl.parentElement;
    }

    /**
     * 为同一模式组的 item 集合构造全局选择器。
     * 依次尝试：最近 id 祖先 descendant、最近 class 祖先 descendant、
     * 父标签 > 标签、裸标签；要求全局命中 >=2 且包含组内全部 item。
     */
    function buildItemSelector(items, doc) {
        if (!items || items.length === 0) return '';
        const first = items[0];
        const tag = first.tagName.toLowerCase();
        const itemSet = new Set(items);

        const check = (selector) => {
            if (!selector) return false;
            let hits;
            try {
                hits = Array.from(doc.querySelectorAll(selector));
            } catch (error) {
                return false;
            }
            if (hits.length < 2 || hits.length > MAX_LIST_ITEMS * 5) return false;
            for (const item of itemSet) {
                if (!hits.includes(item)) return false;
            }
            return true;
        };

        // 1) 最近 id 祖先（descendant 组合）
        let ancestor = first.parentElement;
        while (ancestor && ancestor !== doc) {
            if (ancestor.id) {
                const sel = '#' + escapeCssIdentifier(ancestor.id) + ' ' + tag;
                if (check(sel)) return sel;
                break;
            }
            ancestor = ancestor.parentElement;
        }

        // 2) 最近稳定 class 祖先（descendant 组合）
        ancestor = first.parentElement;
        while (ancestor && ancestor !== doc) {
            const stable = stableClassesOf(ancestor);
            if (stable.length > 0) {
                const sel = '.' + stable.map(escapeCssIdentifier).join('.') + ' ' + tag;
                if (check(sel)) return sel;
            }
            ancestor = ancestor.parentElement;
        }

        // 3) 父标签 > 标签
        const parent = first.parentElement;
        if (parent && parent.tagName) {
            const sel = parent.tagName.toLowerCase() + ' > ' + tag;
            if (check(sel)) return sel;
        }

        // 4) 裸标签兜底
        if (check(tag)) return tag;
        return '';
    }

    /** item 内抽取标题锚点：优先匹配指定模式的锚点（双锚点项取文章而非频道页） */
    function pickItemAnchor(itemEl, pattern, base) {
        const anchors = safeQueryAll(itemEl, 'a[href]');
        const valid = anchors.filter((a) => {
            const href = (a.getAttribute('href') || '').trim();
            return !isBadHref(href);
        });
        if (pattern) {
            const matched = valid.find((a) => patternOf(toAbsoluteUrl(a.getAttribute('href'), base)) === pattern);
            if (matched) return matched;
        }
        return valid[0] || null;
    }

    /** 列表项文本（空白归一） */
    function itemText(el) {
        return normalizeWhitespace(el.textContent);
    }

    // ===== discover =====

    /**
     * 列表页候选发现：收集全部有效锚点 → 按 URL 模式聚类 → 每个模式组
     * 推导列表项选择器（命中 >=2 且含文章链接）→ 评分排序 → top N。
     *
     * @param {Document} doc 列表页文档
     * @param {Object} [opts] { currentItemSelector, maxCandidates }
     * @returns {{ok:boolean,page:{url:string},candidates:Array,linkPatterns:Array,errors:Array}}
     */
    function discover(doc, opts) {
        const options = opts && typeof opts === 'object' ? opts : {};
        const maxCandidates = Number.isFinite(options.maxCandidates) && options.maxCandidates > 0
            ? Math.min(Math.floor(options.maxCandidates), MAX_CANDIDATES * 4)
            : MAX_CANDIDATES;
        const base = docBase(doc);
        const errors = [];

        if (!doc || !doc.querySelectorAll) {
            errors.push('invalid_doc');
            return {
                ok: false,
                page: { url: base },
                error: { code: 'E_DISCOVER_FAILED', message: 'invalid doc' },
                candidates: [],
                linkPatterns: [],
                errors
            };
        }

        const anchors = collectAnchors(doc);
        const linkPatterns = [];
        const patternMap = new Map();
        const patternSample = new Map();
        for (const anchor of anchors) {
            if (!patternMap.has(anchor.pattern)) {
                patternMap.set(anchor.pattern, []);
                patternSample.set(anchor.pattern, representativePath(anchor.absUrl));
                linkPatterns.push({ pattern: representativePath(anchor.absUrl), count: 0, origins: [] });
            }
            patternMap.get(anchor.pattern).push(anchor);
            const entry = linkPatterns.find((p) => p.pattern === patternSample.get(anchor.pattern));
            if (entry) {
                entry.count += 1;
                const origin = originOf(anchor.absUrl);
                if (origin && !entry.origins.includes(origin)) entry.origins.push(origin);
            }
        }
        linkPatterns.sort((a, b) => b.count - a.count);
        linkPatterns.splice(MAX_LINK_PATTERNS);

        const candidates = [];
        for (const [pattern, patternAnchors] of patternMap) {
            const itemMap = new Map();
            for (const anchor of patternAnchors) {
                const itemEl = itemForAnchor(anchor.el);
                if (!itemEl) continue;
                if (isExcluded(itemEl, doc)) continue;
                const text = itemText(itemEl);
                if (!text || text.length < 4) continue;
                if (!itemMap.has(itemEl)) itemMap.set(itemEl, []);
                itemMap.get(itemEl).push(anchor);
            }
            const items = Array.from(itemMap.keys());
            if (items.length < 2) continue;

            // 模式组内可能混合不同标签/容器的 item（如 table tr 与 ul li），
            // 按 item 标签 + 父标签子分组，各自构造选择器。
            const subGroups = new Map();
            for (const item of items) {
                const parentTag = item.parentElement ? item.parentElement.tagName.toLowerCase() : '';
                const key = item.tagName.toLowerCase() + '|' + parentTag;
                if (!subGroups.has(key)) subGroups.set(key, []);
                subGroups.get(key).push(item);
            }

            for (const subItems of subGroups.values()) {
                if (subItems.length < 2) continue;
                const selector = buildItemSelector(subItems, doc);
                if (!selector) continue;

                // fields 契约：title 用 @text、link 用 @href，css 相对 item
                const fields = {
                    title: { css: 'a', value: '@text' },
                    link: { css: 'a', value: '@href' }
                };

                // sample 最多 3 条 {title,url}：双锚点项取文章锚点
                const sample = [];
                for (const item of subItems.slice(0, MAX_SAMPLES_PER_CANDIDATE)) {
                    const anchor = pickItemAnchor(item, pattern, base);
                    if (!anchor) continue;
                    sample.push({
                        title: truncate(itemText(anchor)),
                        url: truncate(toAbsoluteUrl(anchor.getAttribute('href'), base))
                    });
                }
                if (sample.length === 0) continue;

                const score = scoreGroup(subItems);
                candidates.push({
                    selector,
                    count: subItems.length,
                    score,
                    fields,
                    sample,
                    pattern
                });
            }
        }

        candidates.sort((a, b) => b.score - a.score || b.count - a.count);
        const capped = candidates.slice(0, maxCandidates);

        // currentItemSelector 命中 >=2 时构造候选并置首
        if (typeof options.currentItemSelector === 'string' && options.currentItemSelector.trim()) {
            const sel = options.currentItemSelector.trim();
            const hits = safeQueryAll(doc, sel);
            if (hits.length >= 2) {
                const fields = {
                    title: { css: 'a', value: '@text' },
                    link: { css: 'a', value: '@href' }
                };
                const sample = [];
                for (const item of hits.slice(0, MAX_SAMPLES_PER_CANDIDATE)) {
                    const a = safeQueryAll(item, 'a[href]').find((x) => !isBadHref(x.getAttribute('href')));
                    if (!a) continue;
                    sample.push({
                        title: truncate(itemText(a)),
                        url: truncate(toAbsoluteUrl(a.getAttribute('href'), base))
                    });
                }
                const existingIndex = capped.findIndex((c) => c.selector === sel);
                const entry = {
                    selector: sel,
                    count: hits.length,
                    score: scoreGroup(hits),
                    fields,
                    sample,
                    pattern: ''
                };
                if (existingIndex >= 0) capped.splice(existingIndex, 1);
                capped.unshift(entry);
                capped.splice(maxCandidates);
            }
        }

        // 对外输出不携带内部 items 引用
        const output = capped.map((candidate) => ({
            selector: candidate.selector,
            count: candidate.count,
            score: candidate.score,
            fields: candidate.fields,
            sample: candidate.sample,
            pattern: candidate.pattern
        }));

        // 无候选：返回结构化错误（source-picker 透传 error.code，core 据此映射错误码）
        if (output.length === 0) {
            return {
                ok: false,
                page: { url: base },
                error: { code: 'E_NO_CANDIDATES', message: 'no candidates' },
                candidates: [],
                linkPatterns,
                errors
            };
        }

        return {
            ok: output.length > 0,
            page: { url: base },
            candidates: output,
            linkPatterns,
            errors
        };
    }

    /** 组评分：数量 + 平均文本长度 + 链接占比 + 日期线索 */
    function scoreGroup(items) {
        let score = 0;
        if (items.length >= 3 && items.length <= 50) score += Math.min(items.length, 30);
        else if (items.length > 50) score += 20;
        else score += items.length * 2;

        const lengths = items.map((item) => itemText(item).length);
        const avg = lengths.reduce((sum, n) => sum + n, 0) / Math.max(lengths.length, 1);
        if (avg >= 80 && avg <= 400) score += 25;
        else if (avg >= 30 && avg < 80) score += 12;
        else if (avg > 400 && avg <= 1200) score += 8;

        const withLinks = items.filter((item) => safeQueryAll(item, 'a[href]').length > 0).length;
        const linkRatio = withLinks / Math.max(items.length, 1);
        if (linkRatio >= 0.6) score += 20 * linkRatio;
        else if (linkRatio >= 0.3) score += 8;

        const DATE_RE = /\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}|\d{1,2}\s*(分钟|小时|天|周|月|年)前/;
        const hasDate = items.some((item) => DATE_RE.test(itemText(item).slice(0, 300)));
        if (hasDate) score += 10;
        return score;
    }

    // ===== validateList =====

    /**
     * 校验列表计划：item_selector、fields.title.css、links[0].selector 必须命中，
     * 统计 count/titleCoverage/linkCoverage/uniqueLinks，抽取去重过滤后的 childUrls。
     *
     * @param {Document} doc 列表页文档
     * @param {Object} plan { item_selector, fields: { title, link }, links: [{ selector }] }
     */
    function validateList(doc, plan) {
        const errors = [];
        const result = {
            ok: false,
            metrics: {
                count: 0,
                titleCoverage: 0,
                linkCoverage: 0,
                uniqueLinks: 0
            },
            samples: [],
            childUrls: [],
            origins: [],
            errors
        };

        if (!doc || !doc.querySelectorAll) {
            errors.push('invalid_doc');
            return result;
        }
        if (!plan || typeof plan !== 'object') {
            errors.push('invalid_plan');
            return result;
        }
        const base = docBase(doc);
        const itemSelector = typeof plan.item_selector === 'string' ? plan.item_selector.trim() : '';
        const titleSpec = plan.fields && plan.fields.title ? plan.fields.title : null;
        const linkSelector = Array.isArray(plan.links) && plan.links[0] && typeof plan.links[0].selector === 'string'
            ? plan.links[0].selector.trim()
            : '';

        if (!itemSelector) {
            errors.push('missing_item_selector');
            return result;
        }
        let items;
        try {
            items = Array.from(doc.querySelectorAll(itemSelector));
        } catch (error) {
            errors.push('invalid_item_selector');
            return result;
        }
        // 严格按传入 CSS 执行：命中不足即失败，不放宽 child combinator
        // （"> " → " " 重试曾导致校验与真实抓取选择器不一致）。
        if (items.length < 2) {
            errors.push('item_selector_hits_lt_2');
            return result;
        }
        if (items.length > MAX_LIST_ITEMS) {
            errors.push('item_selector_too_broad');
            return result;
        }

        // title.css 必须能命中
        if (!titleSpec || typeof titleSpec.css !== 'string' || !titleSpec.css.trim()) {
            errors.push('missing_title_css');
        } else {
            try {
                doc.querySelector(titleSpec.css);
            } catch (error) {
                errors.push('invalid_title_css');
            }
        }
        // links[0].selector 必须能命中
        if (!linkSelector) {
            errors.push('missing_link_selector');
        } else {
            try {
                doc.querySelector(linkSelector);
            } catch (error) {
                errors.push('invalid_link_selector');
            }
        }

        // 统计覆盖
        let titleHits = 0;
        let linkHits = 0;
        const childUrls = [];
        const seen = new Set();

        for (const item of items) {
            if (titleSpec && typeof titleSpec.css === 'string' && titleSpec.css.trim()) {
                const t = safeQueryAll(item, titleSpec.css)
                    .map((el) => itemText(el))
                    .find((text) => text.length > 0);
                if (t) titleHits += 1;
            }
            // 链接抽取：取 item 内第一个"非频道页/非过滤"的有效锚点；
            // 双锚点项（如 时政频道 + 文章）应取文章链接而非频道页。
            const candidates = safeQueryAll(item, linkSelector || 'a[href]').filter((a) => {
                const href = (a.getAttribute('href') || '').trim();
                return !isBadHref(href);
            });
            let anchor = candidates.find((a) => {
                const abs = toAbsoluteUrl(a.getAttribute('href'), base);
                return /^https?:\/\//i.test(abs) && !FILTERED_URL_PATTERN.test(abs);
            });
            if (!anchor) anchor = candidates[0];
            if (!anchor) continue;
            linkHits += 1;
            const abs = toAbsoluteUrl(anchor.getAttribute('href'), base);
            if (!/^https?:\/\//i.test(abs)) continue;
            if (FILTERED_URL_PATTERN.test(abs)) continue;
            if (seen.has(abs)) continue;
            seen.add(abs);
            childUrls.push(abs);
        }

        const count = items.length;
        result.metrics = {
            count,
            titleCoverage: titleHits / Math.max(count, 1),
            linkCoverage: linkHits / Math.max(count, 1),
            uniqueLinks: childUrls.length
        };

        for (const url of childUrls.slice(0, MAX_VALIDATE_SAMPLES)) {
            const item = items.find((el) => safeQueryAll(el, 'a[href]').some((a) => toAbsoluteUrl(a.getAttribute('href'), base) === url));
            result.samples.push({
                title: item ? truncate(itemText(item)) : '',
                url: truncate(url)
            });
        }
        result.childUrls = childUrls.slice(0, 500);
        const origins = new Set();
        for (const url of childUrls) {
            const origin = originOf(url);
            if (origin) origins.add(origin);
        }
        result.origins = Array.from(origins);

        // 阈值判定
        if (result.metrics.count < 2) errors.push('count_lt_2');
        if (result.metrics.titleCoverage < 0.6) errors.push('title_coverage_lt_0.6');
        if (result.metrics.linkCoverage < 0.6) errors.push('link_coverage_lt_0.6');
        if (result.metrics.uniqueLinks < 2) errors.push('unique_links_lt_2');
        if (count > MAX_LIST_ITEMS) errors.push('item_selector_too_broad');

        result.ok = errors.length === 0;
        return result;
    }

    // ===== extractFieldValue =====

    /**
     * 按 token 从元素抽值：@text 空白归一文本、@html innerHTML、@href 绝对化链接、
     * @datetime datetime 属性或文本、@x getAttribute('x')；未知 token 回退 @text。
     * 元素缺失返回 null。
     */
    function extractFieldValue(doc, field) {
        if (!doc || !field || typeof field !== 'object') return null;
        const css = typeof field.css === 'string' ? field.css.trim() : '';
        if (!css) return null;
        let el;
        try {
            el = doc.querySelector(css);
        } catch (error) {
            el = null;
        }
        // 严格按传入 CSS 执行：不放宽 child combinator（与 validateList 一致）。
        if (!el) return null;
        const token = String(field.value || '@text').toLowerCase();
        const base = docBase(doc);

        if (token === '@html') return truncate(el.innerHTML);
        if (token === '@node') return truncate(el.outerHTML);
        if (token === '@href') {
            const anchor = el.tagName === 'A' ? el : el.querySelector('a[href]');
            if (!anchor) return null;
            const href = (anchor.getAttribute('href') || '').trim();
            if (isBadHref(href)) return null;
            return truncate(toAbsoluteUrl(href, base));
        }
        if (token === '@datetime') {
            const value = el.getAttribute('datetime') || normalizeWhitespace(el.textContent);
            return value ? truncate(value) : null;
        }
        if (token.startsWith('@')) {
            const attr = token.slice(1);
            if (attr) {
                const value = el.getAttribute(attr);
                if (value != null) return truncate(value);
            }
        }
        const text = normalizeWhitespace(el.textContent);
        return text ? truncate(text) : null;
    }

    // ===== inferDetailFields =====

    /** 候选构造：必须实际命中且文本非空 */
    function buildCandidates(doc, selectors) {
        const out = [];
        const seen = new Set();
        for (const selector of selectors) {
            if (seen.has(selector)) continue;
            seen.add(selector);
            let el;
            try {
                el = doc.querySelector(selector);
            } catch (error) {
                el = null;
            }
            if (!el) continue;
            const text = normalizeWhitespace(el.textContent);
            if (!text) continue;
            out.push({
                id: 'cand_' + selector.replace(/[^a-zA-Z0-9_-]/g, '_'),
                selector,
                sample: truncate(text, 200),
                length: text.length,
                coverage: 1
            });
        }
        return out;
    }

    /**
     * 详情页字段推断：返回 { url, title, field_candidates: {title,content,published_at,source} }。
     * 只纳入该 doc 上实际命中且文本非空的候选；content 候选保持选择器表顺序
     * （#rm_txt_zw 先于 div.main 等泛化容器）。
     */
    function inferDetailFields(doc, url) {
        const base = docBase(doc);
        const pageTitle = doc && doc.title ? normalizeWhitespace(doc.title) : '';
        let titleText = '';
        const titleCandidates = [];
        for (const selector of DETAIL_TITLE_SELECTORS) {
            let el;
            try {
                el = doc.querySelector(selector);
            } catch (error) {
                el = null;
            }
            if (!el) continue;
            const text = normalizeWhitespace(el.textContent);
            if (!text) continue;
            if (!titleText) titleText = text;
            titleCandidates.push({
                id: 'cand_' + selector.replace(/[^a-zA-Z0-9_-]/g, '_'),
                selector,
                sample: truncate(text, 200),
                length: text.length,
                coverage: 1
            });
        }
        if (!titleText) titleText = pageTitle;

        return {
            url: typeof url === 'string' && url ? url : base,
            title: truncate(titleText),
            field_candidates: {
                title: titleCandidates,
                content: buildCandidates(doc, DETAIL_CONTENT_SELECTORS),
                published_at: buildCandidates(doc, DETAIL_PUBLISHED_SELECTORS),
                source: buildCandidates(doc, DETAIL_SOURCE_SELECTORS)
            }
        };
    }

    // ===== validateDetails =====

    /**
     * 校验详情页字段：对每字段逐页 extractFieldValue。
     * metrics 每字段 { coverage, avgLength, nonEmpty }；
     * title/content 覆盖率 >=0.6 且 content 平均文本长度 >=50；
     * published_at 给出时覆盖率 >=0.5；非法/未命中选择器记入 errors。
     *
     * @param {Array<{url:string,doc:Document}>} pages
     * @param {Object} childFields { key: { css, value } }
     */
    function validateDetails(pages, childFields) {
        const errors = [];
        const result = {
            ok: false,
            metrics: {},
            samples: [],
            errors
        };
        if (!Array.isArray(pages) || pages.length === 0) {
            errors.push('no_pages');
            return result;
        }
        if (!childFields || typeof childFields !== 'object') {
            errors.push('no_fields');
            return result;
        }

        const keys = Object.keys(childFields).filter((key) => childFields[key] && typeof childFields[key] === 'object');
        for (const key of keys) {
            const spec = childFields[key];
            const css = typeof spec.css === 'string' ? spec.css.trim() : '';
            if (!css) {
                errors.push(key + ':missing_css');
                result.metrics[key] = { coverage: 0, avgLength: 0, nonEmpty: 0 };
                continue;
            }

            let nonEmpty = 0;
            let lengthsSum = 0;
            let selectorInvalid = false;
            for (const page of pages) {
                if (!page || !page.doc) continue;
                let value = null;
                try {
                    value = extractFieldValue(page.doc, { css: css, value: spec.value });
                } catch (error) {
                    selectorInvalid = true;
                    break;
                }
                if (typeof value === 'string' && value.trim().length > 0) {
                    nonEmpty += 1;
                    lengthsSum += value.trim().length;
                    if (result.samples.length < MAX_VALIDATE_SAMPLES * keys.length) {
                        result.samples.push({ field: key, url: truncate(page.url || ''), value: truncate(value, 200) });
                    }
                }
            }
            if (selectorInvalid) {
                errors.push(key + ':invalid_selector');
                result.metrics[key] = { coverage: 0, avgLength: 0, nonEmpty: 0 };
                continue;
            }

            const coverage = nonEmpty / pages.length;
            const avgLength = nonEmpty > 0 ? lengthsSum / nonEmpty : 0;
            result.metrics[key] = { coverage, avgLength, nonEmpty };

            if (nonEmpty === 0) {
                errors.push(key + ':no_hits');
            }
            if ((key === 'title' || key === 'content') && coverage < 0.6) {
                errors.push(key + ':coverage_lt_0.6');
            }
            if (key === 'content' && avgLength < 50) {
                errors.push('content:avg_length_lt_50');
            }
            if (key === 'published_at' && coverage < 0.5) {
                errors.push('published_at:coverage_lt_0.5');
            }
        }

        result.ok = errors.length === 0;
        return result;
    }

    // ===== 导出 =====
    const api = {
        discover,
        validateList,
        inferDetailFields,
        validateDetails,
        extractFieldValue
    };

    if (typeof module !== 'undefined' && module && typeof module.exports === 'object') {
        module.exports = api;
    }
    if (typeof window !== 'undefined') {
        window.NWSSourceAgentTools = api;
    }
}());