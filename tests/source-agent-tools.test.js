'use strict';

// source-agent-tools 契约测试（TDD 红灯阶段）：
// 用 jsdom 加载 fixtures，驱动 js/app/content/source-agent-tools.js 的纯函数契约。
// 模块不存在时本文件按预期失败。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { JSDOM } = require('jsdom');

const TOOLS_PATH = path.resolve(__dirname, '..', 'js', 'app', 'content', 'source-agent-tools.js');
const tools = require(TOOLS_PATH);

const FIXTURE_DIR = path.join(__dirname, 'fixtures');

function loadDom(filename, url) {
    const html = fs.readFileSync(path.join(FIXTURE_DIR, filename), 'utf8');
    const dom = new JSDOM(html, { url: url });
    return dom.window.document;
}

function originOf(url) {
    try { return new URL(url).origin; } catch (e) { return null; }
}

// 契约：模块导出函数
test('模块导出契约：discover/validateList/inferDetailFields/validateDetails/extractFieldValue', () => {
    ['discover', 'validateList', 'inferDetailFields', 'validateDetails', 'extractFieldValue'].forEach((name) => {
        assert.equal(typeof tools[name], 'function', 'tools.' + name + ' 应为函数');
    });
});

// ---------- 人民网列表 ----------

const PEOPLE_LIST_URL = 'http://www.people.com.cn/GB/59476/index.html';

test('people-list：discover 返回非空候选，存在覆盖 #ta_1 td.p6 > li 的候选', () => {
    const doc = loadDom('people-list.html', PEOPLE_LIST_URL);
    const r = tools.discover(doc, { currentItemSelector: null, maxCandidates: 8 });

    assert.equal(r.ok, true, 'discover 应成功');
    assert.ok(r.page && typeof r.page.url === 'string', 'page.url 应为字符串');
    assert.ok(Array.isArray(r.candidates), 'candidates 应为数组');
    assert.ok(r.candidates.length >= 1, 'candidates 应非空，实际：' + (r.candidates && r.candidates.length));

    // 至少一个候选命中 >=4 项且 sample 标题非空
    const matched = r.candidates.some((c) => {
        let count = 0;
        try { count = doc.querySelectorAll(c.selector).length; } catch (e) { count = 0; }
        if (count < 4) return false;
        return Array.isArray(c.sample) && c.sample.length >= 1 && c.sample.some((s) => s && s.title && String(s.title).trim().length > 0);
    });
    assert.ok(matched, '应存在命中 >=4 且 sample 标题非空的候选');

    // 候选 fields 契约：title 用 @text，link 用 @href，css 为相对 item 的锚点 selector
    const withFields = r.candidates.find((c) => {
        let count = 0;
        try { count = doc.querySelectorAll(c.selector).length; } catch (e) { count = 0; }
        return count >= 4;
    });
    assert.ok(withFields.fields, '候选应含 fields');
    assert.ok(withFields.fields.title, 'fields.title 应存在');
    assert.equal(withFields.fields.title.value, '@text', 'fields.title.value 应为 @text');
    assert.ok(withFields.fields.link, 'fields.link 应存在');
    assert.equal(withFields.fields.link.value, '@href', 'fields.link.value 应为 @href');
    assert.equal(typeof withFields.fields.title.css, 'string', 'fields.title.css 应为字符串');
    assert.ok(withFields.fields.title.css.length > 0, 'fields.title.css 应非空');
});

test('people-list：linkPatterns 包含 /n1/ 或 /n2/ 文章路径模式', () => {
    const doc = loadDom('people-list.html', PEOPLE_LIST_URL);
    const r = tools.discover(doc, { maxCandidates: 8 });

    assert.ok(Array.isArray(r.linkPatterns), 'linkPatterns 应为数组');
    const hasArticlePattern = r.linkPatterns.some((p) => {
        const pattern = String(p.pattern || '');
        return pattern.includes('/n1/') || pattern.includes('/n2/') || pattern.includes('/n1') || pattern.includes('/n2');
    });
    assert.ok(hasArticlePattern, 'linkPatterns 应包含 /n1/ 或 /n2/ 模式，实际：' + JSON.stringify(r.linkPatterns));
});

test('people-list：validateList 对选中候选 plan 校验通过，子域 >=3，过滤频道页/版权/导航', () => {
    const doc = loadDom('people-list.html', PEOPLE_LIST_URL);
    const plan = {
        item_selector: '#ta_1 td.p6 > li',
        fields: {
            title: { css: 'a', value: '@text' },
            link: { css: 'a', value: '@href' }
        },
        links: [{ selector: 'a', method: 'requests', filters: [] }]
    };
    const r = tools.validateList(doc, plan);

    assert.equal(r.ok, true, 'validateList 应通过，errors：' + JSON.stringify(r.errors));
    assert.ok(r.metrics, '应返回 metrics');
    assert.ok(r.metrics.count >= 2, 'count 应 >=2');
    assert.ok(r.metrics.titleCoverage >= 0.6, 'titleCoverage 应 >=0.6，实际：' + r.metrics.titleCoverage);
    assert.ok(r.metrics.linkCoverage >= 0.6, 'linkCoverage 应 >=0.6，实际：' + r.metrics.linkCoverage);
    assert.ok(r.metrics.uniqueLinks >= 4, 'uniqueLinks 应 >=4，实际：' + r.metrics.uniqueLinks);

    assert.ok(Array.isArray(r.childUrls), 'childUrls 应为数组');
    assert.ok(r.childUrls.length >= 4, 'childUrls 应 >=4（截断前），实际：' + r.childUrls.length);

    // 至少 3 个不同 origin（politics/opinion/ent/finance 中）
    const origins = new Set(r.childUrls.map(originOf).filter(Boolean));
    const targetOrigins = ['https://politics.people.com.cn', 'http://politics.people.com.cn',
        'https://opinion.people.com.cn', 'http://opinion.people.com.cn',
        'https://ent.people.com.cn', 'http://ent.people.com.cn',
        'https://finance.people.com.cn', 'http://finance.people.com.cn'];
    const covered = Array.from(origins).filter((o) => targetOrigins.includes(o));
    assert.ok(covered.length >= 3, 'childUrls 应覆盖至少 3 个不同子域 origin，实际：' + JSON.stringify(Array.from(origins)));

    // 不包含频道页 /GB/.../index.html
    r.childUrls.forEach((u) => {
        assert.ok(!/\/GB\/\d+\/index\.html/i.test(u), 'childUrls 不应包含频道页：' + u);
    });
    // 不包含版权/导航/关于我们链接
    r.childUrls.forEach((u) => {
        assert.ok(!/contact|copyright|关于我们|联系我们/i.test(u), 'childUrls 不应包含导航/版权链接：' + u);
    });
    // 双锚点特殊项应抽到文章链接而非频道页
    const special = r.childUrls.find((u) => /40550201/.test(u));
    assert.ok(special, '双锚点特殊项的文章链接应被抽取：' + JSON.stringify(r.childUrls));
    assert.ok(!r.childUrls.some((u) => /\/GB\/415360\/index\.html/.test(u)), '不应包含频道页 415360');
});

test('people-list：传入 currentItemSelector 时该候选置首', () => {
    const doc = loadDom('people-list.html', PEOPLE_LIST_URL);
    const r = tools.discover(doc, { currentItemSelector: 'ul.junk > li', maxCandidates: 8 });
    assert.equal(r.ok, true, 'discover 应成功');
    assert.ok(r.candidates.length >= 1, 'candidates 应非空');
    assert.equal(r.candidates[0].selector, 'ul.junk > li', 'currentItemSelector 候选应置首');
});

// ---------- 人民网子页 ----------

const DETAIL_URLS = {
    politics: 'http://politics.people.com.cn/n1/2026/1216/c1004-40560101.html',
    ent: 'http://ent.people.com.cn/n1/2026/1216/c1012-40560103.html',
    finance: 'https://finance.people.com.cn/n1/2026/1215/c1004-40560104.html'
};

test('people 子页：inferDetailFields 返回 title/content/published_at 候选，#rm_txt_zw 排在泛化容器之前', () => {
    for (const [key, url] of Object.entries(DETAIL_URLS)) {
        const doc = loadDom('people-detail-' + key + '.html', url);
        const r = tools.inferDetailFields(doc, url);

        assert.ok(r, key + '：inferDetailFields 应返回结果');
        assert.equal(r.url, url, key + '：url 应回传');
        assert.ok(r.title && String(r.title).trim().length > 0, key + '：title 应非空');
        assert.ok(r.field_candidates, key + '：field_candidates 应存在');
        assert.ok(Array.isArray(r.field_candidates.title) && r.field_candidates.title.length >= 1, key + '：应有 title 候选');
        assert.ok(Array.isArray(r.field_candidates.content) && r.field_candidates.content.length >= 1, key + '：应有 content 候选');
        assert.ok(Array.isArray(r.field_candidates.published_at) && r.field_candidates.published_at.length >= 1, key + '：应有 published_at 候选');

        // content 候选包含 #rm_txt_zw 且排在泛化容器（div.main 等）之前
        const contentCandidates = r.field_candidates.content;
        const zwIndex = contentCandidates.findIndex((c) => String(c.selector || '').includes('rm_txt_zw'));
        assert.ok(zwIndex >= 0, key + '：content 候选应包含 #rm_txt_zw，实际：' + JSON.stringify(contentCandidates.map((c) => c.selector)));
        const genericIndex = contentCandidates.findIndex((c) => {
            const sel = String(c.selector || '');
            return /div\.main|\.article\b|div\s/.test(sel) && !sel.includes('rm_txt_zw');
        });
        if (genericIndex >= 0) {
            assert.ok(zwIndex < genericIndex, key + '：#rm_txt_zw 应排在泛化容器之前（zw=' + zwIndex + ', generic=' + genericIndex + '）');
        }

        // published_at 候选含 #newstime
        const hasNewstime = r.field_candidates.published_at.some((c) => String(c.selector || '').includes('newstime'));
        assert.ok(hasNewstime, key + '：published_at 候选应含 #newstime，实际：' + JSON.stringify(r.field_candidates.published_at.map((c) => c.selector)));

        // 每个候选必须能在该 doc 上 querySelector 命中且文本非空
        for (const group of ['title', 'content', 'published_at']) {
            r.field_candidates[group].forEach((c) => {
                let el = null;
                try { el = doc.querySelector(c.selector); } catch (e) { el = null; }
                assert.ok(el, key + '：候选 ' + group + ' ' + c.selector + ' 应能命中');
                const text = (el.textContent || '').trim();
                assert.ok(text.length > 0, key + '：候选 ' + group + ' ' + c.selector + ' 文本应非空');
            });
        }
    }
});

test('people 子页：validateDetails 跨 3 页 ok=true，coverage=1，content avgLength>=50', () => {
    const childFields = {
        title: { css: 'h1', value: '@text' },
        content: { css: '#rm_txt_zw', value: '@text' },
        published_at: { css: '#newstime', value: '@datetime' }
    };
    const pages = Object.entries(DETAIL_URLS).map(([key, url]) => ({
        url: url,
        doc: loadDom('people-detail-' + key + '.html', url)
    }));

    const r = tools.validateDetails(pages, childFields);

    assert.equal(r.ok, true, 'validateDetails 应通过，errors：' + JSON.stringify(r.errors));
    assert.ok(r.metrics, '应返回 metrics');
    assert.equal(r.metrics.title.coverage, 1, 'title coverage 应为 1');
    assert.equal(r.metrics.content.coverage, 1, 'content coverage 应为 1');
    assert.ok(r.metrics.content.avgLength >= 50, 'content avgLength 应 >=50，实际：' + r.metrics.content.avgLength);
    if (r.metrics.published_at) {
        assert.ok(r.metrics.published_at.coverage >= 0.5, 'published_at coverage 应 >=0.5，实际：' + r.metrics.published_at.coverage);
    }
    assert.ok(Array.isArray(r.samples), 'samples 应为数组');
    assert.ok(Array.isArray(r.errors) && r.errors.length === 0, 'errors 应为空数组');
});

test('people 子页：非法选择器（nosuch 作为 title）应失败或记录错误', () => {
    const childFields = {
        title: { css: 'nosuch-element-xyz', value: '@text' },
        content: { css: '#rm_txt_zw', value: '@text' }
    };
    const pages = Object.entries(DETAIL_URLS).map(([key, url]) => ({
        url: url,
        doc: loadDom('people-detail-' + key + '.html', url)
    }));

    const r = tools.validateDetails(pages, childFields);
    assert.equal(r.ok, false, 'nosuch 选择器应导致失败');
    assert.ok(r.errors.length >= 1, '应记录错误，实际：' + JSON.stringify(r.errors));
});

test('people 子页：div.main 作为 content —— 至少断言不导致崩溃；若通过则 coverage 为真', () => {
    const childFields = {
        title: { css: 'h1', value: '@text' },
        content: { css: 'div.main', value: '@text' }
    };
    const pages = Object.entries(DETAIL_URLS).map(([key, url]) => ({
        url: url,
        doc: loadDom('people-detail-' + key + '.html', url)
    }));

    const r = tools.validateDetails(pages, childFields);
    // 契约允许两种实现：div.main 通过 coverage（长度极大）或记入 errors。
    // 这里只断言结构合法，不约束 ok 真假（避免过度约束）。
    assert.equal(typeof r.ok, 'boolean', '应返回 boolean ok');
    assert.ok(Array.isArray(r.errors), 'errors 应为数组');
    assert.ok(r.metrics, '应返回 metrics');
});

// ---------- 通用 ul > li fixture（证明无站点硬编码） ----------

const GENERIC_LIST_URL = 'https://example.com/list/';
const GENERIC_DETAIL_URL = 'https://example.com/article/1001.html';

test('generic-list：discover 返回候选，覆盖 ul.list > li', () => {
    const doc = loadDom('generic-list.html', GENERIC_LIST_URL);
    const r = tools.discover(doc, { maxCandidates: 8 });

    assert.equal(r.ok, true, 'discover 应成功');
    assert.ok(r.candidates.length >= 1, 'candidates 应非空');
    const matched = r.candidates.some((c) => {
        let count = 0;
        try { count = doc.querySelectorAll(c.selector).length; } catch (e) { count = 0; }
        return count >= 4;
    });
    assert.ok(matched, '应存在命中 >=4 的候选（ul.list > li 或其等价）');
});

test('generic-list：validateList 通过，childUrls 为绝对 URL 且去重', () => {
    const doc = loadDom('generic-list.html', GENERIC_LIST_URL);
    const plan = {
        item_selector: 'ul.list > li',
        fields: {
            title: { css: 'a', value: '@text' },
            link: { css: 'a', value: '@href' }
        },
        links: [{ selector: 'a', method: 'requests', filters: [] }]
    };
    const r = tools.validateList(doc, plan);

    assert.equal(r.ok, true, 'validateList 应通过，errors：' + JSON.stringify(r.errors));
    assert.ok(r.metrics.uniqueLinks >= 4, 'uniqueLinks 应 >=4，实际：' + r.metrics.uniqueLinks);
    r.childUrls.forEach((u) => {
        assert.ok(/^https?:\/\//.test(u), 'childUrls 应为绝对 http/https URL：' + u);
        assert.ok(!u.includes('#'), 'childUrls 不应含 hash：' + u);
    });
    const set = new Set(r.childUrls);
    assert.equal(set.size, r.childUrls.length, 'childUrls 应去重');
    // 过滤 pagination/footer
    r.childUrls.forEach((u) => {
        assert.ok(!/page=|copyright|about/i.test(u), 'childUrls 不应包含分页/页脚链接：' + u);
    });
});

test('generic-detail：inferDetailFields 返回 title/content/published_at 候选', () => {
    const doc = loadDom('generic-detail.html', GENERIC_DETAIL_URL);
    const r = tools.inferDetailFields(doc, GENERIC_DETAIL_URL);

    assert.ok(r.title && String(r.title).trim().length > 0, 'title 应非空');
    assert.ok(r.field_candidates.title.length >= 1, '应有 title 候选');
    assert.ok(r.field_candidates.content.length >= 1, '应有 content 候选');
    assert.ok(r.field_candidates.published_at.length >= 1, '应有 published_at 候选');
    for (const group of ['title', 'content', 'published_at']) {
        r.field_candidates[group].forEach((c) => {
            let el = null;
            try { el = doc.querySelector(c.selector); } catch (e) { el = null; }
            assert.ok(el, group + ' 候选 ' + c.selector + ' 应能命中');
            assert.ok((el.textContent || '').trim().length > 0, group + ' 候选 ' + c.selector + ' 文本应非空');
        });
    }
});

test('generic-detail：validateDetails 用 article h1 / .article-content / .date 通过', () => {
    const childFields = {
        title: { css: 'article h1', value: '@text' },
        content: { css: '.article-content', value: '@text' },
        published_at: { css: '.date', value: '@datetime' }
    };
    const pages = [{ url: GENERIC_DETAIL_URL, doc: loadDom('generic-detail.html', GENERIC_DETAIL_URL) }];
    const r = tools.validateDetails(pages, childFields);

    assert.equal(r.ok, true, 'validateDetails 应通过，errors：' + JSON.stringify(r.errors));
    assert.equal(r.metrics.title.coverage, 1, 'title coverage 应为 1');
    assert.equal(r.metrics.content.coverage, 1, 'content coverage 应为 1');
    assert.ok(r.metrics.content.avgLength >= 50, 'content avgLength 应 >=50');
});

// ---------- 严格选择器契约（不放宽 child combinator） ----------

test('people-list：validateList 严格按传入 CSS 执行，错误选择器不得被放宽', () => {
    const doc = loadDom('people-list.html', PEOPLE_LIST_URL);

    // fixture 与真实人民网一致：<td class="p6"> 直接子 <li>，无中间 ul 包裹
    const items = doc.querySelectorAll('#ta_1 td.p6 > li');
    assert.ok(items.length >= 7, 'fixture 内 #ta_1 td.p6 > li 应命中 >=7 项，实际：' + items.length);

    // 错误选择器（中间 ul 包裹不存在）不得被放宽为后代匹配而通过
    const wrongPlan = {
        item_selector: '#ta_1 td.p6 > ul > li',
        fields: {
            title: { css: 'a', value: '@text' },
            link: { css: 'a', value: '@href' }
        },
        links: [{ selector: 'a', method: 'requests', filters: [] }]
    };
    const wrongResult = tools.validateList(doc, wrongPlan);
    assert.equal(wrongResult.ok, false, '错误选择器 > ul > li 应失败（不得放宽为空格重试）');
    assert.ok(wrongResult.errors.indexOf('item_selector_hits_lt_2') !== -1,
        'errors 应含 item_selector_hits_lt_2，实际：' + JSON.stringify(wrongResult.errors));
    assert.equal(wrongResult.metrics.count, 0, '放宽前命中应为 0，实际：' + wrongResult.metrics.count);
});

test('people-list：extractFieldValue 不放宽 child combinator，仅匹配传入 CSS', () => {
    const doc = loadDom('people-list.html', PEOPLE_LIST_URL);

    // 严格选择器命中：取第一个 li 的链接
    const strict = tools.extractFieldValue(doc, { css: '#ta_1 td.p6 > li a', value: '@href' });
    assert.equal(typeof strict, 'string', '严格选择器应命中并返回 @href');
    assert.ok(/^https?:\/\//.test(strict), '应返回绝对 URL：' + strict);

    // 错误选择器（中间 ul 包裹不存在）不得被放宽命中
    const wrong = tools.extractFieldValue(doc, { css: '#ta_1 td.p6 > ul > li a', value: '@href' });
    assert.equal(wrong, null, '> ul > li 错误选择器应返回 null（不得放宽重试）');
});

// ---------- extractFieldValue ----------

test('extractFieldValue：@text/@href/@datetime 抽取契约', () => {
    const detailDoc = loadDom('people-detail-politics.html', DETAIL_URLS.politics);
    const listDoc = loadDom('people-list.html', PEOPLE_LIST_URL);
    const h1 = detailDoc.querySelector('h1');
    const link = listDoc.querySelector('#ta_1 td.p6 > li a');
    const time = detailDoc.querySelector('#newstime');

    assert.equal(tools.extractFieldValue(detailDoc, { css: 'h1', value: '@text' }), (h1.textContent || '').trim(), '@text 应返回文本');
    const hrefVal = tools.extractFieldValue(listDoc, { css: '#ta_1 td.p6 > li a', value: '@href' });
    assert.equal(typeof hrefVal, 'string', '@href 应返回字符串');
    assert.ok(/^https?:\/\//.test(hrefVal), '@href 应返回绝对 URL：' + hrefVal);
    assert.ok(typeof tools.extractFieldValue(detailDoc, { css: '#newstime', value: '@datetime' }) === 'string', '@datetime 应返回字符串');
    assert.equal(tools.extractFieldValue(detailDoc, { css: 'nosuch-xyz', value: '@text' }), null, '缺失元素 @text 应返回 null');
    assert.equal(tools.extractFieldValue(detailDoc, { css: 'nosuch-xyz', value: '@href' }), null, '缺失元素 @href 应返回 null');
});