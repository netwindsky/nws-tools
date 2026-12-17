'use strict';

// 测试辅助：把 js/app/background/background.js 读入 node:vm 自定义 context 执行，
// 注入 chrome / fetch 桩，捕获 runtime.onMessage 监听器供测试直接驱动。
// 不引入任何 npm 依赖，仅使用 node 内置模块。

const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const BACKGROUND_SOURCE_PATH = path.resolve(__dirname, '..', '..', 'js', 'app', 'background', 'background.js');

// 宽容 Proxy 桩：任意属性访问都返回自身（可调用、可继续链式、可被 new），
// 兜住测试路径未触达的 chrome API（tabs/alarms/action/sidePanel/scripting 等），
// 使 background.js 顶层执行不抛 ReferenceError/TypeError。
function createPermissiveStub() {
    const fn = function () { return proxy; };
    const proxy = new Proxy(fn, {
        get(_target, prop) {
            if (prop === Symbol.toPrimitive) return () => '[stub]';
            return proxy;
        },
        apply() { return proxy; },
        construct() { return proxy; }
    });
    return proxy;
}

// 构造 fetch 响应对象：{ ok, status, text: async () => string }
function createResponse(spec) {
    return {
        ok: !!spec.ok,
        status: spec.status,
        text: async () => (spec.text === undefined ? '' : spec.text)
    };
}

/**
 * 加载 background.js 到隔离的 vm context。
 * @param {object} options
 * @param {object} options.storage     chrome.storage.local 的初始数据
 * @param {Array}  options.fetchQueue  按顺序消费的响应规格数组 { ok, status, text }；
 *                                     队列耗尽后兜底返回 401（多余请求会体现在 fetchCalls 计数上）
 * @returns {{ dispatch, fetchCalls, setCalls, logs }}
 */
function loadBackground({ storage = {}, fetchQueue = [] } = {}) {
    const fetchCalls = [];
    const setCalls = [];
    const logs = [];
    let messageListener = null;

    // fetch 桩：记录 url/method/headers/body，立即返回（不真正等待 10s 超时）
    const fetchStub = function (url, init) {
        fetchCalls.push({
            url: url,
            method: init ? init.method : undefined,
            // 归一化为宿主对象：vm context 内的对象原型与宿主不同，
            // 直接记录会导致 assert.deepEqual 因原型差异失败
            headers: init && init.headers ? Object.assign({}, init.headers) : undefined,
            body: init ? init.body : undefined
        });
        const spec = fetchQueue.length > 0
            ? fetchQueue.shift()
            : { ok: false, status: 401, text: '' };
        return Promise.resolve(createResponse(spec));
    };

    // storage 桩：get 同时支持回调与 Promise 两种调用形式；set 记录写入
    const storageStub = {
        local: {
            get: function (keys, callback) {
                const data = {};
                const keyList = Array.isArray(keys) ? keys : [keys];
                keyList.forEach((key) => {
                    if (Object.prototype.hasOwnProperty.call(storage, key)) {
                        data[key] = storage[key];
                    }
                });
                if (typeof callback === 'function') {
                    callback(data);
                    return undefined;
                }
                return Promise.resolve(data);
            },
            set: function (obj, callback) {
                setCalls.push(obj);
                if (typeof callback === 'function') callback();
                return Promise.resolve();
            }
        },
        onChanged: { addListener: function () {} }
    };

    // runtime 桩：捕获 onMessage 监听器；getURL 原样返回路径
    const runtimeStub = {
        getURL: function (p) { return p; },
        onMessage: { addListener: function (fn) { messageListener = fn; } },
        onInstalled: { addListener: function () {} },
        onStartup: { addListener: function () {} },
        lastError: null
    };

    const permissive = createPermissiveStub();
    const chromeStub = new Proxy({}, {
        get(_target, prop) {
            if (prop === 'storage') return storageStub;
            if (prop === 'runtime') return runtimeStub;
            return permissive;
        }
    });

    // console 桩：记录日志，便于断言 token 不进日志；避免污染测试输出
    const consoleStub = {
        log: function (...args) { logs.push(args.map(String).join(' ')); },
        warn: function (...args) { logs.push(args.map(String).join(' ')); },
        error: function (...args) { logs.push(args.map(String).join(' ')); }
    };

    const context = vm.createContext({
        chrome: chromeStub,
        fetch: fetchStub,
        AbortController: AbortController,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        console: consoleStub,
        // background.js 顶层调用 self.importScripts(...)（SW 全局函数），
        // vm 里无此函数，提供空桩即可（i18n 脚本不参与本测试路径）
        importScripts: function () {}
    });
    // background.js 顶层使用 self.importScripts(...)，在 vm 里把 self 指向全局
    vm.runInContext('self = globalThis;', context);
    vm.runInContext(fs.readFileSync(BACKGROUND_SOURCE_PATH, 'utf8'), context, { filename: 'background.js' });

    /**
     * 通过真实消息分发入口驱动：调用捕获到的 onMessage 监听器，
     * 把 sendResponse 回调 Promise 化。
     */
    function dispatch(message) {
        if (typeof messageListener !== 'function') {
            throw new Error('未捕获到 chrome.runtime.onMessage 监听器');
        }
        return new Promise((resolve) => {
            messageListener(message, {}, resolve);
        });
    }

    return { dispatch, fetchCalls, setCalls, logs };
}

module.exports = { loadBackground, createResponse, BACKGROUND_SOURCE_PATH };