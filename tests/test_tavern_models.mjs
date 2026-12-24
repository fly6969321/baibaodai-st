import assert from 'node:assert/strict';
import { setupDom, createContext } from './harness.mjs';
import { normalizeCfg, apiConfig, configured, bindTavern } from '../config.js';
import { tavernSites, bindingParts, bindModel, hostModelOptions } from '../tavern-models.js';
import { callModel, listModels } from '../relay.js';

setupDom();
const { ctx } = createContext();
const select = document.createElement('select');
select.id = 'model_custom_select';
select.innerHTML = '<option value="">选择</option><option>writer</option><option>main</option>';
document.body.append(select);
ctx.chatCompletionSettings.chat_completion_source = 'custom';
ctx.getChatCompletionModel = () => 'main';
const calls = [];
const injected = Object.freeze({ max_tokens: 812, max_completion_tokens: 813, max_output_tokens: 814, max_new_tokens: 815 });
let lastPreset;
function noLimit(payload) {
    for (const key of [...Object.keys(injected), 'openai_max_tokens']) assert.ok(!Object.hasOwn(payload, key), key);
}
let output = { choices: [{ message: { content: '试写结果' }, finish_reason: 'stop' }] };
ctx.ChatCompletionService = {
    async presetToGeneratePayload(preset, _, overrides) {
        lastPreset = preset;
        if (ctx.chatCompletionSettings.chat_completion_source === 'claude') {
            return { ...overrides, max_tokens: ctx.chatCompletionSettings.openai_max_tokens };
        }
        return Object.freeze({ ...overrides, ...injected, max_tokens: preset.openai_max_tokens ?? injected.max_tokens });
    },
    async sendRequest(payload, extract, signal) { calls.push({ payload, extract, signal }); return output; },
};
let profiles = [{ id: 'separate', name: '幕后专用', model: 'commentary', api: 'custom' }];
ctx.ConnectionManagerRequestService = {
    getSupportedProfiles: () => profiles,
    async sendRequest(id, messages, maxTokens, options, overrides) { calls.push({ id, messages, maxTokens, options, overrides }); return output; },
};
ctx.extractMessageFromData = d => d.content?.[0]?.text;
globalThis.fetch = () => assert.fail('酒馆模型不应该使用插件中转');
const choices = tavernSites();
assert.ok(choices.some(v => v.key === 'current'));
assert.deepEqual(hostModelOptions('current'), ['writer','main']);
assert.ok(choices.some(v => v.key === 'profile:separate'));
const writer = bindModel('current', 'writer');
assert.equal(writer, 'model:["custom","writer"]');
const cfg = normalizeCfg({ eyeApiUrl: 'https://old-relay.test/v1', eyeModel: 'legacy',
    tavernBindings: { chime: 'current', rain: writer, chat: 'profile:separate' } });
const send = kind => callModel(apiConfig(kind, cfg), '写作要求', '本局正文', { timeout: 2 });
for (const kind of ['chime', 'rain', 'coord', 'chat']) assert.equal((await send(kind)).via, 'tavern');
assert.deepEqual(calls.slice(0, 3).map(c => c.payload.model), ['main', 'writer', 'main']);
for (const call of calls.slice(0, 3)) noLimit(call.payload);
assert.equal(calls[1].extract, false);
assert.equal(calls[3].id, 'separate'); assert.equal(calls[3].options.extractData, false);
assert.ok(calls[3].options.signal instanceof AbortSignal);
assert.equal(ctx.getChatCompletionModel(), 'main');
output = { content: [{ type: 'text', text: '原生回复' }], stop_reason: 'max_tokens' };
await assert.rejects(send('chat'), /截断/);
const partial = await callModel(apiConfig('chat', cfg), '', '', { allowPartial: true });
assert.equal(partial.content, '原生回复'); assert.equal(partial.truncated, true);
assert.equal(calls.at(-1).maxTokens, undefined);
noLimit(calls.at(-1).overrides);
// A saved site's list and generation must both use its own route and key, even when it is inactive.
ctx.CONNECT_API_MAP = { custom: { selected: 'openai', source: 'custom' }, vllm: { selected: 'textgenerationwebui', type: 'vllm' } };
Object.assign(profiles[0], { 'api-url': 'https://other.example/v1', 'secret-id': 'other-key' });
profiles.push({ id: 'local-text', api: 'vllm', name: '本地', 'api-url': 'http://host.example:8000', 'secret-id': 'text-key' });
Object.assign(ctx.chatCompletionSettings, { custom_url: 'https://current.example/v1', custom_include_headers: 'X-Test: demo' });
let query, listResponse = { data: [{ id: 'unlisted' }, { id: 'other' }, { id: 'other' }] };
globalThis.fetch = async (url, opts) => {
    query = { url, body: JSON.parse(opts.body), headers: opts.headers };
    return Response.json(listResponse);
};
const chosen = bindModel('profile:separate', 'unlisted');
assert.deepEqual(bindingParts(chosen), { site: 'profile:separate', model: 'unlisted' });
assert.deepEqual((await listModels({ tavern: chosen })).models, ['other','unlisted']);
assert.equal(query.url, '/api/backends/chat-completions/status');
assert.deepEqual(query.body, { chat_completion_source:'custom', custom_url:'https://other.example/v1', secret_id:'other-key' });
await listModels({ tavern: 'current' });
assert.equal(query.body.custom_url, 'https://current.example/v1');
assert.equal(query.body.custom_include_headers, 'X-Test: demo'); assert.ok(!query.body.secret_id);
await listModels({ tavern: 'profile:local-text' });
assert.equal(query.url, '/api/backends/text-completions/status');
assert.equal(query.body.api_server, 'http://host.example:8000'); assert.equal(query.body.secret_id, 'text-key');
output = { choices: [{ message: { content: '收到' }, finish_reason: 'stop' }] };
ctx.chatCompletionSettings.openai_max_tokens = 777;
for (const source of ['custom', 'openai', 'makersuite']) {
    ctx.chatCompletionSettings.chat_completion_source = source;
    await callModel({ tavern: bindModel('current', 'writer') }, '要求', '正文');
    noLimit(lastPreset);
    noLimit(calls.at(-1).payload);
    assert.equal(calls.at(-1).payload.model, 'writer');
    assert.equal(ctx.chatCompletionSettings.openai_max_tokens, 777);
}
ctx.chatCompletionSettings.chat_completion_source = 'claude';
await callModel({ tavern: 'current' }, '要求', '正文');
noLimit(lastPreset);
assert.equal(calls.at(-1).payload.max_tokens, 777);
ctx.CONNECT_API_MAP.claude = { selected: 'openai', source: 'claude' };
profiles.push({ id: 'native', api: 'claude', preset: '副站预设', model: 'custom' });
ctx.getPresetManager = () => ({ getCompletionPresetByName: name => name === '副站预设' ? { openai_max_tokens: 6234 } : null });
await callModel({ tavern: 'profile:native' }, '要求', '正文');
assert.equal(calls.at(-1).maxTokens, 6234);
assert.equal(ctx.chatCompletionSettings.openai_max_tokens, 777);
ctx.chatCompletionSettings.chat_completion_source = 'custom';
for (const kind of ['chime','rain','coord','chat']) {
    const key = bindModel('profile:separate', '独立-' + kind);
    await bindTavern(kind, key);
    assert.equal(apiConfig(kind, ctx.extensionSettings.baobaodai).model, '独立-' + kind);
}
for (const kind of ['chime','rain','coord','chat']) {
    await callModel(apiConfig(kind, ctx.extensionSettings.baobaodai), '要求','正文');
    assert.equal(calls.at(-1).id,'separate'); assert.equal(calls.at(-1).overrides.model, '独立-' + kind);
    assert.equal(calls.at(-1).maxTokens, undefined);
    noLimit(calls.at(-1).overrides);
}
const inactive = bindModel('profile:local-text','small');
await callModel(apiConfig('rain', { ...cfg, tavernBindings:{rain:inactive} }), '', '');
assert.equal(calls.at(-1).overrides.model,'small');
assert.equal(ctx.getChatCompletionModel(),'main'); assert.equal(profiles[0].model,'commentary');
ctx.mainApi = 'textgenerationwebui'; ctx.textCompletionSettings = { type:'vllm', vllm_model:'text-main' };
ctx.getTextGenServer = () => 'http://text.example/v1';
ctx.TextCompletionService = { async processRequest(payload) { calls.push({payload}); return output; } };
const liveText = bindModel('current', 'text-plugin');
await listModels({tavern: liveText}); assert.equal(query.url, '/api/backends/text-completions/status');
await callModel(apiConfig('coord', { ...cfg, tavernBindings:{coord:liveText} }), '', '');
assert.equal(calls.at(-1).payload.model,'text-plugin');
noLimit(calls.at(-1).payload);
assert.equal(calls.at(-1).payload.api_server,'http://text.example/v1');
ctx.mainApi = 'openai';
listResponse = { error: true, data: [] };
await assert.rejects(listModels({ tavern: chosen }), /手动/);
profiles = []; const before = calls.length;
assert.equal(configured(apiConfig('chat', cfg)), false); await assert.rejects(send('chat'), /配置不可用/);
ctx.chatCompletionSettings.chat_completion_source = 'claude'; await assert.rejects(send('rain'), /重新选择/);
assert.equal(calls.length, before);
ctx.chatCompletionSettings.chat_completion_source = 'custom';
await bindTavern('chime','current'); await bindTavern('chat',writer);
assert.equal(ctx.extensionSettings.baobaodai.tavernBindings.chime,'current');
assert.equal(ctx.extensionSettings.baobaodai.tavernBindings.chat,writer);
await bindTavern('chime',''); assert.equal(ctx.extensionSettings.baobaodai.tavernBindings.chat,writer);
cfg.tavernBindings = {};
assert.equal(apiConfig('chime', cfg).url, 'https://old-relay.test/v1');
console.log('✓ 酒馆当前连接、模型列表、连接配置和复用，兼容中转、截断和失效绑定');
