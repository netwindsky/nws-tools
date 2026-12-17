'use strict';

// 后台导入请求（单一 Bearer 契约）回归测试。
// 通过 node:vm 加载 js/app/background/background.js 到自定义 context，
// 经真实消息分发入口（chrome.runtime.onMessage 捕获的监听器）驱动，
// 防止「只能靠手动重载扩展试出来」的问题再次出现。
// 仅使用 node 内置模块，无 npm 依赖。

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('./helpers/background-harness');

const PAYLOAD = { url: 'https://example.com/source' };

// 用例 a：未配置 token → 立即返回错误，不发任何请求
test('未配置 token 时返回缺少 Token 错误，且不发起 fetch 请求', async () => {
    const env = loadBackground({ storage: { hermesBaseUrl: 'http://127.0.0.1:9001' }, fetchQueue: [] });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    assert.equal(result.ok, false, '未配置 token 时 ok 应为 false');
    assert.ok(typeof result.error === 'string' && result.error.includes('选项页'),
        'error 应包含「选项页」提示，实际：' + result.error);
    assert.equal(result.diag.hasToken, false, 'diag.hasToken 应为 false');
    assert.equal(result.diag.authScheme, null, '未配置 token 时 diag.authScheme 应为 null');
    assert.equal(result.diag.authTried.length, 0, '未配置 token 时 diag.authTried 应为空');
    assert.equal(env.fetchCalls.length, 0, '未配置 token 时不应调用 fetch');
});

// 用例 b：Bearer 请求成功 → 仅 1 次请求，header/body/url 全部正确
test('Bearer 请求返回 201 时仅发起 1 次请求且请求内容正确', async () => {
    const env = loadBackground({
        storage: { hermesBaseUrl: 'http://127.0.0.1:9001', hermesToken: 'secret-token' },
        fetchQueue: [{ ok: true, status: 201, text: '{"ok":true}' }]
    });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    assert.equal(env.fetchCalls.length, 1, '成功时只应发起 1 次请求');
    const call = env.fetchCalls[0];
    assert.equal(call.url, 'http://127.0.0.1:9001/api/sources/import', '请求 URL 应为 baseUrl + /api/sources/import');
    assert.equal(call.method, 'POST', '请求方法应为 POST');
    assert.equal(call.headers.Authorization, 'Bearer secret-token', 'Authorization 应为 Bearer <token>');
    assert.equal(call.headers['Content-Type'], 'application/json', 'Content-Type 应为 application/json');
    assert.equal(call.body, JSON.stringify(PAYLOAD), 'body 应为 payload 的 JSON 序列化');
    assert.equal(result.ok, true, '成功时 ok 应为 true');
    assert.equal(result.status, 201, 'status 应为 201');
    assert.equal(result.diag.authScheme, 'bearer', 'diag.authScheme 应为 bearer');
    assert.equal(result.diag.authTried.length, 1, 'diag.authTried 应只含 1 个方案');
    assert.equal(result.diag.authTried[0], 'bearer', 'diag.authTried 应为 bearer');
});

// 用例 c：服务端返回 401 → 只发 1 次请求，不做任何协商重试
test('服务端返回 401 时只发起 1 次请求并返回 401 失败结果', async () => {
    const env = loadBackground({
        storage: { hermesBaseUrl: 'http://127.0.0.1:9001', hermesToken: 't' },
        fetchQueue: [{ ok: false, status: 401, text: '{"error":"unauthenticated"}' }]
    });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    assert.equal(env.fetchCalls.length, 1, '401 时应恰好发起 1 次请求，不做协商重试');
    assert.equal(env.fetchCalls[0].headers.Authorization, 'Bearer t', '唯一请求应为 Bearer 认证');
    assert.equal(result.ok, false, '401 时 ok 应为 false');
    assert.equal(result.status, 401, '应返回 status 401');
    assert.equal(result.diag.authTried.length, 1, 'diag.authTried 应只记录 1 个方案');
    assert.equal(result.diag.authTried[0], 'bearer', 'diag.authTried 应为 bearer');
    assert.equal(result.diag.authScheme, 'bearer', 'diag.authScheme 应为 bearer');
});

// 用例 d（替代原 stored scheme 优先）：storage 残留 hermesAuthScheme 不影响请求头
test('storage 中残留的 hermesAuthScheme 不影响请求头，仍发送 Bearer 认证', async () => {
    const env = loadBackground({
        storage: { hermesBaseUrl: 'http://127.0.0.1:9001', hermesToken: 't', hermesAuthScheme: 'x-api-key' },
        fetchQueue: [{ ok: true, status: 200, text: '{"ok":true}' }]
    });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    assert.equal(env.fetchCalls.length, 1, '只应发起 1 次请求');
    assert.equal(env.fetchCalls[0].headers.Authorization, 'Bearer t',
        '残留 hermesAuthScheme 不应改变请求头，应为 Bearer <token>');
    assert.equal(env.fetchCalls[0].headers['X-API-Key'], undefined, '不应发送 X-API-Key 头');
    assert.equal(result.diag.authScheme, 'bearer', 'diag.authScheme 应为 bearer');
});

// 用例 e：非 401（如 400）直接返回，不重试
test('服务端返回 400 时直接返回且不重试', async () => {
    const env = loadBackground({
        storage: { hermesBaseUrl: 'http://127.0.0.1:9001', hermesToken: 't' },
        fetchQueue: [{ ok: false, status: 400, text: '{"error":"bad request"}' }]
    });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    assert.equal(env.fetchCalls.length, 1, '400 时应恰好发起 1 次请求，不重试');
    assert.equal(result.ok, false, '400 时 ok 应为 false');
    assert.equal(result.status, 400, '应返回 status 400');
    assert.equal(env.setCalls.length, 0, '失败时不应写入任何 storage 键');
});

// 用例 f（替代原「成功后写 scheme」）：成功路径不再写入 hermesAuthScheme
test('成功路径下 storage.local.set 不写入 hermesAuthScheme', async () => {
    const env = loadBackground({
        storage: { hermesBaseUrl: 'http://127.0.0.1:9001', hermesToken: 't' },
        fetchQueue: [{ ok: true, status: 200, text: '{"ok":true}' }]
    });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    assert.equal(result.ok, true, '成功时 ok 应为 true');
    assert.equal(env.setCalls.length, 0, '成功路径不应调用 storage.local.set');
    env.setCalls.forEach((obj) => {
        assert.ok(!Object.prototype.hasOwnProperty.call(obj, 'hermesAuthScheme'),
            'storage 写入不应包含 hermesAuthScheme 键');
    });
});

// 用例 g：token 归一化 —— 去零宽字符与首尾空白
test('token 含零宽字符与首尾空白时被归一化后发送', async () => {
    const env = loadBackground({
        storage: { hermesBaseUrl: 'http://127.0.0.1:9001', hermesToken: '\u200B  abc123  \uFEFF' },
        fetchQueue: [{ ok: true, status: 200, text: '{"ok":true}' }]
    });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    assert.equal(env.fetchCalls[0].headers.Authorization, 'Bearer abc123',
        'Authorization 应为归一化后的 Bearer abc123');
    assert.equal(result.diag.tokenLength, 6, '归一化后 token 长度应为 6');
});

// 用例 h：diag 不泄露 token 明文
test('diag 序列化后不包含 token 明文', async () => {
    const env = loadBackground({
        storage: { hermesBaseUrl: 'http://127.0.0.1:9001', hermesToken: 'super-secret-token-xyz' },
        fetchQueue: [{ ok: true, status: 200, text: '{"ok":true}' }]
    });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    const serialized = JSON.stringify(result.diag);
    assert.ok(!serialized.includes('super-secret-token-xyz'), 'diag 不得包含 token 明文');
    assert.equal(serialized.includes('super'), false, 'diag 不得包含 token 片段');
});

// 用例 i：baseUrl 归一化 —— 去尾斜杠与尾部空白
test('baseUrl 含尾斜杠与尾部空白时被归一化为正确请求 URL', async () => {
    const env = loadBackground({
        storage: { hermesBaseUrl: 'http://localhost:9001/  ', hermesToken: 't' },
        fetchQueue: [{ ok: true, status: 200, text: '{"ok":true}' }]
    });

    const result = await env.dispatch({ action: 'hermesImportSource', payload: PAYLOAD });

    assert.equal(env.fetchCalls[0].url, 'http://localhost:9001/api/sources/import',
        '归一化后请求 URL 应为 http://localhost:9001/api/sources/import');
    assert.equal(result.ok, true, '请求应成功');
});