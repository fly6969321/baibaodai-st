import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setupDom, createContext, installFetch, botMsg, userMsg, hiddenMsg, TYPES } from './harness.mjs';
import { apiConfig, loadCfg } from '../config.js';
import { replyOwner } from '../reply.js';
import { app, ready } from '../engine.js';
import { jobs, readState } from '../state.js';

setupDom();
localStorage.setItem('com.fly6969321.director.panel.v1', JSON.stringify({ replyCount: 1 }));
const $ = id => document.getElementById(id);
const flush = () => new Promise(resolve => setImmediate(resolve));
const update = (id, value) => {
    $(id).value = value;
    $(id).dispatchEvent(new Event('input', { bubbles: true }));
};
window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
window.HTMLDialogElement.prototype.close ??= function () { this.open = false; this.dispatchEvent(new Event('close')); };
$('send_form').innerHTML = '<textarea id="send_textarea"></textarea><div id="mes_impersonate"></div><div id="options"><a id="option_impersonate"><span>AI 帮答</span></a><a id="option_continue"></a></div>';
let native = 0, sent = 0, inputs = 0, continued = 0;
$('send_form').onsubmit = e => { e.preventDefault(); sent++; };
$('send_textarea').oninput = () => inputs++;
$('option_impersonate').onclick = () => native++;
$('mes_impersonate').onclick = () => $('option_impersonate').click();
$('option_continue').onclick = () => continued++;
const env = createContext({ chat: [botMsg('雨下大了。'), hiddenMsg('隐藏的楼层'), userMsg('我把伞收起来。'),
    botMsg('他看了我一眼。<!--隐藏回执-->image###画室提示词###')],
    persona: '记者，紧张时爱反问', extensionSettings: { baobaodai: {
        chatUseCoord: false, chatApiUrl: 'https://chat.test/v1', chatModel: 'talk',
        coordPreset: '仅用于幕后调度', eyeApiUrl: 'https://eye.test/v1', eyeModel: 'eye',
    } }, chatMetadata: { baobaodai: { dingTurns: [{ user: '不发送这段私聊', assistant: '私聊答复' }],
        chatCue: { id: 'pending', scope: 'once', text: '预备安排' } } } });
const { ctx } = env;
ctx.chatCompletionSettings.impersonation_prompt = '酒馆自带的帮答词';
ctx.chatCompletionSettings.chat_completion_source = 'custom';
ctx.getChatCompletionModel = () => 'main';
const siteCalls = [];
const response = replies => ({ choices: [{ message: { content: JSON.stringify({ replies }) }, finish_reason: 'length' }] });
ctx.ChatCompletionService = {
    presetToGeneratePayload: async (preset, _, data) => ({ ...data, max_tokens: preset.openai_max_tokens }),
    sendRequest: async data => { siteCalls.push(data); return response(['“你呢？”']); },
};
let profiles = [{ id: 'two', name: '第二站', model: 'site-default', api: 'custom', 'api-url': 'https://two.test/v1' }];
ctx.CONNECT_API_MAP = { custom: { selected: 'openai', source: 'custom' } };
ctx.ConnectionManagerRequestService = {
    getSupportedProfiles: () => profiles,
    async sendRequest(id, messages, maxTokens, options, overrides) {
        siteCalls.push({ id, messages, maxTokens, options, overrides }); return response(['“两个人撑一把？”']);
    },
};
const plan = { reply: '{"replies":["“走吗？”","我摇了摇头。","我摇了摇头。","/send test","{{run}}","第三条","第四条","第五条","第六条"]}' };
const calls = installFetch(plan), capture = globalThis.fetch;
let intercept;
globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('panel.html')) return { ok: true, text: () => fs.readFileSync(new URL('../panel.html', import.meta.url), 'utf8') };
    if (intercept && String(url).endsWith('/chat/completions')) await intercept(options);
    return capture(url, options);
};
await import('../index.js'); await globalThis.__bbdReady; await ready(); await flush();
const dialog = $('dr-reply-dialog'), open = () => $('dr-reply-open').click();
const ask = opts => app.suggestReplies(opts || {}, replyOwner());
const go = async () => { $('dr-reply-generate').click(); await flush(); };
const choices = () => [...$('dr-reply-list').querySelectorAll('button')];
const clickMenu = () => $('option_impersonate').querySelector('span').click();

const original = readState();
$('send_textarea').value = '未发送的草稿';
clickMenu();
assert.ok(dialog.open);
assert.equal(calls.length, 0);
assert.equal(native, 0);
assert.equal($('dr-panel').classList.contains('show'), false);
assert.equal($('dr-reply-count'), null);
update('dr-reply-intent', '嘴硬一点');
await go();
assert.equal(calls.length, 1);
assert.equal(calls[0].body.model, 'talk');
assert.ok(!Object.hasOwn(calls[0].body, 'max_tokens'));
assert.equal(choices().length, 6);
assert.equal(choices()[5].lastChild.textContent, '第六条');
assert.equal(choices()[1].lastChild.textContent, '我摇了摇头。');
const sentData = JSON.stringify(calls[0].body.messages);
for (const part of ['记者，紧张时爱反问','建筑师','我把伞收起来','他看了我一眼','嘴硬一点']) assert.ok(sentData.includes(part), part);
assert.doesNotMatch(sentData, /回复条数|恰好包含|个不同的非空字符串/);
assert.doesNotMatch(sentData, /酒馆自带的帮答词|仅用于幕后调度|隐藏的楼层|隐藏回执|画室提示词|不发送这段私聊|私聊答复|预备安排|未发送的草稿/);
assert.deepEqual(readState(), original);
plan.httpStatus = 429;
await go();
assert.equal(calls.length, 2);
assert.equal(choices().length, 6);
delete plan.httpStatus;
plan.reply = JSON.stringify({ replies: ['“走吗？”','我抬手拦了辆车。'], direction: { text: '不能投送' }, edit: { floor: 0 } });
await go();
assert.equal(choices().length, 1);
choices()[0].click();
assert.equal($('send_textarea').value, '未发送的草稿\n我抬手拦了辆车。');
assert.deepEqual([native, inputs, sent, ctx.chat.length, dialog.open], [0, 1, 0, 4, false]);
assert.deepEqual(readState(), original);
console.log('✓ 菜单嵌套点击、忽略旧条数、一次显示六条、重试保留、重新生成避重、草稿和剧情隔离');

// Same connection as the private chat, but only reply generation may salvage
// complete alternatives. A length flag by itself does not invalidate the body.
const savedPrompt = loadCfg().replyPrompt;
const replyStatus = () => $('dr-reply-status').textContent;
const beforeLength = calls.length;
const draft = $('send_textarea').value;
const first = '“说好叫我\\接你，还带了张写着 "A,B" 的纸？”\n\n*我可没答应。*';
plan.finishReason = 'length';
plan.reply = JSON.stringify({ replies: ['我接过伞。', '“我可以等。”'] });
clickMenu();
await go();
assert.deepEqual(choices().map(b => b.lastChild.textContent), ['我接过伞。', '“我可以等。”']);
assert.doesNotMatch(replyStatus(), /中途|截断|上限/);
plan.reply = '{"replies":[' + JSON.stringify(first) + ',"我抬手去拿\\';
await go();
assert.deepEqual(choices().map(b => b.lastChild.textContent), [first]);
assert.match(replyStatus(), /已保留 1 条完整回复/);
assert.equal($('dr-reply-generate').textContent, '换一批');
plan.reply = '{"replies":["还没写完';
await go();
assert.match(replyStatus(), /达到上限/);
assert.deepEqual(choices().map(b => b.lastChild.textContent), [first]);
plan.contentEmpty = true;
plan.reasoning = '{"replies":["不要显示这段"]}';
await go();
assert.match(replyStatus(), /上限.*思考/);
assert.doesNotMatch(dialog.textContent, /不要显示这段/);
delete plan.reasoning;
await go();
assert.match(replyStatus(), /上限.*未返回正文/);
delete plan.contentEmpty;
assert.equal(calls.length, beforeLength + 5);
assert.equal($('send_textarea').value, draft);
assert.deepEqual([native, sent, inputs], [0, 0, 1]);
assert.deepEqual(readState(), original);
$('dr-reply-close').click();
plan.reply = '{"replies":["/send now","{{run}}","<think>隐藏</think>","不完整';
await assert.rejects(ask(), /上限/);
plan.reply = '{"reasoning":"不要显示","replies":["也不猜测结构",';
await assert.rejects(ask(), /上限/);
plan.reply = '["已完成的第一段。\\n\\n“走吧。”","下一条\\u7';
assert.deepEqual((await ask()).replies, ['已完成的第一段。\n\n“走吧。”']);
console.log('✓ 沿用聊天收到 length 时先验正文，完整两条、第二条截断、无正文和纯思考均不自动重试');

const dividerPrompt = '请给两条回复，两条回复之间仅用单独一行的 --- 分隔。';
await app.saveCfg({ replyPrompt: dividerPrompt });
plan.finishReason = 'stop';
plan.reply = '我停了下来。\r\n\r\n“走吗？”\r\n---\r\n*他在等我吗？*\r\n\r\n“再等会儿吧。”';
const dividerResult = await ask();
assert.deepEqual(dividerResult.replies, ['我停了下来。\r\n\r\n“走吗？”', '*他在等我吗？*\r\n\r\n“再等会儿吧。”']);
assert.doesNotMatch(calls.at(-1).body.messages[0].content, /JSON/);
plan.finishReason = 'length';
plan.reply = '“走吧。”\n---\n我刚想说';
assert.deepEqual((await ask()).replies, ['“走吧。”']);
plan.reply = '<think>未完成的分析\n---\n正文';
await assert.rejects(ask(), /上限/);
delete plan.finishReason;
await app.saveCfg({ replyPrompt: savedPrompt });
plan.reply = '正文\n---\n正文';
await assert.rejects(ask(), /格式/);
const longReply = '我留了张便签。\n'.repeat(750) + '“明天见。”';
plan.reply = JSON.stringify({ replies: [longReply, '“后天呢？”'] });
assert.deepEqual((await ask()).replies, [longReply, '“后天呢？”']);
console.log('✓ 明确指定分隔符时保留自然段，截断时丢弃未结束的末条，默认继续按 JSON 校验');

$('mes_impersonate').click();
assert.equal(dialog.open, true);
assert.equal($('dr-reply-intent').value, '');
assert.equal(choices().length, 0);
const customPrompt = '请生成两条回复，每条都用反问句。';
update('dr-reply-prompt', customPrompt);
const before = calls.length;
await go(); assert.equal(calls.length, before);
$('dr-reply-prompt-save').click(); await flush();
assert.equal(loadCfg().replyPrompt, customPrompt);
$('dr-reply-reuse').click();
update('dr-reply-url','https://helper.test/v1');
update('dr-reply-key','helper-test');
$('dr-reply-models').click(); await flush();
$('dr-reply-model-list').selectedIndex = 1;
$('dr-reply-model-list').dispatchEvent(new Event('change'));
$('dr-reply-settings-save').click(); await flush();
assert.equal(apiConfig('reply').model, 'deepseek-chat');
assert.equal(apiConfig('chat').model, 'talk');
assert.equal(apiConfig('coord').model, 'eye');
const pair = ['“等谁呢？”\n我低头收起伞。', '“难道有人来接你？”'];
plan.reply = JSON.stringify({ replies: pair });
const beforePair = calls.length;
await go();
assert.equal(calls.length, beforePair + 1);
assert.deepEqual(choices().map(b => b.lastChild.textContent), pair);
assert.deepEqual(choices().map(b => b.firstChild.textContent), ['1', '2']);
assert.equal($('dr-reply-generate').textContent, '换一批');
assert.doesNotMatch($('dr-reply-status').textContent, /收到|不足/);
assert.match(calls.at(-1).url,/helper\.test/);
assert.equal(calls.at(-1).body.model, 'deepseek-chat');
assert.ok(!Object.hasOwn(calls.at(-1).body, 'max_tokens'));
assert.ok(calls.at(-1).body.messages[0].content.startsWith(customPrompt + '\n'));
assert.doesNotMatch(JSON.stringify(calls.at(-1).body.messages), /回复条数|恰好包含|[0-9]+ 条/);
assert.match(calls.at(-1).body.messages[0].content, /replies/);
assert.equal(native, 0);
$('dr-reply-prompt-default').click(); $('dr-reply-prompt-save').click(); await flush();
assert.equal(loadCfg().replyPrompt, app.getDefaultPrompts().replyPrompt);
assert.equal(loadCfg().coordPreset,'仅用于幕后调度');
assert.equal(ctx.chatCompletionSettings.impersonation_prompt,'酒馆自带的帮答词');
$('dr-reply-close').click();
console.log('✓ 输入栏快捷帮答、独立模型、提示词要求两条时只请求一次、多段保留在一张卡、提示词保存和还原');

await app.bindTavern('reply', 'current');
await assert.rejects(ask(), /剧情主模型/);
await app.bindTavern('reply', 'model:["custom","main"]');
await assert.rejects(ask(), /剧情主模型/);
assert.equal(siteCalls.length, 0);
await app.bindTavern('reply', 'model:["custom","mini"]');
assert.deepEqual((await ask()).replies, ['“你呢？”']);
assert.equal(siteCalls[0].model, 'mini');
assert.ok(!Object.hasOwn(siteCalls[0], 'max_tokens'));
open();
const site = $('dr-reply-source');
site.value = 'profile:two'; site.dispatchEvent(new Event('change')); await flush();
$('dr-reply-tavern-fetch').click(); await flush();
const model = $('dr-reply-tavern-model');
model.value = 'glm-5.3-200k'; model.dispatchEvent(new Event('change')); await flush();
assert.equal(apiConfig('reply',loadCfg()).model, 'glm-5.3-200k');
await go();
assert.equal(siteCalls[1].id,'two');
assert.equal(siteCalls[1].maxTokens, undefined);
assert.equal(choices()[0].lastChild.textContent, '“两个人撑一把？”');
assert.equal(siteCalls[1].overrides.model, 'glm-5.3-200k');
assert.equal(siteCalls[1].options.includePreset, false);
assert.equal(apiConfig('chat').model,'talk');
assert.equal(ctx.getChatCompletionModel(), 'main');
profiles = [];
await assert.rejects(ask(), /不可用/);
assert.equal(siteCalls.length, 2);
await app.bindTavern('reply', '');
assert.equal(apiConfig('reply').model, 'deepseek-chat');
console.log('✓ 酒馆当前站点可指定副模型、第二站可独立拉取和绑定，主模型与失效绑定均不扣请求');

ctx.chat.at(-1).swipe_id = 1;
choices()[0].click();
assert.equal(inputs, 1); assert.equal(choices().length, 0);
$('dr-reply-close').click();
for (const key of ['replyNative', 'coordEnabled', 'familyEnabled']) {
    await app.saveCfg({ [key]: false }); await flush();
    const start = native; clickMenu(); $('mes_impersonate').click();
    assert.equal(native, start + 2); assert.ok(!dialog.open);
    await app.saveCfg({ [key]: true }); await flush();
}
$('option_continue').click(); assert.equal(continued,1);
const countBefore = calls.length;
ctx.streamingProcessor = { isFinished: false };
await assert.rejects(ask(), /剧情回复结束/);
ctx.streamingProcessor = null;
assert.equal(calls.length, countBefore);
plan.contentEmpty = true; plan.reasoning = '{"replies":["推理里的假正文"]}';
await assert.rejects(ask(), /思考/);
delete plan.contentEmpty; delete plan.reasoning;
console.log('✓ 原生接管可关闭、开关生效、其他按钮不受影响、拒绝过期分支和纯推理内容');

for (const action of ['stop', 'swipe', 'switch', 'close']) {
    open();
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    intercept = options => { started.resolve(options.signal); return release.promise; };
    $('dr-reply-generate').click();
    const signal = await started.promise;
    if (action === 'stop') $('dr-reply-generate').click();
    if (action === 'swipe') ctx.chat.at(-1).swipe_id++;
    if (action === 'switch') {
        ctx.chatId = 'other'; ctx.chatMetadata = {};
        await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
    }
    if (action === 'close') $('dr-reply-close').click();
    if (action !== 'swipe') assert.ok(signal.aborted);
    release.resolve(); intercept = null; await flush();
    if (action === 'switch' || action === 'close') assert.ok(!dialog.open);
    assert.equal(choices().length,0);
    assert.equal(inputs,1);
    assert.equal(jobs.size,0);
    $('dr-reply-close').click();
}
console.log('✓ 停止、重 roll、切窗口、关闭弹窗均丢弃旧结果');
