import assert from 'node:assert/strict';
import { setupDom, createContext } from './harness.mjs';
import { normalizeCfg, apiConfig, configured, bindTavern } from '../config.js';
import { tavernChoices } from '../tavern-models.js';
import { callModel } from '../relay.js';

setupDom();
const { ctx } = createContext();
const select = document.createElement('select');
select.id = 'model_custom_select';
select.innerHTML = '<option value="">选择</option><option>writer</option><option>main</option>';
document.body.append(select);
ctx.chatCompletionSettings.chat_completion_source = 'custom';
ctx.getChatCompletionModel = () => 'main';
const calls = [];
let output = { choices: [{ message: { content: '试写结果' }, finish_reason: 'stop' }] };
ctx.ChatCompletionService = {
    async presetToGeneratePayload(preset, _, overrides) { return { ...overrides, max_tokens: preset.openai_max_tokens }; },
    async sendRequest(payload, extract, signal) { calls.push({ payload, extract, signal }); return output; },
};
let profiles = [{ id: 'separate', name: '幕后专用', model: 'commentary', api: 'custom' }];
ctx.ConnectionManagerRequestService = {
    getSupportedProfiles: () => profiles,
    async sendRequest(id, messages, maxTokens, options) { calls.push({ id, messages, maxTokens, options }); return output; },
};
ctx.extractMessageFromData = d => d.content?.[0]?.text;
globalThis.fetch = () => assert.fail('酒馆模型不应该使用插件中转');
const choices = tavernChoices();
assert.ok(choices.some(v => v.key === 'current'));
assert.ok(choices.some(v => v.key === 'profile:separate'));
const writer = choices.find(v => v.name === 'writer').key;
const cfg = normalizeCfg({ eyeApiUrl: 'https://old-relay.test/v1', eyeModel: 'legacy',
    tavernBindings: { chime: 'current', rain: writer, chat: 'profile:separate' } });
const send = kind => callModel(apiConfig(kind, cfg), '写作要求', '本局正文', { maxTokens: 72, timeout: 2 });
for (const kind of ['chime', 'rain', 'coord', 'chat']) assert.equal((await send(kind)).via, 'tavern');
assert.deepEqual(calls.slice(0, 3).map(c => c.payload.model), ['main', 'writer', 'main']);
assert.equal(calls[1].payload.max_tokens, 72); assert.equal(calls[1].extract, false);
assert.equal(calls[3].id, 'separate'); assert.equal(calls[3].options.extractData, false);
assert.ok(calls[3].options.signal instanceof AbortSignal);
assert.equal(ctx.getChatCompletionModel(), 'main');
output = { content: [{ type: 'text', text: '原生回复' }], stop_reason: 'max_tokens' };
await assert.rejects(send('chat'), /截断/);
const partial = await callModel(apiConfig('chat', cfg), '', '', { allowPartial: true });
assert.equal(partial.content, '原生回复'); assert.equal(partial.truncated, true);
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
