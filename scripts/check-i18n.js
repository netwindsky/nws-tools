#!/usr/bin/env node
/**
 * Verify i18n integrity for the NWS Tools extension.
 *
 * Checks:
 *   (a) zh_CN and en locale key sets are identical;
 *   (b) js/i18n/catalog.js matches both locales (keys and message values);
 *   (c) static i18n references in js and html files all resolve to a known key.
 *       to a known key. Recognized reference forms:
 *         t('key'), T('key'), msg('key'), chrome.i18n.getMessage('key'),
 *         data-i18n="key", data-i18n-<suffix>="key"
 *       Dynamic keys (template literals containing ${) are skipped.
 *
 * Exit code 1 with a printed report when any check fails.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function loadLocale(locale) {
    const file = path.join(ROOT, '_locales', locale, 'messages.json');
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw);
}

const zh = loadLocale('zh_CN');
const en = loadLocale('en');
const zhKeys = new Set(Object.keys(zh));
const enKeys = new Set(Object.keys(en));

let failures = 0;

// ---------------------------------------------------------------------------
// (a) locale key parity
// ---------------------------------------------------------------------------
const missingInZh = [...enKeys].filter(key => !zhKeys.has(key));
const missingInEn = [...zhKeys].filter(key => !enKeys.has(key));
if (missingInZh.length > 0 || missingInEn.length > 0) {
    failures += 1;
    console.error('[i18n:check] FAIL locale key mismatch (zh_CN: ' + zhKeys.size + ', en: ' + enKeys.size + ')');
    for (const key of missingInZh) console.error('  - missing in zh_CN: ' + key);
    for (const key of missingInEn) console.error('  - missing in en: ' + key);
}

// ---------------------------------------------------------------------------
// (b) catalog vs locales
// ---------------------------------------------------------------------------
const catalogFile = path.join(ROOT, 'js', 'i18n', 'catalog.js');
if (!fs.existsSync(catalogFile)) {
    failures += 1;
    console.error('[i18n:check] FAIL js/i18n/catalog.js does not exist (run npm run i18n:build)');
} else {
    const sandbox = { window: {}, globalThis: null };
    sandbox.globalThis = sandbox;
    const vm = require('vm');
    vm.runInNewContext(fs.readFileSync(catalogFile, 'utf8'), sandbox);
    const catalog = sandbox.window.NWSMessages || sandbox.globalThis.NWSMessages;
    if (!catalog || typeof catalog !== 'object') {
        failures += 1;
        console.error('[i18n:check] FAIL catalog.js did not set window.NWSMessages');
    } else {
        const catalogKeys = new Set(Object.keys(catalog.zh_CN || {}));
        const enCatalogKeys = new Set(Object.keys(catalog.en || {}));
        const valueErrors = [];
        for (const [key, localeValue] of Object.entries(zh)) {
            const entry = catalog.zh_CN && catalog.zh_CN[key];
            const expected = typeof localeValue.message === 'string' ? localeValue.message : undefined;
            if (!catalogKeys.has(key)) {
                valueErrors.push(`zh_CN missing key "${key}"`);
            } else if (entry !== expected) {
                valueErrors.push(`zh_CN key "${key}" value mismatch: catalog=${JSON.stringify(entry)} locale=${JSON.stringify(expected)}`);
            }
        }
        for (const [key, localeValue] of Object.entries(en)) {
            const entry = catalog.en && catalog.en[key];
            const expected = typeof localeValue.message === 'string' ? localeValue.message : undefined;
            if (!enCatalogKeys.has(key)) {
                valueErrors.push(`en missing key "${key}"`);
            } else if (entry !== expected) {
                valueErrors.push(`en key "${key}" value mismatch: catalog=${JSON.stringify(entry)} locale=${JSON.stringify(expected)}`);
            }
        }
        for (const key of catalogKeys) {
            if (!zhKeys.has(key)) valueErrors.push(`zh_CN catalog has extra key "${key}"`);
        }
        for (const key of enCatalogKeys) {
            if (!enKeys.has(key)) valueErrors.push(`en catalog has extra key "${key}"`);
        }
        if (valueErrors.length > 0) {
            failures += 1;
            console.error('[i18n:check] FAIL catalog does not match locales:');
            for (const message of valueErrors) console.error('  - ' + message);
        }
    }
}

// ---------------------------------------------------------------------------
// (c) static reference scan
// ---------------------------------------------------------------------------
function walk(dir, out) {
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
            walk(full, out);
        } else if (/\.(js|html)$/i.test(name)) {
            out.push(full);
        }
    }
    return out;
}

const jsFiles = walk(path.join(ROOT, 'js'), []);
const htmlFiles = walk(path.join(ROOT, 'html'), []);
const files = jsFiles.concat(htmlFiles);

const knownKeys = new Set([...zhKeys, ...enKeys]);

// Skip lines containing template interpolation - the key is dynamic.
const isDynamic = (line) => line.includes('${');

const callPattern = /\b(?:t|T|msg)\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
const getMessagePattern = /getMessage\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
const attrPattern = /data-i18n(?:-[a-z0-9-]+)?\s*=\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/gi;

const missing = [];
let referenceCount = 0;

for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    for (const line of content.split(/\r?\n/)) {
        if (isDynamic(line)) continue;
        const patterns = rel.endsWith('.js')
            ? [callPattern, getMessagePattern, attrPattern]
            : [attrPattern];
        for (const pattern of patterns) {
            pattern.lastIndex = 0;
            let match;
            while ((match = pattern.exec(line)) !== null) {
                const key = match[2];
                if (!key) continue;
                referenceCount += 1;
                if (!knownKeys.has(key)) {
                    missing.push({ rel, key });
                }
            }
        }
    }
}

if (missing.length > 0) {
    failures += 1;
    console.error('[i18n:check] FAIL missing i18n keys:');
    for (const item of missing) {
        console.error(`  - ${item.rel}: "${item.key}"`);
    }
}

console.log(`[i18n:check] files scanned: ${files.length} (js: ${jsFiles.length}, html: ${htmlFiles.length})`);
console.log(`[i18n:check] static references: ${referenceCount}, known keys: ${knownKeys.size}`);
if (failures > 0) {
    console.error(`[i18n:check] ${failures} check(s) failed`);
    process.exit(1);
}
console.log('[i18n:check] OK');