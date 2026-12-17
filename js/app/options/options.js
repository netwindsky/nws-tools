const storage = chrome?.storage?.sync;
const getEl = (id) => document.getElementById(id);
const i18nService = window.I18nService || window.NWSModules?.get?.('I18nService');
const t = (key, placeholders, fallback = '') => {
    try {
        if (i18nService && typeof i18nService.t === 'function') {
            const value = i18nService.t(key, placeholders, fallback);
            if (value) return value;
        }
        if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
            const message = chrome.i18n.getMessage(key);
            if (message) return message;
        }
    } catch (error) {
        return fallback || key;
    }
    return fallback || key;
};

const getValue = (id) => {
    const el = getEl(id);
    return el ? el.value : '';
};

const getChecked = (id) => {
    const el = getEl(id);
    return Boolean(el?.checked);
};

const setValue = (id, value) => {
    const el = getEl(id);
    if (el && value !== undefined && value !== null) {
        el.value = value;
    }
};

const setChecked = (id, value) => {
    const el = getEl(id);
    if (el && typeof value === 'boolean') {
        el.checked = value;
    }
};

const setConfig = async (key, value) => {
    if (storage) {
        return await new Promise(resolve => {
            storage.set({ [key]: value }, () => resolve(true));
        });
    }
    localStorage.setItem(key, JSON.stringify(value));
    return true;
};

const getConfig = async (keys) => {
    if (storage) {
        return await new Promise(resolve => storage.get(keys, resolve));
    }
    const result = {};
    keys.forEach(key => {
        const raw = localStorage.getItem(key);
        if (raw) {
            result[key] = JSON.parse(raw);
        }
    });
    return result;
};

// ===== 抓取源设置：chrome.storage.local 读写（无回退，环境缺失时安全降级） =====
const localStore = () => (typeof chrome !== 'undefined' ? chrome.storage?.local : null);

const getLocal = async (keys) => {
    const store = localStore();
    if (!store) return {};
    return await new Promise(resolve => store.get(keys, resolve));
};

const setLocal = async (key, value) => {
    const store = localStore();
    if (!store) return false;
    await new Promise(resolve => store.set({ [key]: value }, () => resolve(true)));
    return true;
};

const SOURCE_AI_DEFAULTS = { enabled: true, model: '', sendSamples: false, adoptThreshold: 0.8 };

const normalizeSourceAiSettings = (raw) => {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: typeof source.enabled === 'boolean' ? source.enabled : SOURCE_AI_DEFAULTS.enabled,
        model: typeof source.model === 'string' ? source.model : SOURCE_AI_DEFAULTS.model,
        sendSamples: typeof source.sendSamples === 'boolean' ? source.sendSamples : SOURCE_AI_DEFAULTS.sendSamples,
        adoptThreshold: Number.isFinite(source.adoptThreshold) ? source.adoptThreshold : SOURCE_AI_DEFAULTS.adoptThreshold
    };
};

// 更新抓取源 AI 模型下拉：首项恒为「自动」（value=''），其余为 modelname
const updateCrawlerAiModelOptions = (preferred = '') => {
    const select = getEl('crawler-ai-model');
    if (!select) return;

    select.innerHTML = '';

    const autoOption = document.createElement('option');
    autoOption.value = '';
    autoOption.setAttribute('data-i18n', 'option_crawler_ai_model_auto');
    autoOption.textContent = t('option_crawler_ai_model_auto', null, '自动（第一个已配置模型）');
    select.appendChild(autoOption);

    getModels().forEach(model => {
        const option = document.createElement('option');
        option.value = model.modelname;
        option.textContent = model.modelname;
        select.appendChild(option);
    });

    select.value = preferred;
    if (select.value !== preferred) select.value = '';
};

const saveSourceAiSettings = async () => {
    const raw = await getConfig(['sourceAiSettings']);
    const existing = normalizeSourceAiSettings(raw.sourceAiSettings);
    const threshold = parseFloat(getValue('crawler-ai-threshold'));
    await setConfig('sourceAiSettings', {
        ...existing,
        enabled: getChecked('crawler-ai-enabled'),
        model: getValue('crawler-ai-model'),
        sendSamples: getChecked('crawler-ai-samples'),
        adoptThreshold: Number.isFinite(threshold) ? threshold : existing.adoptThreshold
    });
};

const loadSourceAiSettings = async () => {
    const raw = await getConfig(['sourceAiSettings']);
    const settings = normalizeSourceAiSettings(raw.sourceAiSettings);
    setChecked('crawler-ai-enabled', settings.enabled);
    setChecked('crawler-ai-samples', settings.sendSamples);
    updateCrawlerAiModelOptions(settings.model);
    setValue('crawler-ai-threshold', String(settings.adoptThreshold));
};

const bindCrawlerAiHandlers = () => {
    ['crawler-ai-enabled', 'crawler-ai-model', 'crawler-ai-samples', 'crawler-ai-threshold'].forEach(id => {
        const el = getEl(id);
        if (el) el.addEventListener('change', saveSourceAiSettings);
    });
};

const renderCrawlerConnectionHint = (baseUrl, token) => {
    const hint = getEl('crawler-connection-hint');
    if (!hint) return;
    const url = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    if (!url) {
        hint.textContent = t('crawler_conn_hint_unconfigured', null, '未配置');
        return;
    }
    let host = url;
    try {
        host = new URL(url).host || url;
    } catch (error) {
        // URL 解析失败时直接显示原始值
    }
    const tokenNote = token ? '' : t('crawler_conn_hint_no_token', null, '（未配置 Token）');
    hint.textContent = t('crawler_conn_hint_configured', [host + tokenNote], `已配置：${host}${tokenNote}`);
};

const bindCrawlerConnectionHandler = () => {
    const saveBtn = getEl('save-crawler-connection');
    if (!saveBtn) return;
    saveBtn.addEventListener('click', async () => {
        const baseUrl = getValue('crawler-baseurl').trim().replace(/\/+$/, '');
        const token = getValue('crawler-token').trim();

        if (!baseUrl && !token) {
            await setLocal('hermesBaseUrl', '');
            await setLocal('hermesToken', '');
            renderCrawlerConnectionHint('', '');
            showToast(t('crawler_conn_cleared', null, '连接信息已清空，状态：未配置'));
            return;
        }

        if (!baseUrl && token) {
            showToast(t('crawler_conn_baseurl_required', null, '请填写服务地址'), 'error');
            return;
        }

        if (baseUrl) {
            let parsed;
            try {
                parsed = new URL(baseUrl);
            } catch (error) {
                showToast(t('crawler_conn_invalid_url', null, '服务地址格式不正确'), 'error');
                return;
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                showToast(t('crawler_conn_invalid_url', null, '服务地址格式不正确'), 'error');
                return;
            }
        }

        await setLocal('hermesBaseUrl', baseUrl);
        await setLocal('hermesToken', token);
        renderCrawlerConnectionHint(baseUrl, token);
        showToast(t('crawler_conn_saved', null, '连接信息已保存'));
    });
};

const bindCrawlerTokenToggleHandler = () => {
    const tokenInput = getEl('crawler-token');
    const toggleBtn = getEl('crawler-token-toggle');
    if (!tokenInput || !toggleBtn) return;
    // Token 明文切换：只改输入 type 与按钮文案/aria，不触发 storage 写入
    toggleBtn.addEventListener('click', () => {
        const show = tokenInput.type === 'password';
        tokenInput.type = show ? 'text' : 'password';
        toggleBtn.textContent = show ? t('sb_token_hide', null, '隐藏') : t('sb_token_show', null, '显示');
        toggleBtn.setAttribute('aria-pressed', String(show));
        toggleBtn.setAttribute('title', t('sb_token_toggle_title', null, '显示或隐藏 Token'));
    });
};

const CRAWLER_IMPORT_LIMIT = 20;

const formatImportTime = (timestamp) => {
    const num = Number(timestamp);
    if (!Number.isFinite(num) || num <= 0) return t('crawler_history_time_unknown', null, '未知时间');
    try {
        return new Date(num).toLocaleString();
    } catch (error) {
        return t('crawler_history_time_unknown', null, '未知时间');
    }
};

// 渲染导入记录：记录结构见 js/app/panel/source-builder.js recordLocalImport；
// 只展示 name/source_id/job_id/scheduled/imported_at，绝不渲染任何凭据类字段
const renderCrawlerImportHistory = async () => {
    const list = getEl('crawler-import-history');
    if (!list) return;

    const raw = await getLocal('nws_imported_sources');
    const stored = Array.isArray(raw.nws_imported_sources) ? raw.nws_imported_sources : [];
    const entries = stored
        .filter(item => item && typeof item === 'object')
        .slice(0, CRAWLER_IMPORT_LIMIT);

    list.innerHTML = '';

    if (entries.length === 0) {
        const empty = document.createElement('li');
        empty.className = 'nws-options-blacklist-empty';
        empty.textContent = t('crawler_history_empty', null, '暂无导入记录');
        list.appendChild(empty);
        return;
    }

    entries.forEach(entry => {
        const li = document.createElement('li');
        li.className = 'nws-options-blacklist-item';

        const name = document.createElement('span');
        name.className = 'nws-options-blacklist-item-name';
        const sourceName = typeof entry.name === 'string' && entry.name.trim()
            ? entry.name.trim()
            : t('crawler_history_name_missing', null, '未命名');
        const jobId = typeof entry.job_id === 'string' && entry.job_id.trim()
            ? ` · #${entry.job_id.trim()}`
            : '';
        const scheduled = entry.scheduled
            ? ` · ${t('crawler_history_scheduled', null, '已排期')}`
            : '';
        name.textContent = `${sourceName}${jobId}${scheduled}`;

        const time = document.createElement('span');
        time.className = 'nws-options-model-detail';
        time.textContent = formatImportTime(entry.imported_at);

        li.appendChild(name);
        li.appendChild(time);
        list.appendChild(li);
    });
};

const bindCrawlerHistoryHandlers = () => {
    const clearBtn = getEl('crawler-clear-history');
    if (!clearBtn) return;
    clearBtn.addEventListener('click', async () => {
        const message = t('confirm_crawler_history_clear', null, '确定要清空导入记录吗？此操作不可撤销。');
        if (!window.confirm(message)) return;
        await setLocal('nws_imported_sources', []);
        await renderCrawlerImportHistory();
        showToast(t('crawler_history_cleared', null, '导入记录已清空'));
    });
};

const bindCrawlerHandlers = () => {
    bindCrawlerConnectionHandler();
    bindCrawlerTokenToggleHandler();
    bindCrawlerAiHandlers();
    bindCrawlerHistoryHandlers();
};

const loadCrawlerSettings = async () => {
    try {
        const raw = await getLocal(['hermesBaseUrl', 'hermesToken']);
        setValue('crawler-baseurl', typeof raw.hermesBaseUrl === 'string' ? raw.hermesBaseUrl : '');
        setValue('crawler-token', typeof raw.hermesToken === 'string' ? raw.hermesToken : '');
        renderCrawlerConnectionHint(raw.hermesBaseUrl, raw.hermesToken);
        await loadSourceAiSettings();
        await renderCrawlerImportHistory();
    } catch (error) {
        console.error('[Options] 加载抓取源设置失败:', error);
    }
};

const mapTargetLanguageToCode = (targetLanguage) => {
    if (!targetLanguage) return '';
    const normalized = String(targetLanguage).toLowerCase();
    if (normalized.includes('中文') || normalized.includes('chinese') || normalized.includes('zh')) return 'zh';
    if (normalized.includes('english') || normalized.includes('en')) return 'en';
    if (normalized.includes('日本語') || normalized.includes('ja')) return 'ja';
    if (normalized.includes('한국어') || normalized.includes('ko')) return 'ko';
    return '';
};

const TOAST_ICON_SUCCESS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/></svg>';
const TOAST_ICON_ERROR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/></svg>';

const showToast = (message, type = 'success') => {
    const toast = getEl('toast');
    const icon = getEl('toast-icon');
    const msg = getEl('toast-message');
    if (!toast || !icon || !msg) return;
    toast.className = `nws-toast show ${type}`;
    toast.hidden = false;
    icon.innerHTML = type === 'success' ? TOAST_ICON_SUCCESS : TOAST_ICON_ERROR;
    msg.textContent = message;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
        toast.classList.remove('show');
        toast.hidden = true;
    }, 3000);
};

const setButtonState = (button, state) => {
    if (!button) return;
    if (!button.dataset.originalHtml) {
        button.dataset.originalHtml = button.innerHTML;
    }
    if (state === 'loading') {
        const loadingText = t('options_saving_loading', null, '保存中...');
        button.innerHTML = `<span>${loadingText}</span>`;
        button.disabled = true;
    } else if (state === 'saved') {
        const savedText = t('options_saving_saved', null, '已保存');
        button.innerHTML = `<span>${savedText}</span>`;
        button.disabled = true;
    } else if (state === 'restore') {
        button.innerHTML = button.dataset.originalHtml;
        button.disabled = false;
    }
};

const applyI18n = () => {
    if (window.UII18n && typeof window.UII18n.apply === 'function') {
        window.UII18n.apply(document);
        return;
    }
    const elements = document.querySelectorAll('[data-i18n]');
    elements.forEach(el => {
        const key = el.getAttribute('data-i18n');
        const text = t(key, null, el.textContent);
        if (text) el.textContent = text;
    });

    const placeholders = document.querySelectorAll('[data-i18n-placeholder]');
    placeholders.forEach(el => {
        const key = el.getAttribute('data-i18n-placeholder');
        const text = t(key, null, el.placeholder);
        if (text) el.placeholder = text;
    });
};

const handleSave = async (button, saveFn) => {
    if (!button) return;
    setButtonState(button, 'loading');
    try {
        await saveFn();
        setButtonState(button, 'saved');
        showToast(t('toast_save_success', null, '设置已保存'));
    } catch (error) {
        showToast(t('toast_save_error', null, '保存失败，请稍后再试'), 'error');
    } finally {
        setTimeout(() => setButtonState(button, 'restore'), 2000);
    }
};

let currentBlacklist = [];
const normalizeBlacklist = (list) => {
    const normalized = (Array.isArray(list) ? list : [])
        .map(item => String(item).trim())
        .filter(item => item);
    return Array.from(new Set(normalized));
};

// AI 模型管理
let aiModelList = [];
let currentEditingIndex = -1;
// 翻译默认模型的快照（用于总结模型下拉的兜底解析），由 loadSavedSettings 写入
let translationDefaultModelName = '';
// 用户是否手动改过总结模型；未改过且从未有 summarySettings 时不主动创建该项
let summarySelectionTouched = false;

const normalizeAIModels = (list) => {
    if (!Array.isArray(list)) return [];
    return list.filter(model => model && typeof model === 'object');
};

// 读取当前模型列表（aiModelSettings.models 的内存镜像），过滤非法项
const getModels = () => (Array.isArray(aiModelList) ? aiModelList : [])
    .filter(model => model && typeof model === 'object'
        && typeof model.modelname === 'string' && model.modelname.trim());

// 计算有效的默认模型名：preferred 命中则原样返回，否则回退首个模型，无模型返回 ''
const resolveDefaultModelName = (models, preferred) => {
    const list = Array.isArray(models) ? models : [];
    const name = typeof preferred === 'string' ? preferred.trim() : '';
    if (name && list.some(model => model.modelname === name)) return name;
    if (list.length > 0) return list[0].modelname;
    return '';
};

const getAIModelFormData = () => ({
    basename: getValue('ai-model-name').trim(),
    baseurl: getValue('ai-model-baseurl').trim(),
    apikey: getValue('ai-model-apikey').trim(),
    modelname: getValue('ai-model-modelname').trim()
});

const setAIModelFormData = (model) => {
    setValue('ai-model-name', model?.basename || '');
    setValue('ai-model-baseurl', model?.baseurl || '');
    setValue('ai-model-apikey', model?.apikey || '');
    setValue('ai-model-modelname', model?.modelname || '');
};

const clearAIModelForm = () => {
    setValue('ai-model-name', '');
    setValue('ai-model-baseurl', '');
    setValue('ai-model-apikey', '');
    setValue('ai-model-modelname', '');
    setValue('ai-model-edit-index', '');
    currentEditingIndex = -1;
};

const validateAIModel = (model) => {
    if (!model.basename) return t('validate_model_name_required', null, '请输入模型名称');
    if (!model.baseurl) return t('validate_api_endpoint_required', null, '请输入 API 节点地址');
    if (!model.apikey) return t('validate_api_key_required', null, '请输入 API 密钥');
    if (!model.modelname) return t('validate_model_identifier_required', null, '请输入模型标识');
    return null;
};

const showAIModelForm = (isEdit = false) => {
    const form = getEl('ai-model-form');
    const addSection = getEl('ai-model-add-section');
    if (form) form.classList.add('show');
    if (addSection) addSection.hidden = true;
    if (!isEdit) clearAIModelForm();
};

const hideAIModelForm = () => {
    const form = getEl('ai-model-form');
    const addSection = getEl('ai-model-add-section');
    if (form) form.classList.remove('show');
    if (addSection) addSection.hidden = false;
    clearAIModelForm();
};

const ICON_EDIT = '<svg class="nws-icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M14 6l4 4"/></svg>';
const ICON_DELETE = '<svg class="nws-icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';

const renderAIModelList = () => {
    const list = getEl('ai-model-list');
    if (!list) return;

    list.innerHTML = '';

    if (aiModelList.length === 0) {
        const empty = document.createElement('li');
        empty.className = 'nws-options-empty';
        empty.textContent = t('msg_no_models', null, '暂无配置模型，点击下方按钮添加');
        list.appendChild(empty);
        return;
    }

    aiModelList.forEach((model, index) => {
        const li = document.createElement('li');
        li.className = 'nws-options-model-item';

        const info = document.createElement('div');
        info.className = 'nws-options-model-info';

        const name = document.createElement('div');
        name.className = 'nws-options-model-name';
        name.textContent = model.basename || '';

        const details = document.createElement('div');
        details.className = 'nws-options-model-details';

        const urlDetail = document.createElement('span');
        urlDetail.className = 'nws-options-model-detail';
        urlDetail.textContent = truncateUrl(model.baseurl);

        const modelDetail = document.createElement('span');
        modelDetail.className = 'nws-options-model-detail';
        modelDetail.textContent = model.modelname || '';

        details.appendChild(urlDetail);
        details.appendChild(modelDetail);
        info.appendChild(name);
        info.appendChild(details);

        const actions = document.createElement('div');
        actions.className = 'nws-options-model-actions';

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'nws-options-icon-btn nws-options-icon-btn-edit';
        editBtn.dataset.index = String(index);
        editBtn.title = t('btn_edit_model', null, '编辑');
        editBtn.setAttribute('aria-label', t('btn_edit_model', null, '编辑'));
        editBtn.innerHTML = ICON_EDIT;

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'nws-options-icon-btn';
        deleteBtn.dataset.index = String(index);
        deleteBtn.title = t('btn_delete_model', null, '删除');
        deleteBtn.setAttribute('aria-label', t('btn_delete_model', null, '删除'));
        deleteBtn.innerHTML = ICON_DELETE;

        editBtn.addEventListener('click', () => editAIModel(index));
        deleteBtn.addEventListener('click', () => deleteAIModel(index));

        actions.appendChild(editBtn);
        actions.appendChild(deleteBtn);
        li.appendChild(info);
        li.appendChild(actions);
        list.appendChild(li);
    });
};

const truncateUrl = (url, maxLength = 30) => {
    if (!url) return '';
    if (url.length <= maxLength) return url;
    return url.substring(0, maxLength) + '...';
};

const editAIModel = (index) => {
    if (index < 0 || index >= aiModelList.length) return;
    const model = aiModelList[index];
    currentEditingIndex = index;
    setAIModelFormData(model);
    setValue('ai-model-edit-index', index);
    showAIModelForm(true);
};

const deleteAIModel = async (index) => {
    if (index < 0 || index >= aiModelList.length) return;

    const modelName = aiModelList[index].basename;
    const confirmMsg = t('msg_confirm_delete_model', modelName, `确定要删除模型 "${modelName}" 吗？`);
    if (!confirm(confirmMsg)) return;

    aiModelList.splice(index, 1);

    await saveAIModelConfig();
    renderAIModelList();
    showToast(t('msg_model_deleted', null, '模型已删除'));

    // 更新默认翻译模型下拉选项：以 storage 中已重算的 defaultModel 为准，失效时回退首个模型
    const config = await getConfig(['translationSettings', 'TranslationModule']);
    const storedDefault = (config.translationSettings && config.translationSettings.defaultModel)
        || (config.TranslationModule && config.TranslationModule.defaultModel)
        || '';
    updateDefaultModelOptions(resolveDefaultModelName(getModels(), storedDefault));
    // 总结模型下拉同步刷新：优先保留当前仍有效的值
    updateSummaryModelOptions(getModels(), getValue('summary-model'));
    // 抓取源 AI 模型下拉同步刷新：当前值失效时回退「自动」
    updateCrawlerAiModelOptions(getValue('crawler-ai-model'));
};

const saveAIModel = async () => {
    const model = getAIModelFormData();
    const error = validateAIModel(model);
    if (error) {
        showToast(error, 'error');
        return;
    }

    if (currentEditingIndex >= 0) {
        // 编辑模式
        aiModelList[currentEditingIndex] = model;
        showToast(t('msg_model_updated', null, '模型已更新'));
    } else {
        // 添加模式
        aiModelList.push(model);
        showToast(t('msg_model_added', null, '模型已添加'));
    }

    await saveAIModelConfig();
    hideAIModelForm();
    renderAIModelList();

    // 更新默认翻译模型下拉选项：以 storage 中已重算的 defaultModel 为准
    const config = await getConfig(['translationSettings', 'TranslationModule']);
    const storedDefault = (config.translationSettings && config.translationSettings.defaultModel)
        || (config.TranslationModule && config.TranslationModule.defaultModel)
        || '';
    updateDefaultModelOptions(resolveDefaultModelName(getModels(), storedDefault));
    // 总结模型下拉同步刷新：优先保留当前仍有效的值
    updateSummaryModelOptions(getModels(), getValue('summary-model'));
    // 抓取源 AI 模型下拉同步刷新：当前值失效时回退「自动」
    updateCrawlerAiModelOptions(getValue('crawler-ai-model'));
};

// 保存 AI 模型后，保证 translationSettings.defaultModel / TranslationModule.defaultModel 指向有效模型
// 仅重写 defaultModel 字段，不触碰其它翻译设置
const syncTranslationDefaultModel = async (models) => {
    const validName = resolveDefaultModelName(models, '');
    if (!validName) return;

    const config = await getConfig(['translationSettings', 'TranslationModule']);
    const translationSettings = config.translationSettings || {};
    const resolved = resolveDefaultModelName(models, translationSettings.defaultModel);

    if (translationSettings.defaultModel !== resolved) {
        await setConfig('translationSettings', {
            ...translationSettings,
            defaultModel: resolved
        });
    }

    const existingModule = config.TranslationModule || {};
    if (existingModule.defaultModel !== resolved) {
        await setConfig('TranslationModule', {
            ...existingModule,
            defaultModel: resolved
        });
    }

    translationDefaultModelName = resolved;
};

// 保存 AI 模型后，校正 summarySettings.defaultModel：
// - 已有 summarySettings 或用户手动选过总结模型时才写，避免覆盖 SummaryModule 的 translation 回退逻辑
// - defaultModel 为空/失效时用 resolveDefaultModelName 回退；语言字段保留
const syncSummaryDefaultModel = async (models) => {
    const list = (Array.isArray(models) ? models : []).filter(model => model && typeof model === 'object'
        && typeof model.modelname === 'string' && model.modelname.trim());
    if (!list.length) return;

    const config = await getConfig(['summarySettings', 'translationSettings', 'TranslationModule']);
    const existingSummary = config.summarySettings && typeof config.summarySettings === 'object'
        ? config.summarySettings
        : null;
    if (!existingSummary && !summarySelectionTouched) return;

    const translationDefault = (config.translationSettings && config.translationSettings.defaultModel)
        || (config.TranslationModule && config.TranslationModule.defaultModel)
        || translationDefaultModelName
        || '';
    const currentDefault = existingSummary
        ? existingSummary.defaultModel
        : getValue('summary-model');
    const name = typeof currentDefault === 'string' ? currentDefault.trim() : '';
    if (name && list.some(model => model.modelname === name)) return;

    const resolved = resolveDefaultModelName(list, name || translationDefault);
    if (!resolved) return;

    const language = existingSummary && existingSummary.language
        ? existingSummary.language
        : (getValue('summary-language') || '中文');
    await setConfig('summarySettings', {
        ...(existingSummary || {}),
        defaultModel: resolved,
        language
    });
};

const saveAIModelConfig = async () => {
    await setConfig('aiModelSettings', {
        models: aiModelList
    });
    await syncTranslationDefaultModel(getModels());
    await syncSummaryDefaultModel(getModels());
};

// 更新默认翻译模型下拉选项
const updateDefaultModelOptions = (selectedValue = '') => {
    const select = getEl('default-model');
    if (!select) return;

    // 保留第一个默认选项
    const defaultOption = select.options[0];
    const defaultOptionValue = defaultOption.value;
    const defaultOptionText = defaultOption.textContent;

    // 构建新的选项列表
    const options = [];

    // 添加默认选项
    options.push({ value: defaultOptionValue, text: defaultOptionText });

    // 添加 AI 模型列表（basename 为空时显示 modelname）
    getModels().forEach(model => {
        const name = typeof model.basename === 'string' && model.basename.trim()
            ? model.basename.trim()
            : model.modelname;
        options.push({ value: model.modelname, text: name });
    });

    // 如果已保存的模型不在列表中，添加一个提示选项
    const modelExists = aiModelList.some(m => m.modelname === selectedValue);
    if (selectedValue && !modelExists) {
        const notConfigured = t('msg_model_not_configured', null, '未配置');
        options.push({ value: selectedValue, text: `${selectedValue} (${notConfigured})` });
    }

    // 重新构建 select
    select.innerHTML = '';
    options.forEach(opt => {
        const option = document.createElement('option');
        option.value = opt.value;
        option.textContent = opt.text;
        select.appendChild(option);
    });

    // 恢复选中值
    if (selectedValue) {
        select.value = selectedValue;
    }
};

// 更新总结模型下拉选项：保留占位选项（含 data-i18n），value=modelname、text=basename||modelname
const updateSummaryModelOptions = (models, preferred = '') => {
    const select = getEl('summary-model');
    if (!select) return;

    if (!select.options.length) {
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.setAttribute('data-i18n', 'option_select_model');
        placeholder.textContent = t('option_select_model', null, '请选择模型');
        select.appendChild(placeholder);
    }
    // 只清空模型选项，保留占位选项本身，避免丢失本地化属性
    while (select.options.length > 1) {
        select.remove(select.options.length - 1);
    }

    const list = (Array.isArray(models) ? models : []).filter(model => model && typeof model === 'object'
        && typeof model.modelname === 'string' && model.modelname.trim());

    list.forEach(model => {
        const option = document.createElement('option');
        option.value = model.modelname;
        const label = typeof model.basename === 'string' && model.basename.trim()
            ? model.basename.trim()
            : model.modelname;
        option.textContent = label;
        select.appendChild(option);
    });

    const valid = resolveDefaultModelName(list, preferred || translationDefaultModelName);
    select.value = valid || '';
};

// 立即合并保存总结设置：仅覆盖 defaultModel / language，保留已有字段
const saveSummarySettings = async () => {
    const config = await getConfig(['summarySettings']);
    const existing = config.summarySettings && typeof config.summarySettings === 'object'
        ? config.summarySettings
        : {};
    await setConfig('summarySettings', {
        ...existing,
        defaultModel: getValue('summary-model'),
        language: getValue('summary-language') || '中文'
    });
};

const bindSummaryHandlers = () => {
    const modelSelect = getEl('summary-model');
    if (modelSelect) {
        modelSelect.addEventListener('change', async () => {
            summarySelectionTouched = true;
            await saveSummarySettings();
        });
    }
    const languageSelect = getEl('summary-language');
    if (languageSelect) {
        languageSelect.addEventListener('change', saveSummarySettings);
    }
};

const loadAIModelSettings = async (savedDefaultModel = '') => {
    const config = await getConfig(['aiModelSettings', 'modelSettings']);

    // 加载新格式
    if (config.aiModelSettings) {
        aiModelList = normalizeAIModels(config.aiModelSettings.models);
    }

    // 兼容旧格式 - 迁移数据（缺少模型标识时不迁移，避免写入非法模型）
    if (config.modelSettings && aiModelList.length === 0) {
        const legacyModelName = typeof config.modelSettings.model === 'string'
            ? config.modelSettings.model.trim()
            : '';
        if ((config.modelSettings.apiUrl || config.modelSettings.apiKey) && legacyModelName) {
            const oldModel = {
                basename: t('msg_default_model_name', null, '默认模型'),
                baseurl: config.modelSettings.apiUrl || '',
                apikey: config.modelSettings.apiKey || '',
                modelname: legacyModelName
            };
            if (oldModel.baseurl && oldModel.apikey) {
                aiModelList.push(oldModel);
                await saveAIModelConfig();
            }
        }
    }

    renderAIModelList();

    // 更新默认翻译模型下拉选项；保存值失效时选中解析后的有效模型
    const models = getModels();
    const validSelection = models.some(m => m.modelname === savedDefaultModel)
        ? savedDefaultModel
        : resolveDefaultModelName(models, '');
    updateDefaultModelOptions(validSelection);
    // 总结模型下拉同步刷新（loadSavedSettings 会再用 summarySettings 的偏好覆盖）
    updateSummaryModelOptions(models, savedDefaultModel);
    // 抓取源 AI 模型下拉同步刷新（loadCrawlerSettings 会再用 sourceAiSettings.model 覆盖）
    updateCrawlerAiModelOptions(getValue('crawler-ai-model'));
};

const bindAIModelHandlers = () => {
    const addBtn = getEl('ai-model-add-btn');
    const cancelBtn = getEl('ai-model-cancel');
    const saveBtn = getEl('ai-model-save');

    if (addBtn) {
        addBtn.addEventListener('click', () => {
            currentEditingIndex = -1;
            clearAIModelForm();
            showAIModelForm();
        });
    }

    if (cancelBtn) {
        cancelBtn.addEventListener('click', hideAIModelForm);
    }

    if (saveBtn) {
        saveBtn.addEventListener('click', () => handleSave(saveBtn, saveAIModel));
    }
};

const saveBlacklistConfig = async () => {
    currentBlacklist = normalizeBlacklist(currentBlacklist);
    const config = await getConfig(['ChromeSettingsModule']);
    const existing = config.ChromeSettingsModule || {};
    await setConfig('ChromeSettingsModule', {
        ...existing,
        blacklist: currentBlacklist
    });
};

const renderBlacklist = () => {
    const list = getEl('blacklist-list');
    if (!list) return;
    list.innerHTML = '';
    if (currentBlacklist.length === 0) {
        const empty = document.createElement('li');
        empty.className = 'nws-options-blacklist-empty';
        empty.textContent = t('blacklist_empty', null, '暂无禁用域名');
        list.appendChild(empty);
        return;
    }
    currentBlacklist.forEach((item, index) => {
        const li = document.createElement('li');
        li.className = 'nws-options-blacklist-item';

        const name = document.createElement('span');
        name.className = 'nws-options-blacklist-item-name';
        name.textContent = item;

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'nws-options-icon-btn';
        removeBtn.dataset.index = String(index);
        removeBtn.title = t('btn_remove_blacklist', null, '移除');
        removeBtn.setAttribute('aria-label', t('btn_remove_blacklist', null, '移除'));
        removeBtn.innerHTML = ICON_DELETE;
        removeBtn.addEventListener('click', async () => {
            currentBlacklist.splice(index, 1);
            renderBlacklist();
            await saveBlacklistConfig();
        });

        li.appendChild(name);
        li.appendChild(removeBtn);
        list.appendChild(li);
    });
};

const STEPPER_MIN = 1;
const STEPPER_MAX = 5;

const clampConcurrentLimit = (value) => {
    const num = parseInt(value, 10);
    if (Number.isNaN(num)) return STEPPER_MIN;
    return Math.min(STEPPER_MAX, Math.max(STEPPER_MIN, num));
};

const initConcurrentStepper = () => {
    const input = getEl('concurrent-limit');
    const decreaseBtn = getEl('concurrent-limit-decrement');
    const increaseBtn = getEl('concurrent-limit-increment');
    if (!input || !decreaseBtn || !increaseBtn) return;

    const apply = (value) => {
        const next = clampConcurrentLimit(value);
        if (String(next) === input.value) return;
        input.value = String(next);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    decreaseBtn.addEventListener('click', () => apply(clampConcurrentLimit(input.value) - 1));
    increaseBtn.addEventListener('click', () => apply(clampConcurrentLimit(input.value) + 1));
    input.addEventListener('change', () => apply(input.value));
};

const initNavigation = () => {
    const navItems = Array.from(document.getElementsByClassName('nws-options-nav-item'));
    const panels = Array.from(document.getElementsByClassName('nws-options-section'));
    if (!navItems.length || !panels.length) return;
    const activate = (target) => {
        navItems.forEach(item => {
            const isActive = item.getAttribute('data-target') === target;
            item.classList.toggle('active', isActive);
            if (isActive) {
                item.setAttribute('aria-current', 'page');
            } else {
                item.removeAttribute('aria-current');
            }
        });
        panels.forEach(panel => panel.classList.toggle('active', panel.id === target));
    };
    navItems.forEach(item => {
        item.addEventListener('click', () => {
            const target = item.getAttribute('data-target');
            if (target) {
                activate(target);
                if (window.history && typeof window.history.replaceState === 'function') {
                    window.history.replaceState(null, '', `#${target}`);
                }
            }
        });
    });

    // 深链：location.hash 命中任一 section id 时激活对应导航项与 section
    const hashTarget = window.location.hash.replace(/^#/, '');
    if (hashTarget && panels.some(panel => panel.id === hashTarget)) {
        activate(hashTarget);
    }
};

const bindSaveHandlers = () => {
    const saveTranslation = getEl('save-translation');
    if (saveTranslation) {
        saveTranslation.addEventListener('click', () => handleSave(saveTranslation, async () => {
            const defaultLanguage = getValue('default-language');
            const service = getValue('translation-service');
            const defaultModel = getValue('default-model');
            const translationMode = getValue('translation-mode') || 'bilingual';
            const concurrentLimit = parseInt(getValue('concurrent-limit'), 10) || 1;
            const enableSelectionTranslation = getChecked('enable-selection-translation');
            const enableViewportTranslation = getChecked('enable-viewport-translation');
            const enableParagraphTranslation = getChecked('enable-paragraph-translation');
            await setConfig('translationSettings', {
                defaultLanguage,
                service,
                defaultModel,
                translationMode,
                concurrentLimit,
                enableSelectionTranslation,
                enableViewportTranslation,
                enableParagraphTranslation
            });
            const langMap = {
                zh: '中文',
                en: 'English',
                ja: '日本語',
                ko: '한국어'
            };
            const config = await getConfig(['TranslationModule']);
            const existing = config.TranslationModule || {};
            const targetLanguage = langMap[defaultLanguage] || existing.targetLanguage || '中文';
            await setConfig('TranslationModule', {
                ...existing,
                targetLanguage,
                service,
                defaultModel,
                translationMode,
                concurrentLimit,
                enableSelectionTranslation,
                enableViewportTranslation,
                enableParagraphTranslation
            });
        }));
    }

    const addBlacklist = getEl('add-blacklist');
    const blacklistInput = getEl('blacklist-input');
    if (addBlacklist && blacklistInput) {
        const addFn = async () => {
            const val = blacklistInput.value.trim();
            if (val && !currentBlacklist.includes(val)) {
                currentBlacklist.push(val);
                blacklistInput.value = '';
                renderBlacklist();
                await saveBlacklistConfig();
            }
        };
        addBlacklist.addEventListener('click', addFn);
        blacklistInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') addFn();
        });
    }
};

const bindLanguageHandler = () => {
    const select = getEl('ui-language');
    if (!select) return;
    select.addEventListener('change', async () => {
        const value = select.value;
        await setConfig('uiLanguage', value);
        if (window.I18nService && typeof window.I18nService.setLanguage === 'function') {
            window.I18nService.setLanguage(value);
        }
        if (window.UII18n && typeof window.UII18n.apply === 'function') {
            window.UII18n.apply(document);
        }
    });
};

const bindAboutHandlers = () => {
    const versionBadge = getEl('about-version');
    let manifestVersion = '';
    try {
        manifestVersion = chrome.runtime.getManifest().version;
    } catch (error) {
        // 版本读取失败时保留 HTML 中的默认值
    }
    if (manifestVersion) {
        if (versionBadge) {
            versionBadge.textContent = `v${manifestVersion}`;
        }
        const sidebarVersion = getEl('options-sidebar-version');
        if (sidebarVersion) {
            sidebarVersion.textContent = `NWS TOOLS · ${manifestVersion}`;
        }
    }

    const shortcutsBtn = getEl('open-chrome-shortcuts');
    if (shortcutsBtn) {
        shortcutsBtn.addEventListener('click', () => {
            chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
        });
    }
};

const loadSavedSettings = async () => {
    try {
        const config = await getConfig([
            'modelSettings',
            'aiModelSettings',
            'summarySettings',
            'translationSettings',
            'TranslationModule',
            'ChromeSettingsModule',
            'uiLanguage'
        ]);

        if (config.ChromeSettingsModule) {
            currentBlacklist = normalizeBlacklist(config.ChromeSettingsModule.blacklist);
        } else {
            currentBlacklist = [];
        }
        renderBlacklist();

        // 准备翻译设置数据
        const translationSettings = config.translationSettings || {};
        const translationModule = config.TranslationModule || {};
        const savedDefaultModel = translationSettings.defaultModel || translationModule.defaultModel || '';

        // 翻译默认模型快照，供总结模型下拉兜底解析使用
        translationDefaultModelName = savedDefaultModel;

        // 加载 AI 模型设置（传入已保存的默认模型）
        await loadAIModelSettings(savedDefaultModel);

        // 总结设置：语言缺省为中文；模型偏好失效时回退 translation 默认/首个模型
        const summarySettings = config.summarySettings && typeof config.summarySettings === 'object'
            ? config.summarySettings
            : {};
        const summaryLanguage = summarySettings.language === 'English' || /^en/i.test(String(summarySettings.language || ''))
            ? 'English'
            : '中文';
        setValue('summary-language', summaryLanguage);
        updateSummaryModelOptions(getModels(), summarySettings.defaultModel || savedDefaultModel);

        if (config.translationSettings || config.TranslationModule) {
            const defaultLanguage = translationSettings.defaultLanguage || mapTargetLanguageToCode(translationModule.targetLanguage) || 'zh';
            setValue('default-language', defaultLanguage);
            setValue('translation-service', translationSettings.service);
            setValue('translation-mode', translationSettings.translationMode || translationModule.translationMode || 'bilingual');
            setValue('concurrent-limit', translationSettings.concurrentLimit || translationModule.concurrentLimit || 1);
            const selectionEnabled = typeof translationSettings.enableSelectionTranslation === 'boolean'
                ? translationSettings.enableSelectionTranslation
                : typeof translationModule.enableSelectionTranslation === 'boolean'
                    ? translationModule.enableSelectionTranslation
                    : true;
            const viewportEnabled = typeof translationSettings.enableViewportTranslation === 'boolean'
                ? translationSettings.enableViewportTranslation
                : typeof translationModule.enableViewportTranslation === 'boolean'
                    ? translationModule.enableViewportTranslation
                    : true;
            const paragraphEnabled = typeof translationSettings.enableParagraphTranslation === 'boolean'
                ? translationSettings.enableParagraphTranslation
                : typeof translationModule.enableParagraphTranslation === 'boolean'
                    ? translationModule.enableParagraphTranslation
                    : true;
            setChecked('enable-selection-translation', selectionEnabled);
            setChecked('enable-viewport-translation', viewportEnabled);
            setChecked('enable-paragraph-translation', paragraphEnabled);
        }

        // 界面语言（即时保存，独立于其他设置的加载/保存逻辑）
        const uiLanguageRaw = config.uiLanguage;
        const uiLanguage = (uiLanguageRaw === 'auto' || uiLanguageRaw === 'zh_CN' || uiLanguageRaw === 'en')
            ? uiLanguageRaw
            : 'auto';
        setValue('ui-language', uiLanguage);

        // 抓取源设置（chrome.storage.local / chrome.storage.sync，独立加载）
        await loadCrawlerSettings();
    } catch (error) {
        console.error('[Options] 加载配置失败:', error);
        showToast(t('toast_load_error', null, '加载配置失败，请刷新页面重试'), 'error');
    }
};

document.addEventListener('DOMContentLoaded', async () => {
    initNavigation();
    initConcurrentStepper();
    bindSaveHandlers();
    bindAboutHandlers();
    bindAIModelHandlers();
    bindLanguageHandler();
    bindSummaryHandlers();
    bindCrawlerHandlers();
    await loadSavedSettings();
    applyI18n();
});