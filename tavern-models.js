import { ctx } from './host.js';

function current(c) {
    const source = c.chatCompletionSettings?.chat_completion_source;
    const service = c.ChatCompletionService;
    if (c.mainApi !== 'openai' || !source || !service?.presetToGeneratePayload || !service?.sendRequest) return null;
    return { source, model: c.getChatCompletionModel?.() || '' };
}

function profiles(c) {
    try { return c.ConnectionManagerRequestService?.getSupportedProfiles() || []; }
    catch { return []; }
}

function modelKey(source, model) { return 'model:' + JSON.stringify([source, model]); }

function pinned(key) {
    if (!key.startsWith('model:')) return null;
    try {
        const pair = JSON.parse(key.slice(6));
        if (Array.isArray(pair) && pair.length === 2 && pair.every(v => typeof v === 'string' && v)) return pair;
    } catch {}
    return null;
}

export function tavernChoices(includeModels = true) {
    const choices = [];
    let c;
    try { c = ctx(); } catch { return choices; }
    const live = current(c);
    if (live) choices.push({ key: 'current', group: '跟随酒馆', name: '当前连接 · ' + (live.model || live.source) });
    for (const p of profiles(c)) {
        choices.push({ key: 'profile:' + p.id, group: '酒馆连接配置', name: p.name + (p.model ? ' · ' + p.model : '') });
    }
    if (live && includeModels) {
        const sourceId = live.source === 'makersuite' ? 'google' : live.source;
        const list = document.getElementById('model_' + sourceId + '_select');
        const ids = new Set([live.model]);
        for (const option of list?.options || []) {
            if (!option.disabled && option.value && option.value !== 'OR_Website') ids.add(option.value);
        }
        if (live.source === 'custom') {
            for (const option of document.getElementById('model_custom_select_fill')?.options || []) ids.add(option.value);
        }
        for (const id of ids) if (id) choices.push({ key: modelKey(live.source, id), group: '当前连接的模型', name: id });
    }
    return choices;
}

export function tavernConnection(key, timeout) {
    const c = ctx(), live = current(c), pair = pinned(key);
    let model = '', available = false;
    if (key === 'current') { model = live?.model || live?.source; available = !!live; }
    else if (pair) { model = pair[1]; available = live?.source === pair[0]; }
    else if (key.startsWith('profile:')) {
        const profile = profiles(c).find(p => p.id === key.slice(8));
        model = profile?.model || profile?.name; available = !!profile;
    }
    return { tavern: key, model: model || '酒馆连接不可用', available, timeout };
}

export async function requestTavern(key, payload, signal) {
    const c = ctx();
    if (signal.aborted) throw Error('酒馆请求已取消');
    if (key.startsWith('profile:')) {
        const id = key.slice(8), profile = profiles(c).find(p => p.id === id);
        if (!profile) throw Error('所选酒馆连接配置不可用，请重新选择');
        const data = await c.ConnectionManagerRequestService.sendRequest(id, payload.messages, payload.max_tokens,
            { stream: false, extractData: false, includePreset: false, signal }, { temperature: payload.temperature });
        return { data, api: c.CONNECT_API_MAP?.[profile.api]?.selected || 'openai' };
    }
    const live = current(c), pair = pinned(key);
    if (!live || (key !== 'current' && (!pair || pair[0] !== live.source))) throw Error('酒馆当前接口已变更或不可用，请重新选择模型');
    // Build a quiet request with the host's provider-specific parameters and credential handling.
    const service = c.ChatCompletionService;
    const data = await service.presetToGeneratePayload({ temperature: payload.temperature, openai_max_tokens: payload.max_tokens },
        {}, { model: pair ? pair[1] : live.model || null, messages: payload.messages, stream: false });
    if (signal.aborted) throw Error('酒馆请求已取消');
    return { data: await service.sendRequest(data, false, signal), api: 'openai' };
}
