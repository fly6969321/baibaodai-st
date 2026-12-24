import { ctx } from './host.js';

function current(c) {
    if (c.mainApi === 'textgenerationwebui' && c.TextCompletionService?.processRequest) {
        const t = c.textCompletionSettings, type = t?.type;
        if (type && c.getTextGenServer?.(type)) {
            return { source: 'text/' + type, type, model: (type === 'ooba' ? t.custom_model : t[type + '_model']) || '' };
        }
    }
    const source = c.chatCompletionSettings?.chat_completion_source;
    const service = c.ChatCompletionService;
    if (c.mainApi !== 'openai' || !source || !service?.presetToGeneratePayload || !service?.sendRequest) return null;
    return { source, model: c.getChatCompletionModel?.() || '' };
}

function profiles(c) {
    try { return c.ConnectionManagerRequestService?.getSupportedProfiles() || []; }
    catch { return []; }
}

export function tavernSites() {
    let c;
    try { c = ctx(); } catch { return []; }
    const live = current(c);
    const sites = live ? [{ key: 'current', name: '酒馆当前站点 · ' + (live.type || live.source) }] : [];
    for (const p of profiles(c)) sites.push({ key: 'profile:' + p.id, name: p.name });
    return sites;
}

// Keep the host's existing picker useful for providers without a model-list endpoint.
export function hostModelOptions(site) {
    const c = ctx();
    let source;
    if (site === 'current') source = current(c)?.source;
    else {
        const profile = profiles(c).find(p => 'profile:' + p.id === site);
        source = c.CONNECT_API_MAP?.[profile?.api]?.source;
        if (!['claude', 'ai21', 'vertexai', 'perplexity', 'zai', 'minimax'].includes(source) || profile?.proxy) return [];
    }
    if (!source || source.startsWith('text/')) return [];
    const select = document.getElementById('model_' + (source === 'makersuite' ? 'google' : source) + '_select');
    const extra = source === 'custom' && document.getElementById('model_custom_select_fill');
    const ids = new Set();
    for (const option of [...(select?.options || []), ...(extra?.options || [])]) {
        if (option.value && !option.disabled && option.value !== 'OR_Website') ids.add(option.value);
    }
    return [...ids];
}

// Existing model: bindings pin a model to the active chat-completion provider.
export function bindingParts(key) {
    if (key.startsWith('model:') || key.startsWith('profile-model:')) {
        try {
            const pair = JSON.parse(key.slice(key.indexOf(':') + 1));
            if (Array.isArray(pair) && pair.length === 2 && pair.every(v => typeof v === 'string' && v)) {
                const [id, model] = pair;
                return key.startsWith('model:') ? { site: 'current', source: id, model } : { site: 'profile:' + id, model };
            }
        } catch {}
    }
    return { site: key, model: '' };
}

export function bindModel(site, id) {
    const model = String(id || '').trim();
    if (!model) return site;
    if (model.length > 256 || /[\x00-\x1f\x7f]/.test(model)) throw Error('模型 ID 无效');
    if (site.startsWith('profile:')) return 'profile-model:' + JSON.stringify([site.slice(8), model]);
    const live = current(ctx());
    if (site !== 'current' || !live) throw Error('酒馆当前连接不可用');
    return 'model:' + JSON.stringify([live.source, model]);
}

export function tavernConnection(key, timeout) {
    const c = ctx(), { site, model, source } = bindingParts(key);
    if (site === 'current') {
        const live = current(c);
        return { tavern: key, defaultModel: live?.model || '', model: model || live?.model || live?.source || '酒馆连接不可用', available: !!live && (!source || source === live.source), timeout };
    }
    const p = site.startsWith('profile:') && profiles(c).find(p => p.id === site.slice(8));
    return { tavern: key, defaultModel: p?.model || '', model: model || p?.model || p?.name || '酒馆连接不可用', available: !!p, timeout };
}

// A response for a former site must never populate the new site's picker.
export function siteIdentity(site) {
    const c = ctx();
    if (site === 'current') {
        if (c.mainApi === 'textgenerationwebui') return JSON.stringify([site, c.mainApi, c.textCompletionSettings?.type, c.getTextGenServer?.()]);
        const s = c.chatCompletionSettings || {};
        return JSON.stringify([site, c.mainApi, s.chat_completion_source, s.custom_url, s.reverse_proxy, s.azure_base_url,
            s.siliconflow_endpoint, s.workers_ai_account_id, s.pollinations_endpoint, c.extensionSettings?.connectionManager?.selectedProfile]);
    }
    const p = profiles(c).find(p => 'profile:' + p.id === site);
    return JSON.stringify([site, p?.api, p?.['api-url'], p?.['secret-id'], p?.proxy]);
}

export async function modelListRequest(site) {
    const c = ctx(), s = c.chatCompletionSettings || {};
    const chatRoute = '/api/backends/chat-completions/status';
    if (site === 'current') {
        const live = current(c);
        if (!live) throw Error('酒馆当前连接不可用');
        if (live.type) return { route: '/api/backends/text-completions/status', body: { api_type: live.type, api_server: c.getTextGenServer(live.type) } };
        const body = { chat_completion_source: live.source, reverse_proxy: s.reverse_proxy, proxy_password: s.proxy_password };
        if (live.source === 'custom') {
            body.custom_url = s.custom_url;
            body.custom_include_headers = c.substituteParams?.(s.custom_include_headers || '') ?? s.custom_include_headers;
        }
        for (const field of ['azure_base_url', 'azure_deployment_name', 'azure_api_version', 'siliconflow_endpoint', 'minimax_endpoint', 'workers_ai_account_id', 'pollinations_endpoint']) {
            if (s[field]) body[field] = s[field];
        }
        return { route: chatRoute, body };
    }
    const p = profiles(c).find(p => 'profile:' + p.id === site);
    const api = c.CONNECT_API_MAP?.[p?.api];
    if (!p || !api) throw Error('所选酒馆连接配置不可用，请重新选择');
    const url = p['api-url'];
    if (api.selected === 'textgenerationwebui') {
        return { route: '/api/backends/text-completions/status', body: { api_type: api.type, api_server: url || c.getTextGenServer?.(api.type), secret_id: p['secret-id'] } };
    }
    const body = { chat_completion_source: api.source, secret_id: p['secret-id'] };
    if (api.source === 'custom') {
        if (!url) throw Error('酒馆连接配置缺少站点地址');
        body.custom_url = url;
    } else {
        if (['siliconflow', 'minimax', 'pollinations'].includes(api.source)) body[api.source + '_endpoint'] = url;
        if (p.proxy) {
            const { proxies } = await import('/scripts/openai.js');
            const proxy = proxies.find(item => item.name === p.proxy);
            if (!proxy) throw Error('酒馆反向代理配置不可用');
            body.reverse_proxy = proxy.url;
            body.proxy_password = proxy.password;
        }
    }
    return { route: chatRoute, body };
}

// Native Claude requires a response budget. Only reuse the user's Tavern
// setting for that API, never infer a budget from the selected model's name.
function claudeBudget(c, profile) {
    const preset = profile?.preset && c.getPresetManager?.('openai')?.getCompletionPresetByName?.(profile.preset);
    return preset?.openai_max_tokens ?? c.chatCompletionSettings?.openai_max_tokens;
}

export async function requestTavern(key, payload, signal) {
    const c = ctx(), { site, model, source } = bindingParts(key);
    if (signal.aborted) throw Error('酒馆请求已取消');
    if (site.startsWith('profile:')) {
        const id = site.slice(8), profile = profiles(c).find(p => p.id === id);
        if (!profile) throw Error('所选酒馆连接配置不可用，请重新选择');
        const overrides = { temperature: payload.temperature };
        if (model) overrides.model = model;
        const api = c.CONNECT_API_MAP?.[profile.api];
        const budget = (api?.source ?? profile.api) === 'claude' ? claudeBudget(c, profile) : undefined;
        const data = await c.ConnectionManagerRequestService.sendRequest(id, payload.messages, budget,
            { stream: false, extractData: false, includePreset: false, signal }, overrides);
        return { data, api: api?.selected || 'openai' };
    }
    const live = current(c);
    if (site !== 'current' || !live || (source && source !== live.source)) throw Error('酒馆当前接口已变更或不可用，请重新选择模型');
    if (live.type) {
        const data = await c.TextCompletionService.processRequest({
            api_type: live.type, api_server: c.getTextGenServer(live.type), model: model || live.model || undefined,
            prompt: payload.messages, stream: false, temperature: payload.temperature,
        }, {}, false, signal);
        return { data, api: 'textgenerationwebui' };
    }
    const service = c.ChatCompletionService;
    const data = { ...await service.presetToGeneratePayload({ temperature: payload.temperature }, {},
        { model: model || live.model || null, messages: payload.messages, stream: false }) };
    // The preset builder can copy main-story limits, including a different
    // field for reasoning models. Strip them only from this request.
    if (live.source !== 'claude') {
        delete data.max_tokens;
        delete data.max_completion_tokens;
        delete data.max_output_tokens;
        delete data.max_new_tokens;
    }
    if (signal.aborted) throw Error('酒馆请求已取消');
    return { data: await service.sendRequest(data, false, signal), api: 'openai' };
}
