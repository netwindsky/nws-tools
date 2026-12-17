'use strict';

// source-agent-core 契约测试（TDD 红灯阶段）：
// 只测 js/app/panel/source-agent-core.js 的公开契约，用 fake deps 驱动，
// 不需要网络/浏览器。模块不存在时本文件按预期失败。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const CORE_PATH = path.resolve(__dirname, '..', 'js', 'app', 'panel', 'source-agent-core.js');
const core = require(CORE_PATH);

// ---------- fixture 构造 ----------

function makeDiscovery(overrides) {
    return Object.assign({
        ok: true,
        page: { url: 'https://example.com/list/', title: '示例列表' },
        candidates: [
            {
                id: 'c1',
                selector: '#ta_1 td.p6 > li',
                count: 6,
                sample: [
                    { title: '合成标题一', url: 'https://example.com/n1/a1.html' },
                    { title: '合成标题二', url: 'https://example.com/n1/a2.html' }
                ],
                fields: {
                    title: { css: 'a', value: '@text' },
                    link: { css: 'a', value: '@href' }
                }
            },
            {
                id: 'c2',
                selector: 'ul > li',
                count: 4,
                sample: [{ title: '合成标题三', url: 'https://example.com/n1/a3.html' }],
                fields: {
                    title: { css: 'a', value: '@text' },
                    link: { css: 'a', value: '@href' }
                }
            }
        ],
        linkPatterns: [{ pattern: '/n1/', count: 5, origins: ['https://example.com'] }]
    }, overrides || {});
}

function makeListPlanRaw(overrides) {
    return Object.assign({
        item_selector: '#ta_1 td.p6 > li',
        fields: {
            title: { css: 'a', value: '@text' },
            link: { css: 'a', value: '@href' }
        },
        links: [{ selector: 'a', method: 'requests', filters: ['contains:/n'] }]
    }, overrides || {});
}

function makeDetailPlanRaw(overrides) {
    return Object.assign({
        child_fields: {
            title: { css: 'h1', value: '@text' },
            content: { css: '#rm_txt_zw', value: '@text' },
            published_at: { css: '#newstime', value: '@datetime' }
        }
    }, overrides || {});
}

function makeListValidation(overrides) {
    return Object.assign({
        ok: true,
        metrics: { count: 6, titleCoverage: 1, linkCoverage: 1, uniqueLinks: 6 },
        samples: [{ title: '合成标题一', url: 'https://example.com/n1/a1.html' }],
        childUrls: [
            'https://politics.people.com.cn/n1/a1.html',
            'https://ent.people.com.cn/n1/a2.html',
            'https://finance.people.com.cn/n1/a3.html'
        ],
        origins: ['https://politics.people.com.cn', 'https://ent.people.com.cn', 'https://finance.people.com.cn'],
        errors: []
    }, overrides || {});
}

function makeDetailValidation(overrides) {
    return Object.assign({
        ok: true,
        metrics: {
            title: { coverage: 1, avgLength: 10, nonEmpty: 3 },
            content: { coverage: 1, avgLength: 200, nonEmpty: 3 },
            published_at: { coverage: 1, avgLength: 12, nonEmpty: 3 }
        },
        samples: [{ title: '合成标题一', url: 'https://example.com/n1/a1.html' }],
        errors: []
    }, overrides || {});
}

function makeFetchDetails(overrides) {
    return Object.assign({
        ok: true,
        sampleSetId: 'sampleset-1',
        pages: [
            {
                url: 'https://politics.people.com.cn/n1/a1.html',
                field_candidates: { title: [{ id: 'f1', selector: 'h1', sample: '合成标题一', length: 10, coverage: 1 }] }
            },
            {
                url: 'https://ent.people.com.cn/n1/a2.html',
                field_candidates: { title: [{ id: 'f2', selector: 'h1', sample: '合成标题二', length: 10, coverage: 1 }] }
            }
        ],
        failures: [],
        origins: ['https://politics.people.com.cn', 'https://ent.people.com.cn']
    }, overrides || {});
}

function makeDeps(options) {
    const opts = options || {};
    const calls = { discover: [], chat: [], validateList: [], fetchDetails: [], validateDetails: [], dispose: [], onStage: [], apply: [] };
    const chatQueue = Array.isArray(opts.chatResponses) ? opts.chatResponses.slice() : [];
    let chatIndex = 0;
    const deps = {
        discover: async function (args) {
            calls.discover.push(args);
            if (opts.discover) return opts.discover(args);
            return makeDiscovery(opts.discovery);
        },
        chat: async function (args) {
            calls.chat.push(args);
            if (chatIndex < chatQueue.length) {
                const spec = chatQueue[chatIndex];
                chatIndex += 1;
                return typeof spec === 'function' ? spec(args) : spec;
            }
            // 默认：始终返回合法 list plan（调用方自行覆盖以测失败路径）
            if (args.stage === 'list_plan') {
                return { ok: true, content: JSON.stringify(makeListPlanRaw()) };
            }
            return { ok: true, content: JSON.stringify(makeDetailPlanRaw()) };
        },
        validateList: async function (args) {
            calls.validateList.push(args);
            if (opts.validateList) return opts.validateList(args);
            return makeListValidation();
        },
        fetchDetails: async function (args) {
            calls.fetchDetails.push(args);
            if (opts.fetchDetails) return opts.fetchDetails(args);
            return makeFetchDetails(opts.fetchDetailsResult);
        },
        validateDetails: async function (args) {
            calls.validateDetails.push(args);
            if (opts.validateDetails) return opts.validateDetails(args);
            return makeDetailValidation();
        },
        dispose: async function (args) {
            calls.dispose.push(args);
        },
        onStage: function (stage, info) {
            calls.onStage.push({ stage: stage, info: info });
        }
    };
    if (opts.isCancelled) deps.isCancelled = opts.isCancelled;
    return { deps, calls };
}

function makeRequest(overrides) {
    // 默认不传 maxLlmCalls：契约要求默认无调用次数上限（仅显式传正整数才启用上限）
    return Object.assign({ url: 'https://example.com/list/', intent: '抓取列表并填充子页字段' }, overrides || {});
}

// ---------- 1) 正常编排 ----------

test('正常路径：编排顺序正确，suggestion 结构完整，depth=1，chat 恰好 2 次', async () => {
    const env = makeDeps();
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, true, 'ok 应为 true');
    assert.equal(result.status, 'ok', 'status 应为 ok');

    // 顺序：discover → list chat → validateList → fetchDetails → detail chat → validateDetails
    assert.equal(env.calls.discover.length, 1, 'discover 应调用 1 次');
    assert.equal(env.calls.chat.length, 2, '正常路径 chat 应恰好 2 次');
    assert.equal(env.calls.chat[0].stage, 'list_plan', '第一次 chat 应为 list_plan');
    assert.equal(env.calls.chat[1].stage, 'detail_plan', '第二次 chat 应为 detail_plan');
    assert.equal(env.calls.validateList.length, 1, 'validateList 应调用 1 次');
    assert.equal(env.calls.fetchDetails.length, 1, 'fetchDetails 应调用 1 次');
    assert.equal(env.calls.validateDetails.length, 1, 'validateDetails 应调用 1 次');
    assert.equal(env.calls.apply.length, 0, 'core 不应调用 apply');

    // suggestion 契约
    assert.ok(result.suggestion, '应返回 suggestion');
    assert.equal(typeof result.suggestion.item_selector, 'string', 'item_selector 应为字符串');
    assert.ok(result.suggestion.fields && typeof result.suggestion.fields === 'object', 'fields 应为对象');
    assert.ok(Array.isArray(result.suggestion.links), 'links 应为数组');
    assert.equal(result.suggestion.links.length, 1, 'links 应有 1 条');
    const link = result.suggestion.links[0];
    assert.ok(['requests', 'playwright'].includes(link.method), 'method 应为 requests|playwright');
    assert.ok(Array.isArray(link.filters), 'filters 应为字符串数组');
    assert.ok(link.child_fields, 'links[0].child_fields 应来自 detail plan');
    assert.ok(link.child_fields.title, 'child_fields.title 应存在');
    assert.ok(link.child_fields.content, 'child_fields.content 应存在');
    assert.equal(result.suggestion.depth, 1, '有 links 时 depth 应为 1');
    assert.ok(result.report, '应返回 report');
    assert.equal(result.report.llmCalls, 2, 'report.llmCalls 应为 2');
    assert.deepEqual(result.report.attempts, { list: 1, detail: 1 }, 'attempts 应为 {list:1, detail:1}');
});

test('depth 取 max(请求值, links 存在 ? 1 : 0)，并 clamp 到 0-2', async () => {
    // 请求 depth=2，有 links → max(2,1)=2
    const env1 = makeDeps();
    const r1 = await core.run(makeRequest({ depth: 2 }), env1.deps);
    assert.equal(r1.ok, true);
    assert.equal(r1.suggestion.depth, 2, 'depth 应取 max(2,1)=2');

    // 请求 depth=0，有 links → max(0,1)=1
    const env2 = makeDeps();
    const r2 = await core.run(makeRequest({ depth: 0 }), env2.deps);
    assert.equal(r2.ok, true);
    assert.equal(r2.suggestion.depth, 1, '有 links 时 depth 至少为 1');

    // 请求 depth=5 → clamp 到 2
    const env3 = makeDeps();
    const r3 = await core.run(makeRequest({ depth: 5 }), env3.deps);
    assert.equal(r3.ok, true);
    assert.ok(r3.suggestion.depth <= 2, 'depth 应 clamp 到 0-2，实际：' + r3.suggestion.depth);
});

// ---------- 2) 修复重试 ----------

test('首次返回非 JSON，第二次修复成功：chatCalls=2，第二次 messages 含错误提示，最终 ok', async () => {
    const env = makeDeps({
        chatResponses: [
            { ok: true, content: '这不是 JSON，随便说点什么' },
            { ok: true, content: JSON.stringify(makeListPlanRaw()) },
            { ok: true, content: JSON.stringify(makeDetailPlanRaw()) }
        ]
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, true, '修复后应成功');
    assert.equal(env.calls.chat.length, 3, '非 JSON 修复 + detail 共 3 次 chat');
    const secondUser = env.calls.chat[1].messages[env.calls.chat[1].messages.length - 1].content;
    assert.ok(/JSON|解析|错误|error/i.test(secondUser), '第二次 list_plan messages 应包含错误提示，实际：' + secondUser.slice(0, 200));
    assert.equal(result.report.llmCalls, 3);
});

test('validateList 首次失败，携带 metrics 修复后通过：chatCalls=2（list 2 次 + detail 1 次 = 3）', async () => {
    let firstValidate = true;
    const env = makeDeps({
        validateList: async () => {
            if (firstValidate) {
                firstValidate = false;
                return makeListValidation({
                    ok: false,
                    metrics: { count: 1, titleCoverage: 0.2, linkCoverage: 0.3, uniqueLinks: 1 },
                    errors: ['count 不足']
                });
            }
            return makeListValidation();
        }
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, true, '修复后应成功');
    assert.equal(env.calls.chat.length, 3, 'list 修复 2 次 + detail 1 次 = 3 次 chat');
    const retryUser = env.calls.chat[1].messages[env.calls.chat[1].messages.length - 1].content;
    assert.ok(/metrics|count|coverage|错误|error/i.test(retryUser), '修复 messages 应携带上次错误信息，实际：' + retryUser.slice(0, 200));
    assert.equal(env.calls.validateList.length, 2, 'validateList 应调用 2 次');
});

test('显式 maxLlmCalls=4：list 阶段始终非法，4 次调用后预算耗尽返回 E_LLM_BUDGET', async () => {
    const env = makeDeps({
        chatResponses: [
            { ok: true, content: '永远不是 JSON' },
            { ok: true, content: '永远不是 JSON' },
            { ok: true, content: '永远不是 JSON' },
            { ok: true, content: '永远不是 JSON' }
        ],
        validateList: async () => makeListValidation({ ok: false, errors: ['始终失败'] })
    });
    const result = await core.run(makeRequest({ maxLlmCalls: 4 }), env.deps);

    assert.equal(result.ok, false, '预算耗尽应失败');
    assert.equal(result.status, 'error', 'status 应为 error');
    assert.equal(result.error.code, 'E_LLM_BUDGET', '预算耗尽应返回 E_LLM_BUDGET');
    assert.equal(env.calls.chat.length, 4, 'chat 调用应恰好达到 maxLlmCalls=4，实际：' + env.calls.chat.length);
    assert.equal(result.report.llmCalls, 4, 'report.llmCalls 应为 4');
    assert.equal(env.calls.fetchDetails.length, 0, 'list 阶段失败后不应 fetchDetails');
});

test('默认无调用上限：list 阶段连续 5 次失败、第 6 次成功 → 最终 ok，chat 共 7 次（list 6 + detail 1）', async () => {
    // 不传 maxLlmCalls/maxStageAttempts：契约要求默认无上限，超过旧默认（总 4/单阶段 2）仍继续重试。
    // 失败序列：第 1 次非 JSON；第 2-5 次 plan 合法但 validateList 失败（共 5 次失败尝试）；
    // 第 6 次 plan 合法且 validateList 通过 → 成功。
    let validateCount = 0;
    const env = makeDeps({
        chatResponses: [
            { ok: true, content: '不是 JSON' },
            { ok: true, content: JSON.stringify(makeListPlanRaw()) },
            { ok: true, content: JSON.stringify(makeListPlanRaw()) },
            { ok: true, content: JSON.stringify(makeListPlanRaw()) },
            { ok: true, content: JSON.stringify(makeListPlanRaw()) },
            { ok: true, content: JSON.stringify(makeListPlanRaw()) },
            { ok: true, content: JSON.stringify(makeDetailPlanRaw()) }
        ],
        validateList: async () => {
            validateCount += 1;
            if (validateCount < 5) return makeListValidation({ ok: false, errors: ['校验失败 ' + validateCount] });
            return makeListValidation();
        }
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, true, '默认无上限时第 6 次修复应成功');
    assert.equal(result.status, 'ok');
    assert.equal(env.calls.chat.length, 7, 'chat 应为 list 6 次 + detail 1 次 = 7，实际：' + env.calls.chat.length);
    assert.equal(result.report.llmCalls, 7, 'report.llmCalls 应为 7');
    assert.equal(result.report.attempts.list, 6, 'list 阶段尝试应为 6 次');
    assert.equal(env.calls.validateList.length, 5, 'validateList 应调用 5 次');
});

test('显式 maxStageAttempts=2：list 阶段两次失败即返回 E_LLM_BUDGET（单阶段上限）', async () => {
    const env = makeDeps({
        chatResponses: [
            { ok: true, content: '永远不是 JSON' },
            { ok: true, content: '永远不是 JSON' },
            { ok: true, content: JSON.stringify(makeListPlanRaw()) },
            { ok: true, content: JSON.stringify(makeDetailPlanRaw()) }
        ],
        validateList: async () => makeListValidation({ ok: false, errors: ['始终失败'] })
    });
    const result = await core.run(makeRequest({ maxStageAttempts: 2 }), env.deps);

    assert.equal(result.ok, false, '单阶段上限耗尽应失败');
    assert.equal(result.status, 'error');
    assert.equal(result.error.code, 'E_LLM_BUDGET', '单阶段上限耗尽契约错误码为 E_LLM_BUDGET');
    assert.equal(env.calls.chat.length, 2, 'list 阶段应恰好尝试 2 次，实际：' + env.calls.chat.length);
    assert.equal(result.report.attempts.list, 2, 'report.attempts.list 应为 2');
    assert.equal(env.calls.fetchDetails.length, 0, 'list 阶段失败后不应 fetchDetails');
});

test('validateList 通过但 childUrls 为空视为失败，最终 E_NO_DETAIL_LINKS', async () => {
    const env = makeDeps({
        validateList: async () => makeListValidation({
            ok: true,
            childUrls: [],
            origins: [],
            errors: []
        })
    });
    const result = await core.run(makeRequest({ maxLlmCalls: 4 }), env.deps);

    assert.equal(result.ok, false, 'childUrls 为空应失败');
    assert.equal(result.status, 'error');
    assert.ok(['E_NO_DETAIL_LINKS', 'E_LLM_BUDGET'].includes(result.error.code),
        '错误码应为 E_NO_DETAIL_LINKS 或预算耗尽，实际：' + result.error.code);
    assert.equal(result.error.code, 'E_NO_DETAIL_LINKS', '契约：最终失败 error code 为 E_NO_DETAIL_LINKS');
    assert.equal(env.calls.fetchDetails.length, 0, 'childUrls 为空不应进入 fetchDetails');
});

// ---------- 3) discover 失败 ----------

test('discover 返回 E_NO_CANDIDATES：不调用 chat，返回 E_NO_CANDIDATES', async () => {
    const env = makeDeps({
        discover: async () => ({
            ok: false,
            error: { code: 'E_NO_CANDIDATES', message: '无候选' },
            page: { url: 'https://example.com/list/', title: '' },
            candidates: []
        })
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'error');
    assert.equal(result.error.code, 'E_NO_CANDIDATES', '应返回 E_NO_CANDIDATES');
    assert.equal(env.calls.chat.length, 0, 'discover 失败不应调用 chat');
    assert.equal(env.calls.fetchDetails.length, 0, 'discover 失败不应调用 fetchDetails');
});

test('URL 不匹配：返回 E_URL_MISMATCH，不调用 chat', async () => {
    const env = makeDeps({
        discover: async () => makeDiscovery({ page: { url: 'https://other.com/different', title: 'x' } })
    });
    const result = await core.run(makeRequest({ url: 'https://example.com/list/' }), env.deps);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'error');
    assert.equal(result.error.code, 'E_URL_MISMATCH', '应返回 E_URL_MISMATCH');
    assert.equal(env.calls.chat.length, 0, 'URL 不匹配不应调用 chat');
});

test('urlsMatch：忽略 http/https、末尾斜杠、hash、host 大小写', () => {
    assert.equal(core.urlsMatch('http://Example.COM/a/', 'https://example.com/a'), true, '协议/末尾斜杠/大小写应忽略');
    assert.equal(core.urlsMatch('https://example.com/a#section', 'https://example.com/a'), true, 'hash 应忽略');
    assert.equal(core.urlsMatch('https://example.com:443/a', 'https://example.com/a'), true, '默认端口应忽略');
    assert.equal(core.urlsMatch('https://example.com/a', 'https://example.com/b'), false, '不同 pathname 应不匹配');
    assert.equal(core.urlsMatch('https://example.com/a', 'https://other.com/a'), false, '不同 host 应不匹配');
    assert.equal(core.normalizeUrl('HTTP://Example.COM:443/a/#x/'), 'https://example.com/a', 'normalizeUrl 应小写 host、去默认端口、去 hash、去末尾斜杠');
    assert.equal(core.normalizeUrl('https://example.com:8080/a/'), 'https://example.com:8080/a', '非默认端口应保留');
});

// ---------- 4) fetchDetails 分支 ----------

test('fetchDetails 3 中 1 失败（pages 2 条）：继续并成功', async () => {
    const env = makeDeps({
        fetchDetails: async () => makeFetchDetails({
            pages: [
                { url: 'https://politics.people.com.cn/n1/a1.html', field_candidates: { title: [{ id: 'f1', selector: 'h1', sample: '标题一', length: 10, coverage: 1 }] } },
                { url: 'https://ent.people.com.cn/n1/a2.html', field_candidates: { title: [{ id: 'f2', selector: 'h1', sample: '标题二', length: 10, coverage: 1 }] } }
            ],
            failures: [{ url: 'https://finance.people.com.cn/n1/a3.html', error: 'timeout' }]
        })
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, true, '部分失败但 >=2 页成功应继续');
    assert.equal(env.calls.fetchDetails.length, 1, '不应重试 fetchDetails');
    assert.equal(env.calls.chat.length, 2, 'chat 仍为 2 次');
});

test('fetchDetails 全部失败（pages 0 条）：返回 E_DETAILS_FAILED，不重试 fetch', async () => {
    const env = makeDeps({
        fetchDetails: async () => ({
            ok: false,
            pages: [],
            failures: [{ url: 'https://example.com/n1/a1.html', error: 'timeout' }],
            origins: [],
            error: { code: 'E_FETCH', message: '全部失败' }
        })
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'error');
    assert.equal(result.error.code, 'E_DETAILS_FAILED', '应返回 E_DETAILS_FAILED');
    assert.equal(env.calls.fetchDetails.length, 1, '不重试 fetch，避免网络风暴');
    assert.equal(env.calls.chat.length, 1, '只调用了 list_plan chat');
});

test('fetchDetails 仅 1 页成功：返回 E_DETAILS_FAILED', async () => {
    const env = makeDeps({
        fetchDetails: async () => makeFetchDetails({
            pages: [{ url: 'https://politics.people.com.cn/n1/a1.html', field_candidates: { title: [{ id: 'f1', selector: 'h1', sample: '标题一', length: 10, coverage: 1 }] } }],
            failures: [{ url: 'https://ent.people.com.cn/n1/a2.html', error: 'timeout' }]
        })
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'E_DETAILS_FAILED', 'pages < 2 应返回 E_DETAILS_FAILED');
});

test('fetchDetails E_PERMISSION：status=needs_permission，resume 含 listPlan/childUrls/origins，不调用 detail chat', async () => {
    const env = makeDeps({
        fetchDetails: async () => ({
            ok: false,
            pages: [],
            failures: [],
            origins: [],
            error: { code: 'E_PERMISSION', message: '需要授权' }
        })
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'needs_permission', 'status 应为 needs_permission');
    assert.ok(result.resume, '应返回 resume');
    assert.ok(result.resume.listPlan, 'resume.listPlan 应存在');
    assert.ok(Array.isArray(result.resume.childUrls), 'resume.childUrls 应为数组');
    assert.ok(result.resume.childUrls.length >= 1, 'resume.childUrls 应含验证出的子页 URL');
    assert.ok(Array.isArray(result.resume.origins), 'resume.origins 应为数组');
    assert.equal(env.calls.chat.length, 1, '不应调用 detail chat');
    assert.equal(env.calls.chat[0].stage, 'list_plan', '仅 list_plan chat');
    assert.equal(env.calls.validateDetails.length, 0, '不应调用 validateDetails');
});

// ---------- 5) 取消与 dispose ----------

test('discover 后 isCancelled 返回 true：status=cancelled，chat 未调用，dispose 被调用', async () => {
    let cancelled = false;
    const env = makeDeps({
        discover: async () => {
            cancelled = true;
            return makeDiscovery();
        },
        isCancelled: () => cancelled
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, false, '取消时 ok 应为 false');
    assert.equal(result.status, 'cancelled', 'status 应为 cancelled');
    assert.equal(env.calls.chat.length, 0, '取消后不应调用 chat');
    assert.equal(env.calls.dispose.length >= 1, true, 'finally 应调用 dispose');
    assert.ok(env.calls.dispose[0].runId !== undefined, 'dispose 应携带 runId 字段');
});

test('未提供 dispose 时取消不抛错', async () => {
    const env = makeDeps({ discover: async () => makeDiscovery(), isCancelled: () => true });
    const depsNoDispose = Object.assign({}, env.deps);
    delete depsNoDispose.dispose;
    const result = await core.run(makeRequest(), depsNoDispose);
    assert.equal(result.status, 'cancelled', '未提供 dispose 时取消也应正常返回');
});

// ---------- 6) chat 错误码不重试 ----------

test('chat 返回 E_PERMISSION：不重试，直接返回 error', async () => {
    const env = makeDeps({
        chatResponses: [{ ok: false, error: { code: 'E_PERMISSION' } }]
    });
    const result = await core.run(makeRequest(), env.deps);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'error');
    assert.equal(result.error.code, 'E_PERMISSION', '应透传 E_PERMISSION');
    assert.equal(env.calls.chat.length, 1, '权限错误不应重试');
});

test('chat 返回 E_CONFIG / E_AUTH：不重试', async () => {
    for (const code of ['E_CONFIG', 'E_AUTH']) {
        const env = makeDeps({ chatResponses: [{ ok: false, error: { code: code } }] });
        const result = await core.run(makeRequest(), env.deps);
        assert.equal(result.ok, false, code + ' 应失败');
        assert.equal(result.error.code, code, code + ' 应透传');
        assert.equal(env.calls.chat.length, 1, code + ' 不应重试');
    }
});

// ---------- 7) prompt 压缩 ----------

test('buildListMessages：user content 为压缩 JSON，不含原始 HTML，含 intent，长度受限', () => {
    const discovery = makeDiscovery();
    discovery.html = '<div>' + 'x'.repeat(5000) + '</div>';
    discovery.candidates[0].sample[0].title = '超长标题' + 't'.repeat(3000);
    discovery.candidates[0].rawHtml = '<script>evil()</script>';
    const intent = '意图：' + 'z'.repeat(800);

    const messages = core.buildListMessages(discovery, intent, null, null);
    assert.equal(Array.isArray(messages), true, '应返回消息数组');
    assert.equal(messages[0].role, 'system', '第一条应为 system');
    assert.equal(messages[1].role, 'user', '第二条应为 user');

    const user = messages[1].content;
    assert.equal(typeof user, 'string', 'user content 应为字符串');
    assert.ok(!user.includes('<div'), 'user content 不得包含 <div');
    assert.ok(!user.includes('<script'), 'user content 不得包含 <script');
    assert.ok(!user.includes('evil'), 'user content 不得包含 script 内容');
    assert.ok(user.includes(intent.slice(0, 500)), 'intent 原文（截断 500）应包含');
    assert.ok(!user.includes('t'.repeat(500)), '超长 sample 文本应被截断');
    assert.ok(user.length < 20000, 'user content 长度应受限，实际：' + user.length);
    // JSON 可解析（压缩 JSON 文本）
    let parsed = null;
    try { parsed = JSON.parse(user); } catch (e) { parsed = null; }
    assert.ok(parsed !== null, 'user content 应为可解析的 JSON 文本');
    assert.ok(parsed.candidates.length <= 5, 'discovery 候选最多 5 个');
    parsed.candidates.forEach((c) => {
        assert.ok(c.sample.length <= 2, '每候选 sample 最多 2 条');
    });
});

test('buildListMessages：repair 存在时包含上次错误信息', () => {
    const messages = core.buildListMessages(makeDiscovery(), 'intent', null, { errors: ['count 不足', 'coverage 低'] });
    const user = messages[1].content;
    assert.ok(user.includes('count 不足'), 'repair.errors 应包含在 messages 中');
    assert.ok(user.includes('coverage 低'), 'repair.errors 应包含在 messages 中');
});

test('buildDetailMessages：user content 压缩且不含原始 HTML，含 intent 与 repair', () => {
    const detailContext = {
        sampleSetId: 'sampleset-1',
        html: '<div><script>bad()</script>' + 'y'.repeat(5000) + '</div>',
        pages: [{ url: 'https://example.com/n1/a1.html', field_candidates: { title: [{ id: 'f1', selector: 'h1', sample: '标'.repeat(3000), length: 3000, coverage: 1 }] } }]
    };
    const messages = core.buildDetailMessages(detailContext, { item_selector: '#ta_1 td.p6 > li' }, '意图 detail', { errors: ['content 覆盖率低'] });

    assert.equal(messages[0].role, 'system');
    assert.equal(messages[1].role, 'user');
    const user = messages[1].content;
    assert.ok(!user.includes('<div'), 'detail user content 不得包含 <div');
    assert.ok(!user.includes('<script'), 'detail user content 不得包含 <script');
    assert.ok(!user.includes('bad()'), 'detail user content 不得包含 script 内容');
    assert.ok(user.includes('意图 detail'), 'intent 应包含');
    assert.ok(user.includes('content 覆盖率低'), 'repair 错误应包含');
    assert.ok(!user.includes('标'.repeat(500)), '超长 sample 应截断');
    let parsed = null;
    try { parsed = JSON.parse(user); } catch (e) { parsed = null; }
    assert.ok(parsed !== null, 'detail user content 应为可解析 JSON');
});

// ---------- 8) parseModelJson ----------

test('parseModelJson：去 ```json 围栏，取首个 { 到最后一个 }', () => {
    const r1 = core.parseModelJson('```json\n{"a":1}\n```');
    assert.equal(r1.ok, true, '围栏 JSON 应解析成功');
    assert.deepEqual(r1.value, { a: 1 });

    const r2 = core.parseModelJson('前言 {"a":2} 后记');
    assert.equal(r2.ok, true, '混杂文本应解析成功');
    assert.deepEqual(r2.value, { a: 2 });

    const r3 = core.parseModelJson('{"nested":{"b":[1,2]}} trailing');
    assert.equal(r3.ok, true);
    assert.deepEqual(r3.value, { nested: { b: [1, 2] } });

    const r4 = core.parseModelJson('完全不是 JSON');
    assert.equal(r4.ok, false, '非 JSON 应失败');
    assert.ok(r4.error, '失败应带 error');
});

// ---------- 9) sanitize ----------

test('sanitizeListPlan：拒绝含 <、javascript:、超长 selector', () => {
    const r1 = core.sanitizeListPlan(makeListPlanRaw({ item_selector: 'li <script>' }), makeDiscovery());
    assert.equal(r1.ok, false, '含 < 的 selector 应拒绝');
    assert.ok(r1.errors.length >= 1, '应有错误信息');

    const r2 = core.sanitizeListPlan(makeListPlanRaw({ item_selector: 'a[href^="javascript:"]' }), makeDiscovery());
    assert.equal(r2.ok, false, '含 javascript: 的 selector 应拒绝');

    const longSel = 'li'.repeat(300); // 600 字符 > 512
    const r3 = core.sanitizeListPlan(makeListPlanRaw({ item_selector: longSel }), makeDiscovery());
    assert.equal(r3.ok, false, '超过 512 字符的 selector 应拒绝');
});

test('sanitizeListPlan：非法 value token 回退 @text', () => {
    const raw = makeListPlanRaw({
        fields: {
            title: { css: 'a', value: '@banana' },
            link: { css: 'a', value: '@href' }
        }
    });
    const r = core.sanitizeListPlan(raw, makeDiscovery());
    assert.equal(r.ok, true, '合法 selector 时应 ok');
    assert.equal(r.plan.fields.title.value, '@text', '非法 token 应回退 @text');
    assert.equal(r.plan.fields.link.value, '@href', '合法 token 应保留');
});

test('sanitizeListPlan：candidate_id 映射到 discovery.candidates 同 id 的 selector', () => {
    const raw = { candidate_id: 'c2' };
    const r = core.sanitizeListPlan(raw, makeDiscovery());
    assert.equal(r.ok, true, 'candidate_id 映射应成功');
    assert.equal(r.plan.item_selector, 'ul > li', '应映射到 c2 的 selector');
});

test('sanitizeListPlan：raw 同时给 item_selector 非空则保留（需通过安全校验）', () => {
    const raw = { candidate_id: 'c2', item_selector: '#custom > li' };
    const r = core.sanitizeListPlan(raw, makeDiscovery());
    assert.equal(r.ok, true);
    assert.equal(r.plan.item_selector, '#custom > li', '显式 item_selector 应优先保留');
});

test('sanitizeListPlan：links 超过 3 条截断，method 非法回退 requests，filters 非字符串数组被规整', () => {
    const raw = makeListPlanRaw({
        links: [
            { selector: 'a', method: 'bogus', filters: ['x'] },
            { selector: 'b', method: 'playwright', filters: ['y', 2, null] },
            { selector: 'c' },
            { selector: 'd' },
            { selector: 'e' }
        ]
    });
    const r = core.sanitizeListPlan(raw, makeDiscovery());
    assert.equal(r.ok, true);
    assert.equal(r.plan.links.length, 3, 'links 最多 3 条');
    assert.equal(r.plan.links[0].method, 'requests', '非法 method 应回退 requests');
    assert.equal(r.plan.links[1].method, 'playwright', '合法 method 应保留');
    r.plan.links.forEach((l) => {
        assert.ok(Array.isArray(l.filters), 'filters 应为字符串数组');
        l.filters.forEach((f) => assert.equal(typeof f, 'string', 'filters 元素应为字符串'));
    });
});

test('sanitizeListPlan：fields 最多 32 个 key，未知字段 key 过滤', () => {
    const fields = { title: { css: 'a', value: '@text' } };
    for (let i = 0; i < 40; i += 1) fields['extra_' + i] = { css: 'a', value: '@text' };
    const r = core.sanitizeListPlan(makeListPlanRaw({ fields: fields }), makeDiscovery());
    assert.equal(r.ok, true);
    assert.ok(Object.keys(r.plan.fields).length <= 32, 'fields 最多 32 个 key，实际：' + Object.keys(r.plan.fields).length);
});

test('sanitizeDetailPlan：child_fields 缺 title/content 时 ok=false；css 为空丢弃', () => {
    const r1 = core.sanitizeDetailPlan({ child_fields: { content: { css: '#rm_txt_zw', value: '@text' } } }, {});
    assert.equal(r1.ok, false, '缺 title 应失败');

    const r2 = core.sanitizeDetailPlan({ child_fields: { title: { css: 'h1', value: '@text' } } }, {});
    assert.equal(r2.ok, false, '缺 content 应失败');

    const r3 = core.sanitizeDetailPlan({
        child_fields: {
            title: { css: '', value: '@text' },
            content: { css: '#rm_txt_zw', value: '@text' }
        }
    }, {});
    assert.equal(r3.ok, false, 'title css 为空被丢弃后缺 title 应失败');

    const r4 = core.sanitizeDetailPlan(makeDetailPlanRaw(), {});
    assert.equal(r4.ok, true, '合法 detail plan 应 ok');
    assert.ok(r4.plan.child_fields.title && r4.plan.child_fields.content, 'title/content 应保留');
});

test('sanitizeDetailPlan：非法 token 回退 @text，selector 安全校验', () => {
    const r = core.sanitizeDetailPlan({
        child_fields: {
            title: { css: 'h1', value: '@weird' },
            content: { css: '#rm_txt_zw', value: '@html' }
        }
    }, {});
    assert.equal(r.ok, true);
    assert.equal(r.plan.child_fields.title.value, '@text', '非法 token 回退 @text');
    assert.equal(r.plan.child_fields.content.value, '@html', '@html 为合法 token');

    const r2 = core.sanitizeDetailPlan({
        child_fields: {
            title: { css: 'h1 <x>', value: '@text' },
            content: { css: '#rm_txt_zw', value: '@text' }
        }
    }, {});
    assert.equal(r2.ok, false, '含 < 的 selector 应拒绝');
});

// ---------- 11) 边界与错误码 ----------

test('request.url 为空：跳过 E_URL_MISMATCH 比较，正常编排成功', async () => {
    const env = makeDeps();
    const result = await core.run(makeRequest({ url: '' }), env.deps);

    assert.equal(result.ok, true, '空 url 不应触发 E_URL_MISMATCH，应正常完成');
    assert.equal(result.status, 'ok');
    assert.equal(env.calls.chat.length, 2, '正常路径 chat 应恰好 2 次');
});

test('prompt 压缩：数组截断为明确常量（前 4 个元素）', () => {
    const discovery = makeDiscovery();
    // linkPatterns 为数组结构；构造 6 项验证只保留前 4 项（MAX_ARRAY_ITEMS）
    discovery.linkPatterns = [1, 2, 3, 4, 5, 6].map((n) => ({ pattern: 'p' + n, count: n, origins: [] }));
    const messages = core.buildListMessages(discovery, 'intent', null, null);
    let parsed = null;
    try { parsed = JSON.parse(messages[1].content); } catch (e) { parsed = null; }
    assert.ok(parsed !== null, 'user content 应为可解析 JSON');
    assert.ok(Array.isArray(parsed.linkPatterns), 'linkPatterns 应为数组');
    assert.equal(parsed.linkPatterns.length, 4, 'linkPatterns 应截断为前 4 个元素，实际：' + parsed.linkPatterns.length);

    // 内嵌数组（对象内数组字段）同样受 MAX_ARRAY_ITEMS 约束
    discovery.candidates[0].sample = ['s1', 's2', 's3', 's4', 's5', 's6'];
    const messages2 = core.buildListMessages(discovery, 'intent', null, null);
    let parsed2 = null;
    try { parsed2 = JSON.parse(messages2[1].content); } catch (e) { parsed2 = null; }
    assert.ok(parsed2 !== null, 'user content 应为可解析 JSON');
    assert.equal(parsed2.candidates[0].sample.length, 2, 'candidate.sample 受 MAX_SAMPLES_PER_CANDIDATE 截断为 2，实际：' + parsed2.candidates[0].sample.length);
});

test('prompt 压缩：任意嵌套数组截断为 MAX_ARRAY_ITEMS（4）个元素', () => {
    // compactValue 的数组分支不区分字段名，任意数组均截断为前 4 个元素
    const messages = core.buildListMessages(makeDiscovery(), 'intent', { arr: [1, 2, 3, 4, 5, 6] }, null);
    let parsed = null;
    try { parsed = JSON.parse(messages[1].content); } catch (e) { parsed = null; }
    assert.ok(parsed !== null, 'user content 应为可解析 JSON');
    assert.ok(Array.isArray(parsed.currentDraft.arr), 'currentDraft.arr 应为数组');
    assert.equal(parsed.currentDraft.arr.length, 4, '嵌套数组应截断为 4 个元素，实际：' + parsed.currentDraft.arr.length);
});

// ---------- 10) 模块导出契约 ----------

test('模块导出契约：run/buildListMessages/buildDetailMessages/sanitize*/parseModelJson/normalizeUrl/urlsMatch', () => {
    ['run', 'buildListMessages', 'buildDetailMessages', 'sanitizeListPlan', 'sanitizeDetailPlan', 'parseModelJson', 'normalizeUrl', 'urlsMatch'].forEach((name) => {
        assert.equal(typeof core[name], 'function', 'core.' + name + ' 应为函数');
    });
});