(function() {
    'use strict';

    class TranslationService {
        constructor(options = {}) {
            this.getConfig = typeof options.getConfig === 'function'
                ? options.getConfig
                : () => options.config || {};
            this.fallbackTranslate = typeof options.translateText === 'function'
                ? options.translateText
                : null;
            this.refreshConfig = typeof options.refreshConfig === 'function'
                ? options.refreshConfig
                : null;
        }

        getCurrentConfig() {
            return (this.getConfig && this.getConfig()) || {};
        }

        splitTextIntoChunks(text, maxChunkSize) {
            const config = this.getCurrentConfig();
            const size = maxChunkSize || config.maxChunkSize;
            const chunks = [];
            let sentences = [];
            if (typeof Intl !== 'undefined' && Intl.Segmenter) {
                const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
                sentences = Array.from(segmenter.segment(text)).map((seg) => seg.segment);
            } else {
                sentences = text.split(/(?<=[.!?。！？])\s+/);
            }
            let currentChunk = '';

            for (const sentence of sentences) {
                if ((currentChunk + sentence).length <= size) {
                    currentChunk += (currentChunk ? ' ' : '') + sentence;
                } else {
                    if (currentChunk) chunks.push(currentChunk);
                    currentChunk = sentence;
                }
            }

            if (currentChunk) chunks.push(currentChunk);
            return chunks;
        }

        async callOllama(messages, model, onStream = null, signal = null, refreshAttempted = false) {
            const config = this.getCurrentConfig();
            const targetModel = model || config.defaultModel;
            const endpoint = config.ollamaEndpoint;
            const useStream = onStream !== null;

            if (!endpoint || !String(endpoint).trim() || !targetModel || !String(targetModel).trim()) {
                // 配置为空时先刷新一次再校验；每次调用最多刷新一次（无递归）
                if (this.refreshConfig && !refreshAttempted) {
                    try {
                        await this.refreshConfig();
                    } catch (error) {
                        console.warn('[TranslationService] 刷新模型配置失败:', error);
                    }
                    const refreshed = this.getCurrentConfig();
                    if (refreshed.ollamaEndpoint && String(refreshed.ollamaEndpoint).trim() &&
                        refreshed.defaultModel && String(refreshed.defaultModel).trim()) {
                        return await this.callOllama(messages, model, onStream, signal, true);
                    }
                }

                const fallback = '未配置翻译模型，请在设置中选择 AI 模型';
                const message = (typeof window !== 'undefined' && window.I18nService && typeof window.I18nService.t === 'function')
                    ? window.I18nService.t('translation_not_configured', null, fallback)
                    : fallback;
                throw new Error(message);
            }

            const headers = (window.AIModelConfig && typeof window.AIModelConfig.getHeaders === 'function')
                ? window.AIModelConfig.getHeaders(config.apiKey)
                : { 'Content-Type': 'application/json' };

            // 构造 fetch 用 signal：调用方 signal + 60s 超时
            let fetchSignal = signal || null;
            try {
                if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                    const timeoutSignal = AbortSignal.timeout(60000);
                    if (signal) {
                        fetchSignal = typeof AbortSignal.any === 'function'
                            ? AbortSignal.any([signal, timeoutSignal])
                            : signal; // 无 any 时优先保证"停止可中止"，放弃超时
                    } else {
                        fetchSignal = timeoutSignal;
                    }
                }
            } catch (e) {
                fetchSignal = signal || null;
            }

            // 注意：此处没有 catch/重试/回落分支，AbortError 会直接向上传播，
            // 不会触发模型刷新重试（refreshAttempted 仅在配置为空时使用）。
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: headers,
                body: JSON.stringify({
                    model: targetModel,
                    messages: messages,
                    stream: useStream,
                    temperature: 0.3
                }),
                signal: fetchSignal
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                throw new Error(`HTTP error! status: ${response.status}, message: ${errorData.error?.message || response.statusText}`);
            }

            // 流式模式处理
            if (useStream && response.body) {
                return await this.handleStreamResponse(response.body, onStream);
            }

            // 非流式模式处理
            const data = await response.json();

            if (data.choices && data.choices.length > 0 && data.choices[0].message) {
                return data.choices[0].message.content;
            }

            if (data.response) {
                return data.response;
            }

            throw new Error('API 返回格式不正确');
        }

        async handleStreamResponse(body, onStream) {
            const reader = body.getReader();
            const decoder = new TextDecoder();
            let fullContent = '';
            let buffer = '';

            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;

                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop();

                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (!trimmed.startsWith('data: ')) continue;
                        const data = trimmed.slice(6);
                        if (data === '[DONE]') continue;

                        try {
                            const parsed = JSON.parse(data);
                            let content = '';

                            // OpenAI 格式
                            if (parsed.choices && parsed.choices[0]?.delta?.content) {
                                content = parsed.choices[0].delta.content;
                            }
                            // Ollama 原生格式
                            else if (parsed.message?.content) {
                                content = parsed.message.content;
                            }
                            else if (parsed.response) {
                                content = parsed.response;
                            }

                            if (content) {
                                fullContent += content;
                                onStream(content, fullContent);
                            }
                        } catch (e) {
                            console.warn('[TranslationService] 解析流数据失败:', data, e);
                        }
                    }
                }

                // 处理末尾可能没有换行符的残留行
                const tail = buffer.trim();
                if (tail.startsWith('data: ') && tail.slice(6) !== '[DONE]') {
                    try {
                        const parsed = JSON.parse(tail.slice(6));
                        let content = '';

                        if (parsed.choices && parsed.choices[0]?.delta?.content) {
                            content = parsed.choices[0].delta.content;
                        }
                        else if (parsed.message?.content) {
                            content = parsed.message.content;
                        }
                        else if (parsed.response) {
                            content = parsed.response;
                        }

                        if (content) {
                            fullContent += content;
                            onStream(content, fullContent);
                        }
                    } catch (e) {
                        console.warn('[TranslationService] 解析流尾部失败:', tail, e);
                    }
                }
            } finally {
                reader.releaseLock();
            }

            return fullContent;
        }

        async translateTextRequest(text, onStream = null, signal = null) {
            const config = this.getCurrentConfig();
            const service = config.service || 'ai';

            switch (service) {
                case 'google':
                    return await this.translateWithGoogle(text);
                case 'deepl':
                    return await this.translateWithDeepL(text);
                case 'ai':
                default:
                    return await this.translateWithAI(text, onStream, signal);
            }
        }

        async translateWithAI(text, onStream = null, signal = null) {
            const config = this.getCurrentConfig();
            const chunks = this.splitTextIntoChunks(text, config.maxChunkSize);
            const results = [];
            const lang = config.targetLanguage || '中文';

            for (const chunk of chunks) {
                const messages = this.buildTranslationMessages(chunk, lang);
                let chunkResult = '';

                if (onStream) {
                    const chunkOnStream = (content, fullContent) => {
                        chunkResult = fullContent;
                        onStream(content, fullContent);
                    };
                    chunkResult = await this.callOllama(messages, null, chunkOnStream, signal);
                } else {
                    chunkResult = await this.callOllama(messages, null, null, signal);
                }

                const cleanedResult = this.cleanTranslationResult(chunkResult);
                if (this.validateTranslationResult(chunk, cleanedResult)) {
                    results.push(cleanedResult);
                } else {
                    console.warn('[TranslationService] 翻译结果验证失败，返回原文');
                    results.push(chunk);
                }
            }

            return results.join(' ');
        }

        async translateWithGoogle(text) {
            const config = this.getCurrentConfig();
            const langMap = {
                '中文': 'zh-CN',
                'English': 'en',
                '日本語': 'ja',
                '한국어': 'ko'
            };
            const targetLang = langMap[config.targetLanguage] || 'zh-CN';

            try {
                const response = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${targetLang}&dt=t&q=${encodeURIComponent(text)}`);
                if (!response.ok) throw new Error('Google Translate API error');
                const data = await response.json();
                return data[0]?.map(item => item[0]).join('') || text;
            } catch (error) {
                console.error('[TranslationService] Google翻译失败:', error);
                if (this.fallbackTranslate) {
                    return await this.fallbackTranslate(text);
                }
                return text;
            }
        }

        async translateWithDeepL(text) {
            console.warn('[TranslationService] DeepL翻译暂未实现，请使用AI或Google翻译');
            if (this.fallbackTranslate) {
                return await this.fallbackTranslate(text);
            }
            return text;
        }

        cleanTranslationResult(text) {
            if (!text) return '';

            let cleaned = String(text);

            const tagMatch = cleaned.match(/<text>([\s\S]*?)<\/text>/i);
            if (tagMatch) {
                cleaned = tagMatch[1];
            } else {
                cleaned = cleaned.replace(/<\/?text>/gi, '');
            }

            cleaned = cleaned.replace(/```[a-z]*\n?|```/gi, '');

            cleaned = cleaned.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();

            return cleaned;
        }

        /**
         * 验证翻译结果的质量
         * @param {string} original - 原始文本
         * @param {string} translated - 翻译后的文本
         * @returns {boolean} 是否通过验证
         */
        validateTranslationResult(original, translated) {
            // 只检查翻译结果是否为空
            if (!translated || translated.length === 0) {
                console.warn('[TranslationService] 翻译结果为空');
                return false;
            }

            return true;
        }

        async translateTextBatch(texts) {
            if (!Array.isArray(texts) || texts.length === 0) return [];
            const config = this.getCurrentConfig();
            const service = config.service || 'ai';

            switch (service) {
                case 'google':
                    return await this.translateTextBatchWithGoogle(texts);
                case 'deepl':
                    return await this.translateTextBatchWithDeepL(texts);
                case 'ai':
                default:
                    return await this.translateTextBatchWithAI(texts);
            }
        }

        async translateTextBatchWithAI(texts) {
            const config = this.getCurrentConfig();
            const lang = config.targetLanguage || '中文';
            const systemPrompt = `You are a professional ${lang} translator engine.
You will receive a JSON array of strings.
Translate each string into ${lang}.
IMPORTANT rules:
1. Return ONLY a JSON array of strings.
2. Maintain the exact same order and number of elements.
3. Do not merge or split sentences.
4. Preserve inline formatting intent; do not add "%%".
5. Do not translate code fragments or variable names.`;
            const userPrompt = JSON.stringify(texts);
            const messages = [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
            ];
            const raw = await this.callOllama(messages);
            const parsed = this.parseJsonArrayFromModel(raw);
            if (parsed && Array.isArray(parsed) && parsed.length === texts.length) {
                return parsed;
            }
            if (this.fallbackTranslate) {
                const fallbacks = await Promise.all(texts.map((text) => this.fallbackTranslate(text)));
                return fallbacks;
            }
            return texts.map((text) => String(text));
        }

        async translateTextBatchWithGoogle(texts) {
            const results = [];
            for (const text of texts) {
                try {
                    const result = await this.translateWithGoogle(text);
                    results.push(result);
                } catch (error) {
                    console.error('[TranslationService] Google批量翻译失败:', error);
                    results.push(text);
                }
            }
            return results;
        }

        async translateTextBatchWithDeepL(texts) {
            console.warn('[TranslationService] DeepL批量翻译暂未实现');
            return texts.map((text) => String(text));
        }

        parseJsonArrayFromModel(text) {
            if (!text) return null;
            const cleaned = this.cleanTranslationResult(text);
            try {
                const arr = JSON.parse(cleaned);
                return Array.isArray(arr) ? arr : null;
            } catch (e) {
                return null;
            }
        }

        buildTranslationMessages(text, lang) {
            const prepared = this.prepareTextForPrompt(text);
            const outputMode = prepared.hasMulti ? 'multi' : 'single';
            const hasNwsTags = text.includes('<nws-text');

            let systemPrompt = `You are a professional ${lang} native translator.
Translate ONLY the text between <text> and </text>.
Do NOT translate or repeat any instruction outside <text>.

CRITICAL Rules:
1. Output ONLY the translation result, NO explanations, NO notes, NO additional content.
2. If the text is meaningless (random characters, symbols, code snippets, URLs), return the original text unchanged.
3. Keep the same number of paragraphs and formatting.
4. Preserve HTML tags and keep them in correct positions.
5. Keep proper nouns, code, variable names, and non-translatable content unchanged.
6. If input contains "%%", use "%%" between paragraphs in output; otherwise do not add "%%".
7. Do NOT output repetitive or nonsensical content.
8. If you cannot translate something, keep it as is.`;

            if (hasNwsTags) {
                systemPrompt += `
9. CRITICAL: The input contains <nws-text id="..."> tags. You MUST preserve these tags EXACTLY as they are (including IDs). Translate ONLY the content inside the tags.

Example:
Input: <nws-text id="1">Hello world</nws-text>
Output: <nws-text id="1">你好世界</nws-text>`;
            }

            systemPrompt += `

Output Format:
- Use markdown format for output
- Single paragraph → output translation only
- Multi paragraph → use "%%" between paragraphs

Mode: ${outputMode}

Remember: Output ONLY the translation, nothing else.`;

            const userPrompt = `<text>
${prepared.text}
</text>`;

            return [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
            ];
        }

        prepareTextForPrompt(text) {
            const normalized = (text || '').replace(/\r\n/g, '\n').trim();
            const hasSeparator = normalized.includes('%%');
            const hasParagraphs = /\n{2,}/.test(normalized);
            if (hasSeparator) {
                return { text: normalized, hasMulti: true };
            }
            if (hasParagraphs) {
                return { text: normalized.replace(/\n{2,}/g, '\n%%\n'), hasMulti: true };
            }
            return { text: normalized, hasMulti: false };
        }
    }

    if (window.NWSModules) {
        window.NWSModules.TranslationService = TranslationService;
    }
})();
