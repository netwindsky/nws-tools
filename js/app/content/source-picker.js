/**
 * source-picker.js - 当前页分析 + 页面内点选 + 真实试抽预览
 *
 * 供侧边栏"添加抓取源"使用：分析当前页面结构给出候选列表与字段建议，
 * 提供页面内点选 overlay 让用户拾取列表/字段/链接/标签/过滤项，
 * 并支持按规则对当前页做一次性真实试抽预览（不修改原页面）。
 *
 * 消息契约（chrome.tabs.sendMessage）：
 *   { type: 'nwsSourcePicker', command, ... }
 *     command: 'analyze' | 'start' | 'stop' | 'preview' | 'getPage' | 'aiContext' | 'testCrawl'
 *              | 'agentPing' | 'agentDiscover' | 'agentValidateList' | 'agentFetchDetails'
 *              | 'agentValidateDetails' | 'agentDispose'
 *   点选结果回传：
 *     chrome.runtime.sendMessage({ type: 'nwsSourcePickResult', mode, fieldKey, pageUrl, payload })
 *
 * 由 toolsbar.js 的单一 runtime 入口转发（本文件不注册 runtime listener）。
 */

(function () {
    'use strict';

    // ===== 常量 =====
    const MAX_SCAN_ELEMENTS = 3000;
    const MIN_GROUP_SIZE = 3;
    const MAX_CANDIDATES = 5;
    const MAX_STRING = 500;
    const MAX_TAGS = 20;
    const MAX_TAG_VALUE = 50;
    const MAX_SAMPLES = 5;
    const MAX_PREVIEW_RECORDS = 5;
    const MAX_SELECTOR_LENGTH = 800;
    const FOOTER_CLASS_PATTERN = /(footer|newfooter|btnlist|loginlist|friendlink|copyright)/i;

    const SKIP_TAGS = new Set([
        'SCRIPT', 'STYLE', 'SVG', 'NAV', 'HEADER', 'FOOTER', 'ASIDE',
        'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'LINK', 'META'
    ]);

    const DATE_PATTERN = /\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}|\d{1,2}[-/.月]\d{1,2}[-/.年]|\d{1,2}\s*(分钟|小时|天|周|月|年)前/;

    // ===== 工具函数 =====
    function escapeCssIdentifier(value) {
        if (typeof window.CSS !== 'undefined' && typeof window.CSS.escape === 'function') {
            return window.CSS.escape(value);
        }
        return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
    }

    function truncate(value, max = MAX_STRING) {
        if (typeof value !== 'string') return '';
        if (value.length <= max) return value;
        return value.slice(0, max);
    }

    function normalizeWhitespace(value) {
        return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    }

    function toAbsoluteUrl(href, base) {
        try {
            return new URL(href, base || location.href).href;
        } catch (error) {
            return String(href || '');
        }
    }

    // ===== 子页抓取工具（同源快路径 + 跨源走 background 代理）=====
    // 代理契约：{ action: 'fetchPageHtml', payload: { url, timeoutMs } }
    //   成功 { ok: true, status, finalUrl, html }；
    //   失败 { ok: false, error: { code: E_CONFIG|E_PERMISSION|E_TIMEOUT|E_NETWORK|E_HTTP|E_EMPTY, message } }。
    // finalUrl 为重定向后的最终 URL，必须作为相对链接绝对化的 base。
    // content script 无 chrome.permissions，权限由扩展页（panel）在用户手势内申请。
    function fetchHtmlViaProxy(url) {
        return new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage(
                    { action: 'fetchPageHtml', payload: { url: url, timeoutMs: 8000 } },
                    (response) => {
                        if (chrome.runtime.lastError) {
                            resolve({ ok: false, error: { code: 'E_NETWORK', message: chrome.runtime.lastError.message } });
                            return;
                        }
                        if (!response || typeof response !== 'object') {
                            resolve({ ok: false, error: { code: 'E_NETWORK', message: '代理无响应' } });
                            return;
                        }
                        resolve(response);
                    }
                );
            } catch (error) {
                resolve({ ok: false, error: { code: 'E_NETWORK', message: String((error && error.message) || error) } });
            }
        });
    }

    /**
     * 抓取子页 HTML：同源用页面 fetch（credentials same-origin，快路径）；
     * 同源 fetch 抛错（如页面 CSP）或链接跨源时回退 background 代理。
     * @param {string} link 绝对 URL
     * @returns {Promise<{ok:true,html:string,base:string} | {ok:false,error:string}>}
     */
    async function fetchChildHtml(link) {
        let parsed;
        try {
            parsed = new URL(link);
        } catch (error) {
            return { ok: false, error: 'bad_url' };
        }
        if (parsed.origin === location.origin) {
            try {
                const response = await fetch(link, { credentials: 'same-origin', signal: AbortSignal.timeout(8000) });
                if (!response.ok) return { ok: false, error: `http_${response.status}` };
                const html = await response.text();
                return { ok: true, html: html, base: link };
            } catch (error) {
                // 同源也可能被页面 CSP/网络策略拦截：回退代理再试一次
            }
        }
        const res = await fetchHtmlViaProxy(link);
        if (res && res.ok && typeof res.html === 'string') {
            return { ok: true, html: res.html, base: res.finalUrl || link };
        }
        return { ok: false, error: (res && res.error && res.error.code) || 'E_NETWORK' };
    }

    /**
     * 按 child_fields 配置从子页文档抽值。抽出的相对链接以 pageUrl 绝对化。
     * 供 runTestCrawl 的同源路径与代理路径共用，避免两份实现漂移。
     * @param {Document} doc DOMParser 解析出的子页文档
     * @param {Object} childFields { key: { css, value } }
     * @param {string} pageUrl 相对链接绝对化的 base
     */
    function extractChildFields(doc, childFields, pageUrl) {
        const detail = {};
        for (const [key, spec] of Object.entries(childFields || {})) {
            if (!spec || typeof spec !== 'object') continue;
            const { css, value } = spec;
            if (!css || typeof css !== 'string') continue;
            try {
                const el = doc.querySelector(css);
                if (!el) {
                    detail[key] = '';
                    continue;
                }
                if (typeof value === 'string' && value.toLowerCase() === '@href') {
                    detail[key] = truncate(toAbsoluteUrl(el.getAttribute('href') || '', pageUrl));
                } else {
                    detail[key] = extractToken(el, value);
                }
            } catch (error) {
                detail[key] = '';
            }
        }
        return detail;
    }

    function isStableClass(cls) {
        if (!cls) return false;
        // 纯数字/数字主导的类名（如 12、a1b2、col-3）视为不稳定
        const digits = (cls.match(/\d/g) || []).length;
        if (digits === 0) return /^[a-zA-Z][\w-]*$/.test(cls);
        if (digits / cls.length > 0.2) return false;
        // 含数字但非主导：允许 camelCase 稳定 class（如 news-stream-newsStream-news-item-has-image），
        // 排除：数字后紧跟大小写混排随机段（hash/token 风格）、长数字串（≥5）、css 工具前缀
        if (/\d[A-Za-z]/.test(cls) && /[a-z][A-Z]/.test(cls)) return false;
        if (/\d{5,}/.test(cls)) return false;
        if (/^(css|jsx|s?css|styled)[-_.]/i.test(cls)) return false;
        return /^[a-zA-Z][\w-]*$/.test(cls);
    }

    function stableClassesOf(el) {
        const raw = typeof el.className === 'string' ? el.className : '';
        return raw.split(/\s+/).filter((cls) => cls && isStableClass(cls));
    }

    function rawClassTokensOf(el) {
        const raw = typeof el.className === 'string' ? el.className : '';
        return raw.split(/\s+/).filter(Boolean);
    }

    function elementSignature(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return '';
        const tag = el.tagName.toLowerCase();
        const classes = stableClassesOf(el).slice(0, 3);
        return tag + (classes.length ? '.' + classes.join('.') : '');
    }

    function safeQueryAll(selector, context) {
        try {
            return Array.from((context || document).querySelectorAll(selector));
        } catch (error) {
            return [];
        }
    }

    /**
     * 带 try/catch 的命中数实测：非法选择器返回 -1（调用方据此跳过该候选）。
     * 命中结果缓存在 Map，同一选择器只计算一次。
     */
    function countSelector(selector, cache) {
        if (!selector || typeof selector !== 'string') return -1;
        if (cache && cache.has(selector)) return cache.get(selector);
        let count = -1;
        try {
            count = document.querySelectorAll(selector).length;
        } catch (error) {
            count = -1;
        }
        if (cache) cache.set(selector, count);
        return count;
    }

    // ===== 选择器生成 =====

    /**
     * 全局 cssPath：id 优先，其次稳定 class，必要时 nth-of-type；上限截断。
     * 返回的选择器必须能被 document.querySelectorAll 命中。
     */
    function cssPath(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return '';
        const segments = [];
        let current = el;
        let guard = 0;

        while (current && current.nodeType === Node.ELEMENT_NODE && guard < 30) {
            guard += 1;
            if (current.id) {
                segments.unshift('#' + escapeCssIdentifier(current.id));
                break;
            }
            let segment = current.tagName.toLowerCase();
            const stable = stableClassesOf(current);
            if (stable.length > 0) {
                segment += '.' + stable.map(escapeCssIdentifier).join('.');
            }
            const parent = current.parentElement;
            if (parent) {
                const sameTag = Array.from(parent.children).filter((s) => s.tagName === current.tagName);
                if (sameTag.length > 1) {
                    const index = sameTag.indexOf(current) + 1;
                    segment += `:nth-of-type(${index})`;
                }
            }
            segments.unshift(segment);
            if (segments.join(' > ').length > MAX_SELECTOR_LENGTH) break;
            current = parent;
        }

        const selector = segments.join(' > ');
        if (selector.length > MAX_SELECTOR_LENGTH) return selector.slice(0, MAX_SELECTOR_LENGTH);
        // 验证可命中，不命中则返回空串（调用方回退）
        const hit = safeQueryAll(selector, document);
        if (hit.length === 0) return '';
        return selector;
    }

    /**
     * 全局 itemSelector：优先 class 组合，其次 id，最后完整路径。
     * 返回值一律为字符串选择器或空串 ''：步骤 4/5 仅在命中 ≥2 时返回，
     * 命中 <2（含 1）返回 ''（宁可少给候选也不给命中 1 的错候选）。
     * 调用方需要命中数时自行用 countSelector() 计算。
     * @returns {string}
     */
    function buildItemSelector(el) {
        if (!el) return '';

        // 1) 唯一 id 直接可用
        if (el.id && safeQueryAll('#' + escapeCssIdentifier(el.id), document).length === 1) {
            return '#' + escapeCssIdentifier(el.id);
        }

        // 2) 稳定 class 组合（最多 3 个），命中数 ≥3 且全部在 DOM 中使用
        const stable = stableClassesOf(el);
        for (let count = Math.min(stable.length, 3); count >= 1; count -= 1) {
            const selector = el.tagName.toLowerCase() +
                '.' + stable.slice(0, count).map(escapeCssIdentifier).join('.');
            const hits = safeQueryAll(selector, document);
            if (hits.length >= MIN_GROUP_SIZE && hits.every((h) => document.contains(h))) {
                return selector;
            }
        }

        // 3) 父容器限定选择器：父 id / 父稳定 class + tag，命中 ≥3 且全部在 DOM 中
        //    （如 #list-1-ajax-id > li，覆盖同页多个同签名 li 组的场景）
        const parent = el.parentElement;
        const tag = el.tagName.toLowerCase();
        if (parent && parent.id) {
            const selector = '#' + escapeCssIdentifier(parent.id) + ' > ' + tag;
            const hits = safeQueryAll(selector, document);
            if (hits.length >= MIN_GROUP_SIZE && hits.every((h) => document.contains(h))) {
                return selector;
            }
        } else if (parent) {
            const parentStable = stableClassesOf(parent);
            if (parentStable.length > 0) {
                const selector = parent.tagName.toLowerCase() +
                    '.' + parentStable.slice(0, 3).map(escapeCssIdentifier).join('.') + ' > ' + tag;
                const hits = safeQueryAll(selector, document);
                if (hits.length >= MIN_GROUP_SIZE && hits.every((h) => document.contains(h))) {
                    return selector;
                }
            }
        }

        // 4) 完整路径兜底：命中 ≥2 才返回；命中 <2（含 1）返回 ''
        //    （宁可少给候选也不给命中 1 的错候选，调用方不区分原因）
        const path = cssPath(el);
        if (path) {
            const hits = safeQueryAll(path, document);
            if (hits.length >= 2) {
                return path;
            }
        }

        // 5) 最后回退：tag + nth-of-type 相对父级；全局命中 ≥2 才返回，否则 ''
        if (parent) {
            const tag = el.tagName.toLowerCase();
            const sameTag = Array.from(parent.children).filter((s) => s.tagName === tag);
            const index = sameTag.indexOf(el) + 1;
            const selector = tag + `:nth-of-type(${index})`;
            if (safeQueryAll(selector, parent).length > 0) {
                const globalHits = safeQueryAll(selector, document);
                if (globalHits.length >= 2 && globalHits.includes(el)) return selector;
            }
        }
        return '';
    }

    /**
     * 相对 selector：从 el 向上到 root，用 ' > ' 连接，省略 root。
     * 校验 root.querySelector(sel) 命中该元素；失败回退 nth 路径。
     */
    function relativeSelector(el, root) {
        if (!el || !root) return '';
        const segments = [];
        let current = el;

        while (current && current !== root && current.nodeType === Node.ELEMENT_NODE) {
            let segment = current.tagName.toLowerCase();
            const stable = stableClassesOf(current);
            if (stable.length > 0) {
                segment += '.' + stable.map(escapeCssIdentifier).join('.');
            } else {
                const parent = current.parentElement;
                if (parent && parent !== root) {
                    const sameTag = Array.from(parent.children).filter((s) => s.tagName === current.tagName);
                    if (sameTag.length > 1) {
                        segment += `:nth-of-type(${sameTag.indexOf(current) + 1})`;
                    }
                }
            }
            segments.unshift(segment);
            if (segments.join(' > ').length > MAX_SELECTOR_LENGTH) break;
            current = current.parentElement;
        }

        if (segments.length === 0) return '';
        const sel = segments.join(' > ');
        try {
            if (root.querySelector(sel) === el) return sel;
        } catch (error) {
            // 落到 nth 回退
        }

        // 回退：纯 nth-of-type 路径（相对 root 的 children 索引）
        const nthSegments = [];
        let node = el;
        while (node && node !== root && node.parentElement) {
            const parent = node.parentElement;
            const tag = node.tagName.toLowerCase();
            const sameTag = Array.from(parent.children).filter((s) => s.tagName === node.tagName);
            const index = sameTag.indexOf(node) + 1;
            nthSegments.unshift(tag + `:nth-of-type(${index})`);
            if (node.parentElement === root) break;
            node = node.parentElement;
        }
        const nthSel = nthSegments.join(' > ');
        try {
            if (nthSel && root.querySelector(nthSel) === el) return nthSel;
        } catch (error) {
            // 无法构造
        }
        return '';
    }

    // ===== 文本/字段抽取 =====
    function itemTextLength(el) {
        return normalizeWhitespace(el.textContent).length;
    }

    function extractTitle(el) {
        for (const tag of ['H1', 'H2', 'H3', 'H4']) {
            const found = el.querySelector(tag);
            if (found) {
                const text = normalizeWhitespace(found.textContent);
                if (text) return text;
            }
        }
        // 最长直接文本子节点
        let best = '';
        for (const child of el.children) {
            const text = normalizeWhitespace(child.textContent);
            if (text.length > best.length) best = text;
        }
        if (best) return best;
        const firstLink = el.querySelector('a');
        if (firstLink) {
            const text = normalizeWhitespace(firstLink.textContent);
            if (text) return text;
        }
        return truncate(normalizeWhitespace(el.textContent));
    }

    function extractLink(el) {
        const anchor = el.querySelector('a[href]');
        if (!anchor) return '';
        const href = anchor.getAttribute('href');
        if (!href || href.startsWith('javascript:') || href.startsWith('#')) return '';
        return truncate(toAbsoluteUrl(href));
    }

    function extractDate(el) {
        const timeEl = el.querySelector('time, [datetime]');
        if (timeEl) {
            const value = timeEl.getAttribute('datetime') || normalizeWhitespace(timeEl.textContent);
            if (value) return truncate(value);
        }
        const candidates = safeQueryAll('[class*="date" i], [class*="time" i], [class*="publish" i]', el);
        for (const candidate of candidates) {
            const text = normalizeWhitespace(candidate.textContent);
            if (text && DATE_PATTERN.test(text)) return truncate(text);
        }
        // 全文日期正则兜底
        const match = normalizeWhitespace(el.textContent).match(DATE_PATTERN);
        if (match) return truncate(match[0]);
        return '';
    }

    function extractTags(el) {
        const anchors = safeQueryAll('a', el);
        const tags = [];
        const seen = new Set();
        for (const anchor of anchors) {
            const cls = (typeof anchor.className === 'string' ? anchor.className : '').toLowerCase();
            const href = (anchor.getAttribute('href') || '').toLowerCase();
            if (!/(tag|category|label|分类|标签)/.test(cls + ' ' + href)) continue;
            const value = normalizeWhitespace(anchor.textContent);
            if (!value || value.length > MAX_TAG_VALUE) continue;
            if (seen.has(value)) continue;
            seen.add(value);
            tags.push({ value: truncate(value, MAX_TAG_VALUE), selector: '' });
        }
        return tags;
    }

    function extractSummary(el) {
        const direct = safeQueryAll('p, [class*="desc" i], [class*="summary" i], [class*="excerpt" i], [class*="intro" i]', el);
        for (const candidate of direct) {
            // 避免拿到嵌套在其它候选内的重复内容
            const text = normalizeWhitespace(candidate.textContent);
            if (text.length >= 10) return truncate(text);
        }
        return truncate(normalizeWhitespace(el.textContent), 300);
    }

    /**
     * 从 item 元素抽取字段建议（返回 { field: selector }，selector 相对 item）
     */
    function suggestFields(el) {
        const fields = {};
        const titleEl = el.querySelector('h1, h2, h3, h4') ||
            Array.from(el.children).sort((a, b) => normalizeWhitespace(b.textContent).length - normalizeWhitespace(a.textContent).length)[0] ||
            el.querySelector('a');
        // titleEl 内混有非标题元素（如 h4 内同时有标题链接与 span.date）时，
        // 优先取其内部 a[href] 作为标题元素，避免 @text 把日期混进标题
        const titleAnchor = titleEl && titleEl.tagName !== 'A' ? titleEl.querySelector('a[href]') : null;
        const titleTarget = titleAnchor || titleEl;
        if (titleTarget) {
            const sel = relativeSelector(titleTarget, el);
            if (sel) fields.title = sel;
        }
        const linkEl = el.querySelector('a[href]');
        if (linkEl) {
            const sel = relativeSelector(linkEl, el);
            if (sel) fields.link = sel;
        }
        const dateEl = el.querySelector('time, [datetime]') ||
            safeQueryAll('[class*="date" i], [class*="time" i], [class*="publish" i]', el)
                .find((candidate) => DATE_PATTERN.test(normalizeWhitespace(candidate.textContent)));
        if (dateEl) {
            const sel = relativeSelector(dateEl, el);
            if (sel) fields.date = sel;
        }
        const tagEl = safeQueryAll('a', el).find((anchor) => {
            const cls = (typeof anchor.className === 'string' ? anchor.className : '').toLowerCase();
            const href = (anchor.getAttribute('href') || '').toLowerCase();
            return /(tag|category|label)/.test(cls + ' ' + href);
        });
        if (tagEl) {
            const sel = relativeSelector(tagEl, el);
            if (sel) fields.tags = sel;
        }
        const summaryEl = safeQueryAll('p, [class*="desc" i], [class*="summary" i], [class*="excerpt" i]', el)
            .find((candidate) => normalizeWhitespace(candidate.textContent).length >= 10);
        if (summaryEl) {
            const sel = relativeSelector(summaryEl, el);
            if (sel) fields.summary = sel;
        }
        const imageEl = el.querySelector('img[src]');
        if (imageEl) {
            const sel = relativeSelector(imageEl, el);
            if (sel) fields.image = sel;
        }
        return fields;
    }

    /**
     * 构造单条 sample（title/link/date/tags/summary）
     */
    function buildSample(el) {
        return {
            title: truncate(extractTitle(el)),
            link: truncate(extractLink(el)),
            date: truncate(extractDate(el)),
            tags: extractTags(el).map((tag) => tag.value),
            summary: truncate(extractSummary(el), 200)
        };
    }

    // ===== 候选分析与评分 =====
    function shouldSkip(el) {
        if (SKIP_TAGS.has(el.tagName)) return true;
        if (el.closest('.nws-sp-root')) return true;
        const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
        // 保守方案：只加 toolbar/topbar/masthead（header_toolbar 等组合经
        // 词边界自然命中 toolbar），不单独加 header，避免误杀 article-header 等正文语境
        if (/(^|[-_ ])(nav|navbar|menu|breadcrumb|crumb|pagination|pager|footer|sidebar|side-bar|advert|ad-|banner|toolbar|topbar|masthead)([-_ ]|$)/.test(cls)) {
            return true;
        }
        return false;
    }

    /**
     * 候选评分：数量、平均文本长度、链接比例、是否有标题/时间；
     * 惩罚导航/菜单/面包屑/分页/侧栏/页脚、文本过短、候选过多。
     */
    function scoreCandidate(candidate) {
        const { container, items } = candidate;
        let score = 0;

        // 数量（3-50 条最优）
        if (items.length >= 3 && items.length <= 50) {
            score += Math.min(items.length, 30);
        } else if (items.length > 50) {
            score += 20; // 候选过多惩罚（信息流/评论区常见）
        } else {
            score += items.length * 2;
        }

        // 平均文本长度（80-400 字最优）
        const lengths = items.map((item) => itemTextLength(item));
        const avgLength = lengths.reduce((sum, n) => sum + n, 0) / Math.max(lengths.length, 1);
        if (avgLength >= 80 && avgLength <= 400) score += 25;
        else if (avgLength >= 30 && avgLength < 80) score += 12;
        else if (avgLength > 400 && avgLength <= 1200) score += 8;
        else if (avgLength < 30) score -= 15; // 文本过短惩罚

        // 链接比例（有条目的列表通常 60%-100% 含链接）
        const withLinks = items.filter((item) => item.querySelector('a[href]')).length;
        const linkRatio = withLinks / Math.max(items.length, 1);
        if (linkRatio >= 0.6) score += 20 * linkRatio;
        else if (linkRatio >= 0.3) score += 8;

        // 标题/时间元素
        const hasHeading = items.some((item) => item.querySelector('h1, h2, h3, h4'));
        if (hasHeading) score += 15;
        const hasDate = items.some((item) => {
            if (item.querySelector('time, [datetime]')) return true;
            return DATE_PATTERN.test(normalizeWhitespace(item.textContent).slice(0, 300));
        });
        if (hasDate) score += 10;

        // 有摘要段落
        const hasParagraph = items.some((item) => normalizeWhitespace(item.querySelector('p, [class*="desc" i], [class*="summary" i]')?.textContent || '').length >= 20);
        if (hasParagraph) score += 8;

        // 容器惩罚：位于导航/菜单/面包屑/分页/侧栏/页脚语境
        if (container.closest('nav, header, footer, aside')) score -= 20;
        const containerCls = (typeof container.className === 'string' ? container.className : '').toLowerCase();
        if (/(menu|breadcrumb|pagination|pager|sidebar|footer|advert|banner)/.test(containerCls)) score -= 25;

        // 单项本身语义惩罚
        const firstItemCls = (typeof items[0].className === 'string' ? items[0].className : '').toLowerCase();
        if (/(menu|nav|crumb|pagination|pager|share|follow|related|recommend|hot|rank)/.test(firstItemCls)) score -= 15;

        // 图片/缩略图加分（新闻/商品列表常见）
        const withImages = items.filter((item) => item.querySelector('img[src]')).length;
        if (withImages / Math.max(items.length, 1) >= 0.5) score += 10;

        return score;
    }

    function resolveItemSelector(items, listSelector, selectorCache) {
        if (!Array.isArray(items) || items.length === 0) return '';
        const cache = selectorCache instanceof Map ? selectorCache : new Map();
        const first = items[0];
        const tag = first.tagName.toLowerCase();

        // 校验：全局命中 ≥2、包含组内至少一个 item、命中数不超过组大小的 5 倍
        // （超出视为选择器过宽，命中了列表之外的元素）。非法选择器命中数 -1，自然跳过。
        const check = (selector) => {
            if (!selector || typeof selector !== 'string') return false;
            const hits = countSelector(selector, cache);
            if (hits < 2) return false;
            if (hits > items.length * 5) return false;
            try {
                if (!document.querySelector(selector)) return false;
            } catch (error) {
                return false;
            }
            return true;
        };

        // 1) buildItemSelector 原结果（纯字符串；命中 <2 时它已返回 ''，check 的
        //    ≥2 校验再兜一道，双保险）
        const built = buildItemSelector(first);
        if (check(built)) return built;

        if (!listSelector || typeof listSelector !== 'string') return '';

        // 2) listSelector > tag（容器限定直接子项）
        const loose = listSelector + ' > ' + tag;
        if (check(loose)) return loose;

        // 3) listSelector > tag + 组内出现频率最高（≥2 次）的稳定 class
        const freq = new Map();
        for (const item of items) {
            for (const cls of stableClassesOf(item)) {
                freq.set(cls, (freq.get(cls) || 0) + 1);
            }
        }
        const stableTop = Array.from(freq.entries())
            .filter((entry) => entry[1] >= 2)
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
        if (stableTop) {
            const sel = `${listSelector} > ${tag}.${escapeCssIdentifier(stableTop[0])}`;
            if (check(sel)) return sel;
        }

        // 4) 组内共同 tagName + 共同 class 组合（class 交集，含不稳定 class；
        //    按组合大小从大到小尝试，取第一个命中 ≥2 的）
        if (items.every((item) => item.tagName === first.tagName)) {
            const setOf = (el) => new Set(rawClassTokensOf(el));
            const intersection = items.reduce((acc, item) => {
                const s = setOf(item);
                return new Set(Array.from(acc).filter((cls) => s.has(cls)));
            }, setOf(first));
            const combos = Array.from(intersection).sort((a, b) => b.length - a.length || a.localeCompare(b));
            for (let size = combos.length; size >= 1; size -= 1) {
                const sel = tag + combos.slice(0, size).map(escapeCssIdentifier).map((cls) => '.' + cls).join('');
                if (check(sel)) return sel;
            }
        }

        return '';
    }

    function dedupeCandidates(candidates) {
        const byItemSelector = new Map();
        const selectorCache = new Map();
        for (const candidate of candidates) {
            // 候选组内实测推导 itemSelector（命中 ≥2 校验，见 resolveItemSelector）；
            // 推导失败说明该组无可用列表项选择器，直接丢弃，不进候选列表
            const itemSelector = resolveItemSelector(candidate.items, cssPath(candidate.container), selectorCache);
            if (!itemSelector) continue;
            const existing = byItemSelector.get(itemSelector);
            if (!existing || candidate.score > existing.score) {
                byItemSelector.set(itemSelector, { ...candidate, itemSelector });
            }
        }
        return Array.from(byItemSelector.values());
    }

    /**
     * 页脚/导航垃圾组过滤（评分排序前执行）：
     * 1) 容器或近亲父节点（向上 2 层）class 命中 footer/newfooter/btnlist/
     *    loginlist/friendlink/copyright 等 → 丢弃；
     * 2) items 中 a[href] 过半为坏链（空/#/javascript:）且平均文本 <30 字 → 丢弃；
     *    无任何链接的纯文本列表与按 count 大小的砍除均不适用。
     */
    function isJunkGroup(candidate) {
        const { container, items } = candidate;

        // 1) class 语境命中（容器自身 + 向上 2 层父节点）
        let node = container;
        for (let depth = 0; node && depth <= 2; depth += 1) {
            const cls = typeof node.className === 'string' ? node.className : '';
            if (FOOTER_CLASS_PATTERN.test(cls)) return true;
            node = node.parentElement;
        }

        // 2) 坏链占比高且文本过短（页脚按钮/登录链接特征）
        let links = 0;
        let bad = 0;
        let totalText = 0;
        for (const item of items) {
            totalText += itemTextLength(item);
            const anchors = safeQueryAll('a[href]', item);
            for (const anchor of anchors) {
                links += 1;
                const href = (anchor.getAttribute('href') || '').trim();
                if (!href || href === '#' || href.toLowerCase().startsWith('javascript:')) bad += 1;
            }
        }
        if (links > 0 && bad / links >= 0.5 && totalText / Math.max(items.length, 1) < 30) return true;

        return false;
    }

    /**
     * 候选分析主入口：受控遍历 body 下元素（上限 MAX_SCAN_ELEMENTS），
     * 对每个父元素按直接子元素签名聚类（tag + 稳定 class；含数字/随机串退化到 tag），
     * 组内 ≥3 个视为候选；评分后去重取 top 5。
     */
    function analyzeCandidates() {
        if (!document.body) return [];

        // 受控遍历 body 下元素（上限 MAX_SCAN_ELEMENTS），跳过 script/style/svg/nav 等
        const all = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
        let node = walker.nextNode();
        while (node && all.length < MAX_SCAN_ELEMENTS) {
            if (!shouldSkip(node)) all.push(node);
            node = walker.nextNode();
        }

        // 仅对含足够子元素的节点做直接子元素签名聚类
        const containers = all.filter((el) => el.children.length >= MIN_GROUP_SIZE);
        // 每个容器每个签名都保留为独立组（不按 signature 覆盖）：
        // 同页多个容器的同签名子元素（如多个无 class 的 li 组）互不覆盖，
        // 重复候选交给后续 dedupeCandidates 处理。
        const groups = [];

        for (const container of containers) {
            const bySignature = new Map();
            for (const child of container.children) {
                if (shouldSkip(child)) continue;
                const sig = elementSignature(child);
                if (!sig) continue;
                if (!bySignature.has(sig)) bySignature.set(sig, []);
                bySignature.get(sig).push(child);
            }
            for (const [sig, items] of bySignature) {
                if (items.length < MIN_GROUP_SIZE) continue;
                groups.push({ container, signature: sig, items });
            }
        }

        const scored = groups
            .filter((candidate) => !isJunkGroup(candidate))
            .map((candidate) => ({ ...candidate, score: scoreCandidate(candidate) }))
            .filter((candidate) => candidate.score > 0)
            .sort((a, b) => b.score - a.score);

        const deduped = dedupeCandidates(scored);
        return deduped.slice(0, MAX_CANDIDATES);
    }

    function buildCandidateResult(candidate) {
        const { container, items, itemSelector: passedSelector } = candidate;
        const listSelector = cssPath(container) || buildItemSelector(container);
        const samples = items.slice(0, MAX_SAMPLES).map((item) => buildSample(item));
        const fields = suggestFields(items[0]);

        // itemSelector 必须实测命中 ≥2 的列表项选择器：dedupeCandidates 已推导并
        // 挂在 candidate.itemSelector 上；此处只做最终校验（命中数缓存，单次计算），
        // 校验失败则 itemSelector 置空 —— 调用侧（buildAiContext/runPreview/analyze）
        // 不得再用 listSelector 兜底为列表项选择器。
        let resolved = '';
        if (typeof passedSelector === 'string' && passedSelector) {
            const hits = countSelector(passedSelector);
            if (hits >= 2 && hits <= items.length * 5) resolved = passedSelector;
        }

        // 收集该列表内的标签
        const tagMap = new Map();
        for (const item of items.slice(0, 50)) {
            for (const tag of extractTags(item)) {
                tagMap.set(tag.value, (tagMap.get(tag.value) || 0) + 1);
            }
        }

        return {
            id: `cand_${Math.abs(hashString(resolved))}`,
            listSelector,
            itemSelector: resolved,
            count: items.length,
            score: Math.round(candidate.score * 10) / 10,
            sample: samples[0] || null,
            fields,
            samples
        };
    }

    function hashString(value) {
        let hash = 0;
        for (let i = 0; i < value.length; i += 1) {
            hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
        }
        return hash;
    }

    // ===== 页面信息与标签 =====
    function getPageInfo() {
        let url = location.href;
        let host = location.hostname;
        let path = location.pathname;
        try {
            const parsed = new URL(location.href);
            url = parsed.href;
            host = parsed.hostname;
            path = parsed.pathname;
        } catch (error) {
            // 保持 location 值
        }

        const keywordsMeta = document.querySelector('meta[name="keywords"]');
        const favicon = document.querySelector('link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]');

        let isDetail = false;
        const article = document.querySelector('article');
        if (article) {
            const textLength = normalizeWhitespace(article.textContent).length;
            const heading = article.querySelector('h1');
            isDetail = textLength > 500 && Boolean(heading) && safeQueryAll('article', document).length <= 2;
        }

        return {
            url: truncate(url),
            title: truncate(normalizeWhitespace(document.title)),
            host: truncate(host, 200),
            path: truncate(path),
            lang: truncate(document.documentElement.lang || '', 20),
            isDetail,
            favicon: favicon ? truncate(toAbsoluteUrl(favicon.getAttribute('href') || '')) : '',
            metaKeywords: truncate(normalizeWhitespace(keywordsMeta ? keywordsMeta.getAttribute('content') || '' : ''))
        };
    }

    function collectPageTags(candidates) {
        const tagMap = new Map(); // value -> { count, source }

        const addTag = (value, source) => {
            const clean = normalizeWhitespace(value);
            if (!clean || clean.length > MAX_TAG_VALUE) return;
            const existing = tagMap.get(clean);
            if (existing) {
                existing.count += 1;
            } else {
                tagMap.set(clean, { value: truncate(clean, MAX_TAG_VALUE), count: 1, source });
            }
        };

        // meta keywords
        const keywordsMeta = document.querySelector('meta[name="keywords"]');
        if (keywordsMeta) {
            for (const part of normalizeWhitespace(keywordsMeta.getAttribute('content') || '').split(/[,，]/)) {
                addTag(part, 'meta');
            }
        }

        // article:tag
        for (const meta of Array.from(document.querySelectorAll('meta[property="article:tag"], meta[name="article:tag"]'))) {
            addTag(meta.getAttribute('content') || '', 'meta');
        }

        // tag/category 链接
        const tagLinks = safeQueryAll('a[href*="tag" i], a[href*="category" i], a[href*="分类" i], a[href*="标签" i]');
        for (const anchor of tagLinks.slice(0, 60)) {
            addTag(anchor.textContent, 'link');
        }

        // 候选 item 内标签
        for (const candidate of candidates) {
            for (const item of safeQueryAll(candidate.itemSelector, document).slice(0, 50)) {
                for (const tag of extractTags(item)) {
                    addTag(tag.value, 'item');
                }
            }
        }

        return Array.from(tagMap.values())
            .sort((a, b) => b.count - a.count)
            .slice(0, MAX_TAGS);
    }

    function suggestSourceName(page) {
        const title = page.title || '';
        // 去站点后缀：按 | – — _ 等切分取最长段
        const parts = title.split(/\s*[|–—_·\-]\s*/).filter(Boolean);
        let name = parts.sort((a, b) => b.length - a.length)[0] || title;
        name = name.replace(/\s+/g, ' ').trim();
        return truncate(name, 60);
    }

    function suggestArchetype(page) {
        const url = (page.url || '').toLowerCase();
        const feedLink = document.querySelector('link[type*="rss" i], link[type*="atom" i], link[rel="alternate"][type*="xml" i]');
        if (feedLink || /\.(xml|feed|rss)(\?|#|$)/i.test(url)) return 'rss';
        return 'portal_list';
    }

    function suggestKind(page) {
        const url = (page.url || '').toLowerCase();
        const host = (page.host || '').toLowerCase();
        const combined = url + ' ' + host;
        if (/(forum|bbs)/.test(combined)) return 'forum';
        if (/(video|youtube|bilibili|youku|twitch)/.test(combined)) return 'video';
        if (/(podcast|radio|喜马拉雅|ximalaya)/.test(combined)) return 'podcast';
        return 'news';
    }

    // ===== 试抽预览 =====

    /**
     * 按 token 从元素抽值
     * @text  空白归一文本
     * @html  innerHTML 截断
     * @href  绝对化链接
     * @datetime  datetime 属性或文本
     * @x     getAttribute('x')；@data-id 取 data-id
     * @node  outerHTML 截断
     * 未知 token 回退 @text
     */
    function extractToken(el, token) {
        if (!el) return '';
        const raw = String(token || '@text');
        const lower = raw.toLowerCase();

        if (lower === '@html') return truncate(el.innerHTML);
        if (lower === '@node') return truncate(el.outerHTML);

        if (lower === '@href') {
            const anchor = el.tagName === 'A' ? el : el.querySelector('a[href]');
            if (!anchor) return '';
            return truncate(toAbsoluteUrl(anchor.getAttribute('href') || ''));
        }

        if (lower === '@datetime') {
            const value = el.getAttribute('datetime') || normalizeWhitespace(el.textContent);
            return truncate(value);
        }

        if (lower.startsWith('@')) {
            const attr = lower.slice(1);
            if (attr) {
                const value = el.getAttribute(attr);
                if (value != null) return truncate(value);
            }
        }

        // @text 与未知 token 回退
        return truncate(normalizeWhitespace(el.textContent));
    }

    /**
     * 真实试抽预览：对每个 item clone 后先应用 filters，再按 attr 抽取。
     * 不修改原页面。
     *
     * filters 统计：对每个参与预览的 item，在移除前统计 clone 中匹配该
     * filter selector 的节点数（matched 累加），并记录至少命中 1 个节点的
     * 记录数（records）。非法 selector 跳过，不影响整次预览。
     */
    function runPreview(request) {
        const { itemSelector, attr, filters, limit } = request || {};
        if (!itemSelector || typeof itemSelector !== 'string') {
            return { ok: false, error: 'invalid_item_selector' };
        }

        let items;
        try {
            items = Array.from(document.querySelectorAll(itemSelector));
        } catch (error) {
            return { ok: false, error: 'invalid_selector' };
        }

        const maxRecords = Math.min(Math.max(Number(limit) || MAX_PREVIEW_RECORDS, 1), MAX_PREVIEW_RECORDS);
        const fieldMap = attr && typeof attr === 'object' ? attr : {};
        const records = [];
        let itemCount = 0;

        // filter 统计：selector -> { matched, records, error? }
        const filterStats = new Map();
        if (Array.isArray(filters)) {
            for (const filter of filters) {
                if (typeof filter !== 'string' || !filter.trim()) continue;
                if (!filterStats.has(filter)) {
                    filterStats.set(filter, { selector: filter, matched: 0, records: 0 });
                }
            }
        }

        for (const item of items) {
            if (records.length >= maxRecords) break;
            const clone = item.cloneNode(true);
            itemCount += 1;

            // 先应用 filters：移除匹配元素（同时统计 matched/records）
            let filtered = true;
            if (Array.isArray(filters)) {
                for (const filter of filters) {
                    if (typeof filter !== 'string' || !filter.trim()) continue;
                    const stats = filterStats.get(filter);
                    try {
                        const targets = clone.querySelectorAll(filter);
                        if (stats) {
                            stats.matched += targets.length;
                            if (targets.length > 0) stats.records += 1;
                        }
                        for (const target of targets) target.remove();
                    } catch (error) {
                        if (stats) stats.error = 'invalid_selector';
                        filtered = false;
                        break;
                    }
                }
            }
            if (!filtered) continue;

            const record = {};
            for (const [fieldKey, spec] of Object.entries(fieldMap)) {
                if (!spec || typeof spec !== 'object') continue;
                const { selector, token } = spec;
                if (!selector || typeof selector !== 'string') continue;
                let target = null;
                try {
                    target = clone.querySelector(selector);
                } catch (error) {
                    target = null;
                }
                record[fieldKey] = target ? extractToken(target, token) : '';
            }
            records.push(record);
        }

        const domCount = items.length;

        // suggest 仅为调用方提示，绝不自动修改选择器：当前 selector 命中 <2 时，
        // 尝试给出命中更多的候选选择器。analyzeCandidates 较重，只在此分支调用；
        // 计算失败返回 null，不影响预览正常返回。itemSelector 为空（无命中 ≥2
        // 的列表项选择器）的候选直接跳过，不回退 listSelector。
        let suggest = null;
        if (domCount < 2) {
            try {
                let best = null;
                for (const candidate of analyzeCandidates()) {
                    const candResult = buildCandidateResult(candidate);
                    if (!candResult.itemSelector || candResult.count < 2) continue;
                    // 严格大于：并列时保留原顺序靠前的一项
                    if (!best || candResult.count > best.count) best = candResult;
                }
                if (best) {
                    suggest = { selector: best.itemSelector, count: best.count };
                }
            } catch (error) {
                suggest = null;
            }
        }

        return {
            ok: true,
            count: records.length,
            itemCount,
            domCount,
            suggest,
            records,
            filters: Array.from(filterStats.values())
        };
    }

    // ===== 点选 overlay =====
    const overlay = {
        active: false,
        mode: null,
        fieldKey: null,
        itemSelector: null,
        scope: null,
        root: null,
        banner: null,
        bannerText: null,
        bannerLegend: null,
        bannerSelector: null,
        highlight: null,
        listOutline: null,
        itemLabel: null,
        listLabel: null,
        hoverElement: null,
        rafPending: false,
        pendingMouseEvent: null,
        listeners: [],
        // list 模式候选状态：层级数组（内层→外层）、当前索引、当前候选
        listCandidates: [],
        listIndex: -1,
        listCandidate: null,
        rawTarget: null
    };

    const MODE_LABELS = {
        list: '选择列表条目',
        field: '点击选中字段元素',
        link: '点击选中链接',
        tag: '点击选中标签',
        filter: '点击选中要过滤掉的元素',
        childField: '点击选中子页面中的字段元素'
    };

    // list 模式候选硬过滤阈值
    const LIST_MAX_GROUP = 200;      // 同组数量上限
    const LIST_MIN_TEXT = 20;        // item 文本量下限（字）
    const LIST_MIN_LINK_TEXT = 5;    // 含链接/标题时的文本量下限（字）
    const LIST_MAX_VIEWPORT_AREA_RATIO = 0.4; // item 面积不超过视口面积 40%
    const LIST_MAX_PARENT_AREA_RATIO = 0.8;   // item 面积不超过父容器面积 80%

    function addListener(target, type, handler, options) {
        target.addEventListener(type, handler, options);
        overlay.listeners.push({ target, type, handler, options });
    }

    function ensureOverlayRoot() {
        let root = document.getElementById('nws-sp-root');
        if (root) return root;

        root = document.createElement('div');
        root.id = 'nws-sp-root';
        root.className = 'nws-sp-root';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-label', '抓取源点选');

        // banner：第一行状态 + 第二行图例 + 第三行 selector（mono 截断）
        const banner = document.createElement('div');
        banner.className = 'nws-sp-banner';

        const text = document.createElement('span');
        text.className = 'nws-sp-banner-text';

        const legend = document.createElement('span');
        legend.className = 'nws-sp-banner-legend';

        const selectorLine = document.createElement('span');
        selectorLine.className = 'nws-sp-banner-selector';

        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'nws-sp-banner-cancel';
        cancel.textContent = '取消 (Esc)';
        cancel.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            stopPick();
        });

        const bannerBody = document.createElement('div');
        bannerBody.className = 'nws-sp-banner-body';
        bannerBody.appendChild(text);
        bannerBody.appendChild(legend);
        bannerBody.appendChild(selectorLine);

        banner.appendChild(bannerBody);
        banner.appendChild(cancel);
        root.appendChild(banner);

        const highlight = document.createElement('div');
        highlight.className = 'nws-sp-highlight';
        highlight.hidden = true;
        root.appendChild(highlight);

        const listOutline = document.createElement('div');
        listOutline.className = 'nws-sp-list-outline';
        listOutline.hidden = true;
        root.appendChild(listOutline);

        // 条目标签（橙色 accent）与列表标签（蓝色 info），pointer-events:none
        const itemLabel = document.createElement('div');
        itemLabel.className = 'nws-sp-item-label';
        itemLabel.hidden = true;
        root.appendChild(itemLabel);

        const listLabel = document.createElement('div');
        listLabel.className = 'nws-sp-list-label';
        listLabel.hidden = true;
        root.appendChild(listLabel);

        document.body.appendChild(root);

        overlay.root = root;
        overlay.banner = banner;
        overlay.bannerText = text;
        overlay.bannerLegend = legend;
        overlay.bannerSelector = selectorLine;
        overlay.highlight = highlight;
        overlay.listOutline = listOutline;
        overlay.itemLabel = itemLabel;
        overlay.listLabel = listLabel;
        return root;
    }

    function setBanner(message) {
        if (!overlay.bannerText) return;
        overlay.bannerText.textContent = truncate(message, 120);
        overlay.banner.classList.remove('nws-sp-banner-error');
    }

    function setBannerError(message) {
        if (!overlay.bannerText) return;
        overlay.bannerText.textContent = truncate(message, 120);
        overlay.banner.classList.add('nws-sp-banner-error');
    }

    function setBannerLegend(message) {
        if (!overlay.bannerLegend) return;
        overlay.bannerLegend.textContent = message || '';
        overlay.bannerLegend.hidden = !message;
    }

    function setBannerSelector(message) {
        if (!overlay.bannerSelector) return;
        overlay.bannerSelector.textContent = message || '';
        overlay.bannerSelector.hidden = !message;
    }

    function positionBox(box, rect) {
        if (!box || !rect) return;
        box.hidden = false;
        box.style.left = `${rect.left}px`;
        box.style.top = `${rect.top}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
    }

    /**
     * 标签定位：贴在框左上角，clamp 在视口内，不压住顶部 banner。
     * banner 高度约 76px（含图例/selector 行）+ top 16px，预留 96px 安全区。
     */
    function positionLabel(label, rect, bannerSafeTop) {
        if (!label || !rect) return;
        label.hidden = false;
        const safeTop = typeof bannerSafeTop === 'number' ? bannerSafeTop : 96;
        let left = rect.left;
        let top = rect.top;
        // 标签自身尺寸估算（标签渲染后实测更准，这里用估算值 clamp）
        const labelWidth = label.offsetWidth || 160;
        const labelHeight = label.offsetHeight || 22;
        const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
        const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;

        // 水平 clamp：不溢出视口右侧
        if (left + labelWidth > viewportWidth - 8) {
            left = Math.max(8, viewportWidth - labelWidth - 8);
        }
        // 垂直 clamp：不压住 banner，也不溢出底部
        if (top < safeTop) {
            top = safeTop;
        }
        if (top + labelHeight > viewportHeight - 8) {
            top = Math.max(8, viewportHeight - labelHeight - 8);
        }
        label.style.left = `${Math.max(8, left)}px`;
        label.style.top = `${Math.max(8, top)}px`;
    }

    function hideHighlight() {
        if (overlay.highlight) overlay.highlight.hidden = true;
        if (overlay.listOutline) overlay.listOutline.hidden = true;
        if (overlay.itemLabel) overlay.itemLabel.hidden = true;
        if (overlay.listLabel) overlay.listLabel.hidden = true;
        overlay.hoverElement = null;
    }

    function resolveHoverTarget(x, y) {
        if (!overlay.active) return null;
        // 隐藏 overlay 自身后命中，避免点到 overlay
        const root = overlay.root;
        if (root) root.style.display = 'none';
        let target = document.elementFromPoint(x, y);
        if (root) root.style.display = '';

        if (!target || target === overlay.root || overlay.root.contains(target)) return null;
        if (target.closest('#nws-toolbar, .nws-toolbar')) return null;

        // scope 限制
        if (overlay.mode !== 'childField' && overlay.scope) {
            if (!overlay.scope.contains(target)) return null;
            if (target === overlay.scope) return null;
        }
        return target;
    }

    /**
     * item 是否通过"合法列表条目"硬过滤。不通过则不进候选。
     * 过滤条件：
     *  - item 包含 raw target；
     *  - item 不是 body/html/#app，不是包含整页的 wrapper；
     *  - 同父 ≥3 同签名兄弟，且数量 ≤200；
     *  - item 有实际内容：文本 ≥20 字，或含 a[href]/标题标签(h1-h6)且文本 ≥5；
     *  - item 面积 ≤ 视口面积 40%，且 ≤ 父容器面积 80%。
     */
    function isListEntryCandidate(target, item, parent, siblings) {
        if (!target || !item || !parent) return false;
        if (item === parent) return false;
        if (!item.contains(target)) return false;

        const itemTag = item.tagName;
        if (itemTag === 'BODY' || itemTag === 'HTML') return false;
        if (item.id === 'app') return false;

        // 同父同签名兄弟数量
        if (!Array.isArray(siblings) || siblings.length < MIN_GROUP_SIZE) return false;
        if (siblings.length > LIST_MAX_GROUP) return false;
        if (!siblings.includes(item)) return false;

        // 实际内容：文本量 或 链接/标题
        const textLength = normalizeWhitespace(item.textContent).length;
        const hasLink = item.tagName === 'A' || Boolean(item.querySelector('a[href]'));
        const hasHeading = Boolean(item.querySelector('h1, h2, h3, h4, h5, h6'));
        const hasContent = textLength >= LIST_MIN_TEXT
            || ((hasLink || hasHeading) && textLength >= LIST_MIN_LINK_TEXT);
        if (!hasContent) return false;

        // 面积上限：不超过视口 40%，不超过父容器 80%
        const itemRect = item.getBoundingClientRect();
        const parentRect = parent.getBoundingClientRect();
        const itemArea = Math.max(itemRect.width * itemRect.height, 0);
        const viewportArea = Math.max(
            (window.innerWidth || 0) * (window.innerHeight || 0),
            1
        );
        const parentArea = Math.max(parentRect.width * parentRect.height, 1);
        if (itemArea > viewportArea * LIST_MAX_VIEWPORT_AREA_RATIO) return false;
        if (itemArea > parentArea * LIST_MAX_PARENT_AREA_RATIO) return false;

        return true;
    }

    /**
     * list 模式候选层级收集：从 raw target 向上，对每个祖先 parent P，
     * 找 P 的直接子元素中"包含 target 的那一个"作为 item；
     * 用 elementSignature(item) 对 P 的直接子元素分组，同组 ≥3 且通过硬过滤记候选。
     * 收集所有通过硬过滤的层级（内层→外层）；页面级布局层（空白列/整页 wrapper）
     * 会被硬过滤淘汰，不会成为候选。
     * @returns {Array<{parent, item, siblings, sig, count}>} 内层在前
     */
    function collectListCandidates(target) {
        const candidates = [];
        if (!target) return candidates;

        let node = target;
        let guard = 0;
        while (node && node.parentElement && guard < 30) {
            guard += 1;
            const parent = node.parentElement;
            const tag = parent.tagName;

            // 到达 body/html 停止；#app 作为容器跳过继续向上
            if (tag === 'BODY' || tag === 'HTML') break;
            if (parent.id === 'app') {
                node = parent;
                continue;
            }

            // P 的直接子元素中"包含 target 的那一个"
            const item = Array.from(parent.children).find((child) => child.contains(target));
            if (item) {
                const sig = elementSignature(item);
                if (sig) {
                    const bySig = new Map();
                    for (const child of parent.children) {
                        if (child.closest('.nws-sp-root')) continue;
                        const childSig = elementSignature(child);
                        if (!childSig) continue;
                        if (!bySig.has(childSig)) bySig.set(childSig, []);
                        bySig.get(childSig).push(child);
                    }
                    const siblings = bySig.get(sig) || [];
                    // 硬过滤：不通过就不进候选（页面级空白列/整页 wrapper 在此淘汰）
                    if (isListEntryCandidate(target, item, parent, siblings)) {
                        candidates.push({ parent, item, siblings, sig, count: siblings.length });
                    }
                }
            }
            node = parent;
        }
        return candidates;
    }

    /**
     * 候选排序：保持层级顺序（内层在前，外层在后）。
     * 默认选择最近/最内层的合法条目（defaultIndex=0）；
     * 面积仅用于硬过滤，不再作为"选外层"的评分依据。
     * 返回 { candidates, defaultIndex }
     */
    function rankListCandidates(candidates) {
        if (!candidates.length) return { candidates: [], defaultIndex: -1 };
        // 保持内层→外层顺序；默认选最内层（索引 0）
        return { candidates: candidates.slice(), defaultIndex: 0 };
    }

    /**
     * 更新 list 模式当前候选：重算层级、应用索引、更新高亮与 banner。
     * 供 onHoverMove / onKeyDown / onViewportChange 共用。
     */
    function updateListCandidateState(rawTarget, index) {
        const ranked = rankListCandidates(collectListCandidates(rawTarget));
        overlay.listCandidates = ranked.candidates;

        if (!ranked.candidates.length) {
            overlay.listCandidate = null;
            overlay.listIndex = -1;
            if (overlay.highlight) overlay.highlight.hidden = true;
            if (overlay.listOutline) overlay.listOutline.hidden = true;
            if (overlay.itemLabel) overlay.itemLabel.hidden = true;
            if (overlay.listLabel) overlay.listLabel.hidden = true;
            setBanner('请移到列表条目上');
            setBannerLegend('');
            setBannerSelector('');
            return null;
        }

        let idx = typeof index === 'number' ? index : ranked.defaultIndex;
        idx = Math.min(Math.max(idx, 0), ranked.candidates.length - 1);
        const candidate = ranked.candidates[idx];

        overlay.listCandidate = candidate;
        overlay.listIndex = idx;
        overlay.rawTarget = rawTarget;

        const itemRect = candidate.item.getBoundingClientRect();
        const parentRect = candidate.parent.getBoundingClientRect();

        // 实线框：候选 item（整条）
        if (overlay.highlight) {
            overlay.highlight.classList.remove('nws-sp-highlight-raw');
            positionBox(overlay.highlight, itemRect);
        }
        // 虚线框：候选容器
        if (overlay.listOutline) {
            positionBox(overlay.listOutline, parentRect);
        }

        // 条目标签：「条目」+ selector（mono 截断 ≤60），贴 item 框左上，clamp
        let selectorPreview = '';
        try {
            selectorPreview = buildItemSelector(candidate.item) || cssPath(candidate.item) || elementSignature(candidate.item);
        } catch (error) {
            selectorPreview = elementSignature(candidate.item);
        }
        selectorPreview = truncate(selectorPreview, 60);
        if (overlay.itemLabel) {
            overlay.itemLabel.textContent = '';
            const tag = document.createElement('span');
            tag.className = 'nws-sp-label-tag';
            tag.textContent = '条目';
            const sel = document.createElement('span');
            sel.className = 'nws-sp-label-selector';
            sel.textContent = selectorPreview;
            overlay.itemLabel.appendChild(tag);
            overlay.itemLabel.appendChild(sel);
            positionLabel(overlay.itemLabel, itemRect);
        }

        // 列表标签：「列表 · N 条」，贴容器框左上
        if (overlay.listLabel) {
            overlay.listLabel.textContent = `列表 · ${candidate.count} 条`;
            positionLabel(overlay.listLabel, parentRect);
        }

        // banner：状态 + 图例 + selector
        setBanner(`已识别 ${candidate.count} 条`);
        setBannerLegend('实线 条目 · 虚线 列表 · ↑扩大 ↓缩小 · 点击/Enter 确认 · Esc 取消');
        setBannerSelector(selectorPreview);
        return candidate;
    }

    function onHoverMove(event) {
        if (!overlay.active) return;
        overlay.pendingMouseEvent = { x: event.clientX, y: event.clientY };
        if (overlay.rafPending) return;
        overlay.rafPending = true;

        const flush = () => {
            overlay.rafPending = false;
            if (!overlay.active || !overlay.pendingMouseEvent) return;
            const { x, y } = overlay.pendingMouseEvent;
            const target = resolveHoverTarget(x, y);
            overlay.hoverElement = target;

            if (overlay.mode === 'list') {
                // list 模式：高亮候选 item（整条），不再框 raw target
                if (!target) {
                    hideHighlight();
                    overlay.listCandidates = [];
                    overlay.listCandidate = null;
                    overlay.listIndex = -1;
                    setBanner(MODE_LABELS.list);
                    setBannerLegend('');
                    setBannerSelector('');
                    return;
                }
                updateListCandidateState(target, null);
                return;
            }

            if (!target) {
                hideHighlight();
                return;
            }
            // 非 list 模式：中性细线高亮，不显示条目/列表标签
            if (overlay.itemLabel) overlay.itemLabel.hidden = true;
            if (overlay.listLabel) overlay.listLabel.hidden = true;
            if (overlay.highlight) overlay.highlight.classList.add('nws-sp-highlight-raw');
            positionBox(overlay.highlight, target.getBoundingClientRect());
        };

        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(flush);
        } else {
            setTimeout(flush, 16);
        }
    }

    function onViewportChange() {
        if (!overlay.active) return;

        if (overlay.mode === 'list') {
            // list 模式：重算候选并更新 item/容器框
            const candidate = overlay.listCandidate;
            const rawTarget = overlay.rawTarget;
            if (!candidate || !rawTarget) {
                setBannerError('选区已失效，请重新点选');
                return;
            }
            if (!candidate.item || !candidate.item.isConnected || !candidate.parent || !candidate.parent.isConnected) {
                setBannerError('候选元素已失效（页面可能已更新），请重新点选');
                overlay.listCandidates = [];
                overlay.listCandidate = null;
                overlay.listIndex = -1;
                hideHighlight();
                return;
            }
            updateListCandidateState(rawTarget, overlay.listIndex);
            return;
        }

        // 非 list 模式：仅重定位 raw 高亮
        if (overlay.hoverElement && overlay.hoverElement.isConnected) {
            positionBox(overlay.highlight, overlay.hoverElement.getBoundingClientRect());
        }
    }

    function onPickClick(event) {
        if (!overlay.active) return;
        event.preventDefault();
        event.stopPropagation();
        if (typeof event.stopImmediatePropagation === 'function') {
            event.stopImmediatePropagation();
        }

        // list 模式：复用悬停时已推断的候选，不重新用 raw target 推断
        if (overlay.mode === 'list') {
            const candidate = overlay.listCandidate;
            if (!candidate) {
                setBanner('请移到列表条目上');
                return;
            }
            if (!candidate.item || !candidate.item.isConnected) {
                setBannerError('候选已失效，请重新点选');
                return;
            }
            try {
                handleListPick(candidate);
            } catch (error) {
                setBannerError('点选处理失败，请重试');
            }
            return;
        }

        const target = resolveHoverTarget(event.clientX, event.clientY);
        if (!target) {
            setBannerError(overlay.mode === 'field' || overlay.mode === 'link' || overlay.mode === 'tag'
                ? '只能在选区范围内点选'
                : '未命中可点选的元素');
            return;
        }

        try {
            handlePicked(target);
        } catch (error) {
            setBannerError('点选处理失败，请重试');
        }
    }

    function onKeyDown(event) {
        if (!overlay.active) return;

        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            stopPick();
            return;
        }

        // list 模式层级调整与确认
        if (overlay.mode === 'list') {
            const count = overlay.listCandidates.length;
            if (!count) return;

            if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
                // 扩大到外层候选（数组靠后 = 更外层）
                event.preventDefault();
                event.stopPropagation();
                const next = Math.min(overlay.listIndex + 1, count - 1);
                if (next !== overlay.listIndex) {
                    updateListCandidateState(overlay.rawTarget, next);
                }
                return;
            }

            if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
                // 缩小到内层候选
                event.preventDefault();
                event.stopPropagation();
                const next = Math.max(overlay.listIndex - 1, 0);
                if (next !== overlay.listIndex) {
                    updateListCandidateState(overlay.rawTarget, next);
                }
                return;
            }

            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                const candidate = overlay.listCandidate;
                if (!candidate) {
                    setBanner('请移到列表条目上');
                    return;
                }
                if (!candidate.item || !candidate.item.isConnected) {
                    setBannerError('候选已失效，请重新点选');
                    return;
                }
                try {
                    handleListPick(candidate);
                } catch (error) {
                    setBannerError('点选处理失败，请重试');
                }
            }
        }
    }

    function sendPickResult(mode, fieldKey, payload) {
        try {
            chrome.runtime.sendMessage({
                type: 'nwsSourcePickResult',
                mode,
                fieldKey: fieldKey || null,
                pageUrl: location.href,
                payload
            });
        } catch (error) {
            // 扩展上下文失效等场景：尽力而为
        }
    }

    function handlePicked(target) {
        const mode = overlay.mode;
        // stopPick() 会清空 overlay.fieldKey，必须在任何 stop 之前捕获
        const fieldKey = overlay.fieldKey;

        if (mode === 'childField') {
            const selector = cssPath(target);
            if (!selector) {
                setBannerError('无法为该元素生成可用选择器');
                return;
            }
            stopPick();
            sendPickResult('childField', fieldKey, {
                selector,
                text: truncate(normalizeWhitespace(target.textContent), 200),
                href: target.tagName === 'A' ? truncate(toAbsoluteUrl(target.getAttribute('href') || '')) : ''
            });
            return;
        }

        // 以下模式均要求 scope 内
        const scope = overlay.scope;
        if (!scope || !scope.isConnected) {
            setBannerError('选区已失效，请重新开始');
            return;
        }

        if (mode === 'field') {
            const selector = relativeSelector(target, scope);
            if (!selector) {
                setBannerError('无法生成相对选择器，请点选其他元素');
                return;
            }
            stopPick();
            sendPickResult('field', fieldKey, {
                selector,
                text: truncate(normalizeWhitespace(target.textContent), 200),
                href: target.tagName === 'A' ? truncate(toAbsoluteUrl(target.getAttribute('href') || '')) : '',
                tagName: target.tagName.toLowerCase()
            });
            return;
        }

        if (mode === 'link') {
            const anchor = target.closest('a[href]');
            if (!anchor) {
                setBannerError('该位置没有链接');
                return;
            }
            const selector = relativeSelector(anchor, scope);
            if (!selector) {
                setBannerError('无法生成相对选择器');
                return;
            }
            stopPick();
            sendPickResult('link', fieldKey, {
                selector,
                href: truncate(toAbsoluteUrl(anchor.getAttribute('href') || '')),
                text: truncate(normalizeWhitespace(anchor.textContent), 200)
            });
            return;
        }

        if (mode === 'tag') {
            const selector = relativeSelector(target, scope);
            if (!selector) {
                setBannerError('无法生成相对选择器');
                return;
            }
            stopPick();
            sendPickResult('tag', fieldKey, {
                selector,
                value: truncate(normalizeWhitespace(target.textContent), MAX_TAG_VALUE),
                href: target.tagName === 'A' ? truncate(toAbsoluteUrl(target.getAttribute('href') || '')) : ''
            });
            return;
        }

        if (mode === 'filter') {
            const rel = relativeSelector(target, scope);
            const selector = rel || cssPath(target);
            if (!selector) {
                setBannerError('无法生成选择器');
                return;
            }
            stopPick();
            sendPickResult('filter', fieldKey, { selector });
        }
    }

    /**
     * list 模式：基于悬停时推断的候选提交。
     * @param {{parent: Element, item: Element, siblings: Element[], sig: string, count: number}} candidate
     */
    function handleListPick(candidate) {
        if (!candidate || !candidate.item || !candidate.parent || !candidate.item.isConnected) {
            setBannerError('候选已失效，请重新点选');
            return;
        }

        const items = candidate.siblings;
        if (!Array.isArray(items) || items.length < MIN_GROUP_SIZE) {
            setBannerError('未识别到重复结构（至少需要 3 条同类元素）');
            return;
        }

        // itemSelector：优先 id/class 全局命中，校验命中数 ≥3 且尽量等于候选组数量；
        // 多命中/少命中时回退候选组内 nth 路径（父容器限定），保证全局可用。
        const itemSelector = resolveListSelector(candidate);
        const listSelector = cssPath(candidate.parent);
        if (!itemSelector || typeof itemSelector !== 'string' || !listSelector) {
            setBannerError('无法生成可用选择器');
            return;
        }

        // samples/fields/tags 全部基于候选 item（整条卡片）
        const samples = items.slice(0, MAX_SAMPLES).map((item) => buildSample(item));
        const fields = suggestFields(candidate.item);

        const tagMap = new Map();
        for (const item of items.slice(0, 50)) {
            for (const tag of extractTags(item)) {
                tagMap.set(tag.value, (tagMap.get(tag.value) || 0) + 1);
            }
        }
        const tags = Array.from(tagMap.values())
            .sort((a, b) => b.count - a.count)
            .slice(0, MAX_TAGS);

        stopPick();
        sendPickResult('list', null, {
            listSelector,
            itemSelector,
            count: items.length,
            sample: samples[0] || null,
            fields,
            samples,
            tags
        });
    }

    /**
     * list 模式 itemSelector 生成：
     * 1) 先用 buildItemSelector 的 id/class 策略；
     * 2) 校验全局命中数 ≥3 且与候选组数量一致（或至少包含全部候选 item）；
     * 3) 多命中（页面别处同 class）或校验失败时，回退为"父容器限定 + 组内 nth"路径，
     *    该路径全局可用（cssPath 已验证 document 命中）。
     */
    function resolveListSelector(candidate) {
        const { item, parent, siblings } = candidate;
        const expected = siblings.length;

        // 1) 常规策略
        let selector = buildItemSelector(item);

        // 2) 校验：全局命中数 ≥3 且包含全部候选 item
        if (selector) {
            const hits = safeQueryAll(selector, document);
            const containsAll = siblings.every((s) => hits.includes(s));
            if (hits.length >= MIN_GROUP_SIZE && containsAll) {
                return selector;
            }
        }

        // 3) 回退：父容器限定 + 组内 nth-of-type（cssPath 已保证全局命中）
        //    例：div.feed > button.row:nth-of-type(2)
        const tag = item.tagName.toLowerCase();
        const sameTagInParent = Array.from(parent.children).filter((s) => s.tagName === item.tagName);
        const nthIndex = sameTagInParent.indexOf(item) + 1;
        const parentPath = cssPath(parent);
        if (parentPath) {
            const fallback = `${parentPath} > ${tag}:nth-of-type(${nthIndex})`;
            const hits = safeQueryAll(fallback, document);
            if (hits.length >= MIN_GROUP_SIZE && siblings.every((s) => hits.includes(s))) {
                return fallback;
            }
            // 父容器限定只命中一个时，尝试去掉 nth 仅用父容器 + tag
            const loose = `${parentPath} > ${tag}`;
            const looseHits = safeQueryAll(loose, document);
            if (looseHits.length >= expected && siblings.every((s) => looseHits.includes(s))) {
                return loose;
            }
        }

        // 4) 最终兜底：完整 cssPath（全局唯一路径）
        const fullPath = cssPath(item);
        if (fullPath) {
            const hits = safeQueryAll(fullPath, document);
            if (hits.length >= 1 && hits.includes(item)) return fullPath;
        }

        return selector || '';
    }

    function startPick(request) {
        // 重复 start 先 stop 旧会话
        stopPick();

        const mode = request.mode;
        if (!MODE_LABELS[mode]) {
            return { ok: false, error: 'invalid_mode' };
        }

        overlay.active = true;
        overlay.mode = mode;
        overlay.fieldKey = request.fieldKey || null;
        overlay.itemSelector = request.itemSelector || null;
        overlay.scope = null;

        ensureOverlayRoot();
        setBanner(MODE_LABELS[mode]);
        // list 模式初始无候选：图例提示移到条目上；其他模式清空图例/selector
        if (mode === 'list') {
            setBannerLegend('实线 条目 · 虚线 列表 · ↑扩大 ↓缩小 · 点击/Enter 确认 · Esc 取消');
        } else {
            setBannerLegend('');
        }
        setBannerSelector('');

        // field/link/tag/filter 需要 item scope
        if (['field', 'link', 'tag', 'filter'].includes(mode)) {
            let scope = null;
            if (overlay.itemSelector) {
                try {
                    const first = document.querySelector(overlay.itemSelector);
                    if (first) scope = first;
                } catch (error) {
                    scope = null;
                }
            }
            if (!scope) {
                overlay.active = false;
                cleanupOverlayDom();
                return { ok: false, error: 'scope_not_found' };
            }
            overlay.scope = scope;
        }

        // 事件绑定（捕获阶段）
        addListener(document, 'mousemove', onHoverMove, true);
        addListener(document, 'click', onPickClick, true);
        addListener(document, 'keydown', onKeyDown, true);
        addListener(window, 'scroll', onViewportChange, true);
        addListener(window, 'resize', onViewportChange, true);

        // list 模式：初始隐藏条目标签/列表标签，等待悬停推断
        if (mode === 'list' && overlay.itemLabel) overlay.itemLabel.hidden = true;
        if (mode === 'list' && overlay.listLabel) overlay.listLabel.hidden = true;

        return { ok: true };
    }

    function cleanupOverlayDom() {
        for (const { target, type, handler, options } of overlay.listeners) {
            target.removeEventListener(type, handler, options);
        }
        overlay.listeners = [];

        if (overlay.root && overlay.root.parentElement) {
            overlay.root.remove();
        }
        overlay.root = null;
        overlay.banner = null;
        overlay.bannerText = null;
        overlay.bannerLegend = null;
        overlay.bannerSelector = null;
        overlay.highlight = null;
        overlay.listOutline = null;
        overlay.itemLabel = null;
        overlay.listLabel = null;
        overlay.hoverElement = null;
        overlay.pendingMouseEvent = null;
        overlay.rafPending = false;
        // 清空 list 模式候选状态
        overlay.listCandidates = [];
        overlay.listIndex = -1;
        overlay.listCandidate = null;
        overlay.rawTarget = null;
    }

    function stopPick() {
        overlay.active = false;
        overlay.mode = null;
        overlay.fieldKey = null;
        overlay.itemSelector = null;
        overlay.scope = null;
        cleanupOverlayDom();
    }

    // ===== AI 辅助：页面结构采集 =====

    /**
     * 子孙结构采样：遍历首个匹配元素的子孙（≤30 个）记录结构特征。
     * 默认不发文本正文，仅 sendSamples===true 时附 text_sample（≤60 字符）。
     * @param {Element} first 首个匹配元素
     * @param {boolean} sendSamples
     * @returns {Array<{tag,className,attrs,text_len,text_sample?}>}
     */
    function sampleDescendants(first, sendSamples) {
        const descendants = first.querySelectorAll('*');
        const limit = Math.min(descendants.length, 30);
        const sample = [];
        for (let i = 0; i < limit; i += 1) {
            const el = descendants[i];
            const attrs = {};
            for (const attr of Array.from(el.attributes)) {
                const name = attr.name.toLowerCase();
                if (name === 'href') {
                    attrs.href = truncate(toAbsoluteUrl(attr.value), 120);
                } else if (name === 'datetime' || name === 'src' || name.startsWith('data-')) {
                    attrs[name] = truncate(attr.value, 120);
                }
            }
            const entry = {
                tag: el.tagName.toLowerCase(),
                className: truncate(typeof el.className === 'string' ? el.className : '', 120),
                attrs,
                text_len: (el.textContent || '').trim().length
            };
            if (sendSamples) {
                entry.text_sample = normalizeWhitespace(el.textContent).slice(0, 60);
            }
            sample.push(entry);
        }
        return sample;
    }

    /**
     * 采集当前页面结构供 AI 生成抓取规则：复用 analyzeCandidates 的候选
     * 检测与 buildCandidateResult 的 selector 产出，不另写启发式。
     * opts.currentItemSelector（侧边栏表单当前值）命中 ≥2 时构造候选置于
     * 列表首位；analyze 候选只收 itemSelector 实测命中 ≥2 的（单命中/无命中
     * 的候选对列表抽取无意义，直接丢弃，不回退 listSelector）。
     * detail 采样尽力而为：同源 fetch 首选候选首个链接，只返回选择器与文本长度。
     * @param {Object} [opts] { sendSamples?, maxCandidates?, currentItemSelector? }
     * @returns {Promise<{ok:true,data:{url,title,candidates,detail?}} | {ok:false,error}>}
     */
    async function buildAiContext(opts) {
        const options = opts && typeof opts === 'object' ? opts : {};
        const maxCandidates = Number.isFinite(options.maxCandidates) && options.maxCandidates > 0
            ? Math.floor(options.maxCandidates)
            : 5;
        const sendSamples = options.sendSamples === true;

        const analyzed = analyzeCandidates().slice(0, maxCandidates);
        const selectorCache = new Map();

        // 只收命中 ≥2 的候选（单命中多为带 :nth-of-type 的全局唯一路径，
        // 对列表抽取无意义）。selector 一律取 buildCandidateResult 的 itemSelector
        // （已实测命中 ≥2 的列表项选择器），count 与该选择器命中数同源；
        // 不再回退 listSelector（容器选择器命中数恒为 1，会误导 AI 照抄）。
        const dataCandidates = [];
        const seenSelectors = new Set();

        // 侧边栏当前 item selector 优先：构造候选置于首位
        const currentItemSelector = typeof options.currentItemSelector === 'string'
            ? options.currentItemSelector.trim()
            : '';
        if (currentItemSelector) {
            const currentHits = countSelector(currentItemSelector, selectorCache);
            if (currentHits >= 2 && !seenSelectors.has(currentItemSelector)) {
                seenSelectors.add(currentItemSelector);
                let first = null;
                try {
                    first = document.querySelector(currentItemSelector);
                } catch (error) {
                    first = null;
                }
                if (first) {
                    dataCandidates.push({
                        selector: currentItemSelector,
                        count: currentHits,
                        sample: sampleDescendants(first, sendSamples),
                        fields: suggestFields(first)
                    });
                }
            }
        }

        for (const candidate of analyzed) {
            const result = buildCandidateResult(candidate);
            // itemSelector 为空 = 无命中 ≥2 的列表项选择器：该候选不进入候选列表
            if (!result.itemSelector) continue;
            if (seenSelectors.has(result.itemSelector)) continue;

            const hits = countSelector(result.itemSelector, selectorCache);
            if (hits < 2) continue; // 非法选择器命中数 -1，同样跳过
            seenSelectors.add(result.itemSelector);

            let first = null;
            try {
                first = document.querySelector(result.itemSelector);
            } catch (error) {
                continue;
            }
            if (!first) continue;

            dataCandidates.push({
                selector: result.itemSelector,
                count: hits,
                sample: sampleDescendants(first, sendSamples),
                // 分析器已有的字段建议（相对 item 的 selector），AI 可直接复用；
                // suggestFields 仅写入非空 selector，无需再过滤空串。
                fields: result.fields || {}
            });

            if (dataCandidates.length >= maxCandidates) break;
        }

        if (dataCandidates.length === 0) {
            return { ok: false, error: { code: 'E_NO_CANDIDATES', message: '未检测到列表候选' } };
        }

        // detail 采样：尽力而为，失败不返回 detail、不影响整体结果
        let detail;
        try {
            detail = await buildDetailSample(dataCandidates[0]);
        } catch (error) {
            detail = undefined;
        }

        const data = {
            url: location.origin + location.pathname,
            title: document.title,
            candidates: dataCandidates
        };
        if (detail) data.detail = detail;
        return { ok: true, data };
    }

    /**
     * 子页字段推断：只返回选择器与文本长度，不返回正文。
     * @param {Document} doc DOMParser 解析出的子页文档
     */
    function inferDetailFields(doc) {
        const fields = {};
        const titleEl = doc.querySelector('h1');
        if (titleEl && normalizeWhitespace(titleEl.textContent)) {
            fields.title = 'h1';
        } else {
            const ogTitle = doc.querySelector('meta[property="og:title"]');
            if (ogTitle && normalizeWhitespace(ogTitle.getAttribute('content') || '')) {
                fields.title = 'meta[property="og:title"]';
            }
        }

        const contentSelectors = ['.TRS_Editor', '.pages_content', '.content', '#content', 'article', 'main'];
        let contentEl = null;
        for (const sel of contentSelectors) {
            const found = doc.querySelector(sel);
            if (found && normalizeWhitespace(found.textContent).length > 0) {
                contentEl = found;
                fields.content = sel;
                break;
            }
        }
        if (!contentEl) {
            // 兜底：文本长度最大的 div/section（>200 字），用简单 tag.class 选择器
            let best = null;
            let bestLen = 0;
            for (const el of doc.querySelectorAll('div, section')) {
                const len = normalizeWhitespace(el.textContent).length;
                if (len > 200 && len > bestLen) {
                    best = el;
                    bestLen = len;
                }
            }
            if (best) {
                const tag = best.tagName.toLowerCase();
                const cls = stableClassesOf(best);
                fields.content = tag + (cls.length ? '.' + cls.slice(0, 3).map(escapeCssIdentifier).join('.') : '');
            }
        }

        const dateSelectors = ['[datetime]', '.date', '.time', '.publish-time', '.pages-date', '.pages_date', 'meta[name="pubdate"]'];
        for (const sel of dateSelectors) {
            const found = doc.querySelector(sel);
            if (found) {
                const value = sel === 'meta[name="pubdate"]'
                    ? normalizeWhitespace(found.getAttribute('content') || '')
                    : normalizeWhitespace(found.textContent);
                if (value) {
                    fields.published_at = sel;
                    break;
                }
            }
        }

        // 发布源（如 gov.cn「来源： 新华社」）：优先直接子选择器，其次后代/常见类名
        const sourceSelectors = ['.pages-date > span.font', '.pages-date span.font', '.pages_source', '.source'];
        let sourceEl = null;
        for (const sel of sourceSelectors) {
            const found = doc.querySelector(sel);
            if (found && normalizeWhitespace(found.textContent)) {
                sourceEl = found;
                fields.source = sel;
                break;
            }
        }

        return { fields, contentEl, sourceEl };
    }

    /**
     * 从首选候选构造 detail 采样：取 fields.link 或首个 item 的 a[href]，
     * 仅同源 fetch（AbortSignal.timeout 8000），失败/跨域/非 2xx 返回 undefined。
     * @param {{selector:string,fields:Object}} candidate
     */
    async function buildDetailSample(candidate) {
        if (!candidate || !candidate.selector) return undefined;
        let items = [];
        try {
            items = Array.from(document.querySelectorAll(candidate.selector));
        } catch (error) {
            return undefined;
        }
        if (items.length === 0) return undefined;

        let link = '';
        const fields = candidate.fields && typeof candidate.fields === 'object' ? candidate.fields : {};
        if (fields.link && typeof fields.link === 'string') {
            try {
                const linkEl = items[0].querySelector(fields.link);
                if (linkEl) {
                    const href = linkEl.tagName === 'A'
                        ? linkEl.getAttribute('href')
                        : (linkEl.querySelector('a[href]') ? linkEl.querySelector('a[href]').getAttribute('href') : '');
                    if (href) link = toAbsoluteUrl(href);
                }
            } catch (error) {
                link = '';
            }
        }
        if (!link) {
            try {
                const anchor = items[0].querySelector('a[href]');
                if (anchor) link = toAbsoluteUrl(anchor.getAttribute('href') || '');
            } catch (error) {
                link = '';
            }
        }
        if (!link) return undefined;

        // 跨源子页也抓（经 background 代理）：同源走页面 fetch，失败回退代理
        const fetched = await fetchChildHtml(link);
        if (!fetched.ok) return undefined;
        const doc = new DOMParser().parseFromString(fetched.html, 'text/html');
        const { fields: detailFields, contentEl, sourceEl } = inferDetailFields(doc);
        const sample = {
            title_len: 0,
            content_len: 0,
            date_len: 0
        };
        if (sourceEl) sample.source_len = normalizeWhitespace(sourceEl.textContent).length;
        const titleEl = doc.querySelector(detailFields.title === 'meta[property="og:title"]'
            ? 'meta[property="og:title"]' : (detailFields.title || ''));
        if (titleEl) {
            sample.title_len = detailFields.title === 'meta[property="og:title"]'
                ? normalizeWhitespace(titleEl.getAttribute('content') || '').length
                : normalizeWhitespace(titleEl.textContent).length;
        }
        if (contentEl) sample.content_len = normalizeWhitespace(contentEl.textContent).length;
        if (detailFields.published_at) {
            const dateEl = doc.querySelector(detailFields.published_at);
            if (dateEl) {
                sample.date_len = detailFields.published_at === 'meta[name="pubdate"]'
                    ? normalizeWhitespace(dateEl.getAttribute('content') || '').length
                    : normalizeWhitespace(dateEl.textContent).length;
            }
        }
        return {
            url: link,
            title: truncate(normalizeWhitespace(doc.title || '')),
            fields: detailFields,
            sample
        };
    }

    // ===== 子页试爬（testCrawl） =====

    /**
     * 真实试爬：优先用调用方下发的 records（面板已渲染的列表记录，深拷贝浅结构）；
     * records 为空时回退 runPreview 重抓列表（≤5 条）。再取前 limit||3 条，
     * 每条找链接（record.link 优先，否则套 links[0].selector），depth>0 且
     * method 为 'browser'（旧浏览器抓取方式，测试抓取不支持）时跳过子页抓取：
     * 同源 fetch（AbortSignal.timeout 8000）失败回退
     * background 代理，跨源直接走代理；DOMParser 解析后按 links[0].child_fields
     * 用 extractToken 抽值（@href 按重定向后的 finalUrl 绝对化）。
     * requests/playwright 均按同源/代理抓取处理（playwright 不再被当作不支持跳过）。
     * 单条失败只写 error 字段，不中断其它条；每条记录（含无链接空壳与失败项）
     * 都产出对应 entry，不做静默过滤。
     * error 取值：http_<status> | bad_url | E_CONFIG | E_PERMISSION | E_TIMEOUT |
     *            E_NETWORK | E_HTTP | E_EMPTY（后两者经代理返回）
     * @param {{itemSelector:string,attr:Object,filters?:string[],links?:Array,depth?:number,limit?:number,records?:Array}} request
     * @returns {Promise<{ok:true,data:{records:Array}} | {ok:false,error:{code:string}}>}
     */
    async function runTestCrawl(request) {
        const req = request || {};
        const itemSelector = req.itemSelector;
        if (!itemSelector || typeof itemSelector !== 'string') {
            return { ok: false, error: { code: 'E_TEST_CONFIG' } };
        }

        const limit = Number.isFinite(req.limit) && req.limit > 0 ? Math.floor(req.limit) : 3;

        // 单一数据源分支：调用方下发非空 records（面板已渲染列表）时直接使用，
        // 不再重抓列表；为空时保持旧行为（内部 runPreview 重抓，兼容 source-ai.js）。
        let sourceRecords;
        if (Array.isArray(req.records) && req.records.length > 0) {
            sourceRecords = req.records;
        } else {
            const preview = runPreview({ itemSelector, attr: req.attr, filters: req.filters });
            if (!preview || !preview.ok) {
                return { ok: false, error: { code: 'E_TEST_CONFIG' } };
            }
            sourceRecords = preview.records;
        }
        const records = sourceRecords.slice(0, Math.min(limit, MAX_PREVIEW_RECORDS));
        const depth = Number.isFinite(req.depth) ? Math.floor(req.depth) : 0;
        const links = Array.isArray(req.links) ? req.links : [];
        const linkSpec = links.length > 0 && links[0] && typeof links[0] === 'object' ? links[0] : null;

        const results = [];
        for (let index = 0; index < records.length; index += 1) {
            const record = records[index];
            const entry = { link: '', list: record, detail: null };

            // 找链接：record.link 优先，否则当前 item DOM 上套 links[0].selector。
            // 复用下发 records 时按下标在当前 DOM 定位列表项；下标越界（页面状态
            // 变化）则退化为空链接，由下方分支产出空壳/失败条目，不丢记录。
            let link = '';
            if (record && typeof record.link === 'string' && record.link.trim()) {
                link = toAbsoluteUrl(record.link.trim());
            } else if (linkSpec && typeof linkSpec.selector === 'string') {
                try {
                    const items = Array.from(document.querySelectorAll(itemSelector));
                    const item = index < items.length ? items[index] : null;
                    if (item) {
                        const target = item.querySelector(linkSpec.selector);
                        if (target) {
                            const anchor = target.tagName === 'A' ? target : target.querySelector('a[href]');
                            if (anchor) {
                                const href = anchor.getAttribute('href');
                                if (href) link = toAbsoluteUrl(href);
                            }
                        }
                    }
                } catch (error) {
                    link = '';
                }
            }
            entry.link = link;

            // method 'browser' 为旧浏览器抓取方式（测试抓取不支持，跳过子页）；
            // 旧快照兼容：'browser' 仍跳过；'playwright' 等其余值按同源/代理抓取
            if (depth <= 0 || !linkSpec || linkSpec.method === 'browser') {
                results.push(entry);
                continue;
            }
            if (!link) {
                // 有链接规则但记录无可用链接：产出条目并由面板渲染失败提示，
                // 不静默丢弃（任务 3：失败条目必须可见）。
                entry.error = 'no_link';
                results.push(entry);
                continue;
            }

            // 同源走页面 fetch，跨源（如列表页与子页不同域名）走 background 代理。
            // 代理失败时 E_PERMISSION 映射为 need_permission（UI 据此提示重新授权）
            const fetched = await fetchChildHtml(link);
            if (!fetched.ok) {
                entry.error = fetched.error === 'E_PERMISSION' ? 'need_permission' : fetched.error;
                results.push(entry);
                continue;
            }
            const doc = new DOMParser().parseFromString(fetched.html, 'text/html');
            const childFields = linkSpec.child_fields && typeof linkSpec.child_fields === 'object'
                ? linkSpec.child_fields
                : {};
            entry.detail = extractChildFields(doc, childFields, fetched.base);
            results.push(entry);
        }

        return { ok: true, data: { records: results } };
    }

    // ===== Agent 工具（source-agent-tools 接入）=====
    // 依赖 source-agent-tools.js 先行加载（manifest 顺序保证）：window.NWSSourceAgentTools。
    function agentTools() {
        return window.NWSSourceAgentTools || null;
    }

    /** agent 命令统一错误包装（与既有命令 { ok:false, error:{code,message} } 结构一致） */
    function agentError(code, error) {
        return { ok: false, error: { code, message: String((error && error.message) || error) } };
    }

    // 详情页采样短期缓存：Map<sampleSetId, Array<{url, doc}>>。只存解析后的
    // Document，不回传给 panel；agentDispose 或过期清理删除。
    const agentSampleCache = new Map();
    let agentSampleSeq = 0;
    const AGENT_SAMPLE_TTL_MS = 10 * 60 * 1000;

    function cleanupAgentSamples() {
        const now = Date.now();
        for (const [id, entry] of agentSampleCache) {
            if (!entry || now - entry.createdAt > AGENT_SAMPLE_TTL_MS) agentSampleCache.delete(id);
        }
    }

    /**
     * 抓取子页并推断字段：复用 fetchChildHtml（同源 fetch、跨源走 background
     * 代理）+ DOMParser + NWSSourceAgentTools.inferDetailFields。
     * 成功页存缓存（供 agentValidateDetails 使用），返回的 page 不携带 doc。
     * @returns {Promise<{pages:Array, failures:Array}>}
     */
    async function fetchAgentDetailPages(urls) {
        const tools = agentTools();
        const pages = [];
        const failures = [];
        if (!tools) {
            return { pages, failures: [{ url: '', code: 'E_UNAVAILABLE', message: 'NWSSourceAgentTools 未加载' }] };
        }
        cleanupAgentSamples();
        for (const raw of urls) {
            if (typeof raw !== 'string' || !raw.trim()) continue;
            const url = raw.trim();
            const fetched = await fetchChildHtml(url);
            if (!fetched.ok) {
                failures.push({ url: url, code: String(fetched.error || 'E_NETWORK'), message: '' });
                continue;
            }
            let doc;
            try {
                doc = new DOMParser().parseFromString(fetched.html, 'text/html');
            } catch (error) {
                failures.push({ url: url, code: 'E_PARSE', message: String((error && error.message) || error) });
                continue;
            }
            const inferred = tools.inferDetailFields(doc, fetched.base);
            pages.push({ url: inferred.url || url, title: inferred.title, doc: doc });
        }
        return { pages, failures };
    }

    function agentFetchDetails(request) {
        const opts = request && request.opts && typeof request.opts === 'object' ? request.opts : {};
        const urls = Array.isArray(opts.urls) ? opts.urls.filter((u) => typeof u === 'string' && u.trim()) : [];
        const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : 3;
        if (urls.length === 0) {
            return Promise.resolve({ ok: false, sampleSetId: null, pages: [], failures: [], origins: [] });
        }
        const picked = urls.slice(0, Math.min(limit, urls.length));
        return fetchAgentDetailPages(picked).then(({ pages, failures }) => {
            // 缓存只存 {url, doc}；回传 panel 的 pages 不带 doc
            const sampleSetId = 's_' + (++agentSampleSeq) + '_' + Date.now();
            agentSampleCache.set(sampleSetId, {
                createdAt: Date.now(),
                pages: pages.map((p) => ({ url: p.url, doc: p.doc }))
            });
            const origins = [];
            for (const url of picked) {
                let origin = '';
                try {
                    origin = new URL(url).origin;
                } catch (error) {
                    origin = '';
                }
                if (origin && !origins.includes(origin)) origins.push(origin);
            }
            const outPages = pages.map((p) => ({
                url: p.url,
                title: p.title,
                field_candidates: agentTools().inferDetailFields(p.doc, p.url).field_candidates
            }));
            // 权限失败且成功页 <2：明确报 E_PERMISSION（含需授权的 origins）
            const hasPermissionFailure = failures.some((f) => f.code === 'E_PERMISSION');
            if (outPages.length < 2 && hasPermissionFailure) {
                return {
                    ok: false,
                    sampleSetId: null,
                    pages: outPages,
                    failures,
                    origins,
                    error: { code: 'E_PERMISSION', origins }
                };
            }
            return { ok: outPages.length > 0, sampleSetId, pages: outPages, failures, origins };
        });
    }

    // ===== 消息分发 =====
    function handle(request, sender) {
        const command = request && request.command;
        switch (command) {
            case 'analyze': {
                const candidates = analyzeCandidates();
                const candidateResults = candidates.map((candidate) => buildCandidateResult(candidate));
                const page = getPageInfo();
                const tags = collectPageTags(candidates);
                return {
                    ok: true,
                    page,
                    candidates: candidateResults,
                    tags,
                    suggestions: {
                        name: suggestSourceName(page),
                        archetype: suggestArchetype(page),
                        kind: suggestKind(page)
                    }
                };
            }
            case 'start':
                return startPick(request);
            case 'stop':
                stopPick();
                return { ok: true };
            case 'preview':
                return runPreview(request);
            case 'getPage':
                return { ok: true, page: getPageInfo() };
            case 'aiContext': {
                // 异步：detail 采样需 fetch 子页；同步抛错仍走 E_CONTEXT
                let task;
                try {
                    task = buildAiContext(request.opts);
                } catch (error) {
                    return { ok: false, error: { code: 'E_CONTEXT', message: String((error && error.message) || error) } };
                }
                return Promise.resolve(task).catch((error) => (
                    { ok: false, error: { code: 'E_CONTEXT', message: String((error && error.message) || error) } }
                ));
            }
            case 'testCrawl':
                return Promise.resolve(runTestCrawl(request)).catch((error) => (
                    { ok: false, error: { code: 'E_TEST_CONFIG', message: String((error && error.message) || error) } }
                ));
            // ===== Agent 工具命令（source-agent-tools 接入）=====
            case 'agentPing':
                return { ok: true, url: location.href, title: document.title };
            case 'agentDiscover': {
                const tools = agentTools();
                if (!tools) return { ok: false, error: { code: 'E_UNAVAILABLE', message: 'NWSSourceAgentTools 未加载' } };
                const opts = request && request.opts && typeof request.opts === 'object' ? request.opts : {};
                return Promise.resolve().then(() => tools.discover(document, opts)).catch((error) => agentError('E_DISCOVER', error));
            }
            case 'agentValidateList': {
                const tools = agentTools();
                if (!tools) return { ok: false, error: { code: 'E_UNAVAILABLE', message: 'NWSSourceAgentTools 未加载' } };
                const opts = request && request.opts && typeof request.opts === 'object' ? request.opts : {};
                return Promise.resolve().then(() => tools.validateList(document, opts.plan)).catch((error) => agentError('E_VALIDATE_LIST', error));
            }
            case 'agentFetchDetails':
                return Promise.resolve(agentFetchDetails(request)).catch((error) => (
                    { ok: false, sampleSetId: null, pages: [], failures: [], origins: [], error: agentError('E_FETCH_DETAILS', error).error }
                ));
            case 'agentValidateDetails': {
                const tools = agentTools();
                if (!tools) return { ok: false, error: { code: 'E_UNAVAILABLE', message: 'NWSSourceAgentTools 未加载' } };
                const opts = request && request.opts && typeof request.opts === 'object' ? request.opts : {};
                const entry = agentSampleCache.get(opts.sampleSetId);
                if (!entry || !Array.isArray(entry.pages) || entry.pages.length === 0) {
                    return { ok: false, errors: ['sample set expired'], metrics: {} };
                }
                return Promise.resolve().then(() => tools.validateDetails(entry.pages, opts.childFields)).catch((error) => (
                    { ok: false, errors: [String((error && error.message) || error)], metrics: {} }
                ));
            }
            case 'agentDispose': {
                const opts = request && request.opts && typeof request.opts === 'object' ? request.opts : {};
                agentSampleCache.delete(opts.sampleSetId);
                return { ok: true };
            }
            default:
                return { ok: false, error: 'unsupported_command' };
        }
    }

    // ===== 注册模块（不新增 window 全局，不注册 runtime listener） =====
    if (window.NWSModules && typeof window.NWSModules.register === 'function') {
        window.NWSModules.register('sourcePicker', { handle });
    }
})();