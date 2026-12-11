import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setupDom, createContext, installFetch, botMsg, userMsg, hiddenMsg, presetWith, BOTH_ENTRIES, TYPES, beginGeneration, interceptGeneration, emitPromptReady } from './harness.mjs';

setupDom();
const memory = botMsg('很早的正文，已被总结覆盖。');
memory.extra = { memory: '契约的副本一直少一页。' };
const older = botMsg('<details><summary>剧情小结</summary>律师把蓝信封还给她。</details><summary>约好再查印章。</summary>');
const long = botMsg('长'.repeat(4000) + '最后一句，红章倒了。');
const env = createContext({ chat: [memory, older, hiddenMsg('隐藏楼的暗号'), long], preset: presetWith([]) });
env.ctx.extensionSettings.baobaodai = { chimeEnabled: false, coordEnabled: false, eyeApiUrl: 'https://rain.test/v1', eyeModel: 'writer' };
const plan = { reply: '{"text":"信封上的倒章与收据缺角刚好吻合。"}' };
const calls = installFetch(plan), serve = globalThis.fetch;
let delayed;
globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('panel.html')) return { ok: true, text: () => fs.readFileSync(new URL('../panel.html', import.meta.url), 'utf8') };
    if (delayed) await delayed;
    return serve(url, options);
};
const { app, ready } = await import('../engine.js');
const H = await import('../host.js'), S = await import('../state.js');
await import('../index.js'); await globalThis.__bbdReady; await ready();
const id = H.chatKey();
const state = () => S.readState();
const send = userText => beginGeneration(env, 'normal', { userText });
async function reply() {
    env.ctx.chat.push(botMsg('她收起信封。'));
    await env.emitter.emit(TYPES.MESSAGE_RECEIVED, env.ctx.chat.length - 1, 'normal');
    await env.emitter.emit(TYPES.GENERATION_ENDED);
}
const suites = [];
async function test(name, run) { await run(); suites.push(name); console.log('✓', name); }

await test('页签顺序、模式切换和本局选项', async () => {
    assert.deepEqual([...document.querySelectorAll('.dr-tab')].map(b => b.dataset.page), ['chime', 'rain', 'coord']);
    document.querySelector('[data-page=rain]').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(state().rainMode, true);
    document.querySelector('[data-page=coord]').click(); assert.equal(state().rainMode, true);
    await app.saveRainOptions({ every: 3, floors: 2, count: 1, custom: '轻微的反讽', toggleTag: '伏笔回收' }, id);
    assert.equal(calls.length, 0);
});
await test('现写收到已有总结、小结、两楼完整正文和风格，不读卡池或隐藏楼', async () => {
    await S.change(s => { s.pool.cards.push({ id: 'secret', hook: '卡池机密', status: 'available' }); });
    env.ctx.chat.push(userMsg('她把收据放在桌上。'));
    const r = await app.writeRainNow(id); assert.equal(r.ok, true, r.reason);
    const body = calls.at(-1).body; assert.equal(body.model, 'writer');
    const input = body.messages[1].content;
    for (const fragment of ['一直少一页','律师把蓝信封','约好再查印章','最后一句，红章倒了','她把收据放在桌上','轻微的反讽',state().rainPending.tags[0]]) assert.ok(input.includes(fragment), fragment);
    assert.doesNotMatch(input, /隐藏楼的暗号|卡池机密|已被总结覆盖/);
    assert.equal((await app.writeRainNow(id)).ok, false); assert.equal(calls.length, 1);
});
await test('仅投主请求；停止、被删的注入保留；成功后重 roll 重新现写', async () => {
    const cue = state().rainPending;
    const variable = '{{getvar::director_chime_context}}';
    const template = '我的用法：贴合当前剧情时再挑选。\n' + variable + '\n使用说明结束。';
    const expanded = H.getChatVar(S.CHIME_VAR);
    assert.ok(expanded.includes(cue.cards[0]));
    for (const entries of [[], [{ content: template, enabled: false }], [{ content: template, triggers: ['swipe'] }]]) {
        env.ctx.chatCompletionSettings = presetWith(entries);
        const off = await beginGeneration(env);
        assert.ok(!off.some(m => m.content.includes(cue.cards[0]))); await reply();
        assert.equal(state().rainPending.id, cue.id);
        assert.equal(calls.length, 1);
    }
    env.ctx.chatCompletionSettings = presetWith([{ content: template }]);
    const quiet = await emitPromptReady(env, 'quiet', undefined, { raw: true });
    assert.equal(quiet.at(-1).content, template.replace(variable, ''));
    assert.equal(H.getChatVar(S.CHIME_VAR), expanded);
    const cont = await beginGeneration(env, 'continue');
    assert.ok(!cont.some(m => m.content.includes(cue.cards[0]))); await env.emitter.emit(TYPES.GENERATION_STOPPED);
    const request = await beginGeneration(env);
    assert.deepEqual(request.filter(m => m.content.includes(cue.cards[0])), [{ role: 'system', content: template.replace(variable, expanded) }]);
    assert.deepEqual(await emitPromptReady(env, 'quiet', [], { raw: true }), []);
    await env.emitter.emit(TYPES.GENERATION_STOPPED);
    assert.equal(state().rainPending.id, cue.id);
    const lost = await beginGeneration(env); lost.splice(lost.findIndex(m => m.content.includes(cue.cards[0])), 1);
    await reply(); assert.equal(state().rainPending.id, cue.id);
    await beginGeneration(env); await reply();
    assert.equal(state().rainPending, null); assert.equal(state().rainHistory.at(-1).id, cue.id);
    assert.equal(H.getChatVar(S.CHIME_VAR), '');
    plan.reply = '{"text":"副本页码之间夹着陌生笔迹。"}';
    const retry = await beginGeneration(env, 'swipe');
    assert.ok(!retry.some(m => m.content.includes(cue.cards[0])));
    assert.ok(retry.some(m => m.content.includes('陌生笔迹'))); assert.equal(calls.length, 2);
    await env.emitter.emit(TYPES.GENERATION_STOPPED);
});
await test('一问一答时，按三个助手回合的间隔投送', async () => {
    // The previous batch waited several replies for its preset entry. Its late
    // receipt must not reset the interval, just as with a reserved blind slip.
    plan.reply = '{"text":"门外的邮差放下一把黄铜钥匙。"}';
    const overdue = await send('她重新打开门。');
    assert.ok(overdue.some(m => m.content.includes('黄铜钥匙'))); await reply();
    plan.reply = '{"text":"账本的下一页已经有人替她签过名。"}';
    const count = calls.length;
    await send('第一句'); await reply(); await send('第二句'); await reply();
    assert.equal(calls.length, count);
    await beginGeneration(env, 'normal', { dryRun: true }); assert.equal(calls.length, count);
    const request = await send('第三句：翻开账本');
    assert.equal(calls.length, count + 1);
    assert.match(calls.at(-1).body.messages[1].content, /第三句：翻开账本/);
    assert.ok(request.some(m => m.content.includes('已经有人替她签过名'))); await reply();
});
await test('手动模式、撤回、切回盲投和切换聊天期间的迟到请求', async () => {
    await app.saveRainOptions({ auto: false, every: 1 }, id);
    const n = calls.length;
    await send('只手动'); await reply(); assert.equal(calls.length, n);
    plan.reply = '{"text":"门缝里落下一枚钥匙。"}';
    assert.ok((await app.writeRainNow(id)).ok);
    await app.withdrawRain(id);
    const prompt = await send('撤回后'); await reply(); assert.ok(!prompt.some(m => m.content.includes('一枚钥匙')));
    let release;
    delayed = new Promise(r => { release = r; });
    const old = app.writeRainNow(id);
    await new Promise(r => setTimeout(r, 15));
    await app.setRainMode(false, id); release(); delayed = null;
    assert.equal((await old).ok, false); assert.equal(state().rainPending, null);
    assert.ok(state().pool.cards.some(c => c.id === 'secret' && c.status === 'available'));
    const previousMeta = env.ctx.chatMetadata;
    env.ctx.chatMetadata = {}; env.ctx.chatId = 'another';
    await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
    assert.equal(state().rainMode, undefined); assert.equal(state().rainHistory, undefined);
    assert.throws(() => app.setRainMode(true, id), /切换/);
    assert.equal(previousMeta.baobaodai.rainOptions.custom, '轻微的反讽');
});
await test('空投重抽新票、停止回库，手动预留给下一轮', async () => {
    const here = H.chatKey();
    env.ctx.chatCompletionSettings = presetWith(BOTH_ENTRIES);
    await app.saveCfg({ chimeEnabled: true, poolTotalCount: 4, poolPlotOn: true, poolEmotionOn: false, chimeInjectCount: 1 });
    plan.reply = '剧情|老照片背面多了一行字\n剧情|抽屉里压着半张票根\n剧情|地址末尾涂过一遍\n剧情|名单最后是旧名';
    const built = await app.buildPool({ confirmed: true, expectedChatId: here });
    assert.ok(built.ok, built.reason);
    const count = calls.length;
    const blind = await app.drawNow(); assert.ok(blind.ok, blind.reason);
    assert.equal(calls.length, count);
    const held = blind.cards[0];
    await app.setRainMode(true, here);
    await app.saveRainOptions({ count: 1 }, here);
    assert.equal(H.getChatVar(S.CHIME_VAR), '');
    plan.reply = '{"text":"寄信人的袖口露出一个蓝色印记。"}';
    assert.ok((await app.writeRainNow(here)).ok);
    const live = await send('现在打开');
    assert.ok(live.some(m => m.content.includes('蓝色印记')));
    assert.ok(!live.some(m => m.content.includes(held.hook)));
    await reply();
    assert.equal(state().pool.cards.find(c => c.id === held.id).status, 'reserved');
    await app.setRainMode(false, here);
    const resumed = await send('继续'); assert.ok(resumed.some(m => m.content.includes(held.hook)));
    assert.ok(!resumed.some(m => m.content.includes('蓝色印记')));
    await reply();
    assert.equal(state().pool.cards.find(c => c.id === held.id).status, 'used');
    assert.equal(calls.length, count + 1);
    const history = state().history.length;
    const replay = await beginGeneration(env, 'swipe');
    const firstNew = state().pool.cards.find(c => c.status === 'reserved');
    assert.ok(firstNew && firstNew.id !== held.id);
    assert.ok(replay.some(m => m.content.includes(firstNew.hook)));
    assert.ok(!replay.some(m => m.content.includes(held.hook)));
    assert.equal(H.getChatVar(S.CHIME_VAR), '');
    await env.emitter.emit(TYPES.GENERATION_STOPPED);
    assert.equal(state().history.length, history);
    assert.equal(state().pool.cards.find(c => c.id === firstNew.id).status, 'available');
    const next = await app.drawNow(); assert.ok(next.ok, next.reason);
    const timer = state().lastDrawAt;
    await env.emitter.emit(TYPES.GENERATION_AFTER_COMMANDS, 'regenerate', {}, false);
    env.ctx.chat.pop(); await env.emitter.emit(TYPES.MESSAGE_DELETED);
    await globalThis.baobaodaiGenerationInterceptor(env.ctx.chat, 8000, () => {}, 'regenerate');
    const regen = await emitPromptReady(env, 'regenerate');
    const ids = state().pool.reroll.ids;
    const replacement = state().pool.cards.find(c => ids.includes(c.id));
    assert.ok(regen.some(m => m.content.includes(replacement.hook)));
    assert.ok(!regen.some(m => m.content.includes(held.hook) || m.content.includes(next.cards[0].hook)));
    env.ctx.chat.push(botMsg('重新回复')); await env.emitter.emit(TYPES.MESSAGE_RECEIVED, env.ctx.chat.length - 1, 'regenerate');
    await env.emitter.emit(TYPES.GENERATION_ENDED);
    assert.equal(state().pool.cards.filter(c => c.status === 'used').length, 2);
    assert.deepEqual(state().turnDelivery.ids, ids); assert.equal(state().lastDrawAt, timer);
    const fresh = await send('新的问题'); assert.ok(!fresh.some(m => m.content.includes(held.hook)));
    assert.ok(fresh.some(m => m.content.includes(next.cards[0].hook))); await reply();
    assert.equal(calls.length, count + 1);
});
await test('库存耗尽时重 roll 留空，下一轮手动预留保持可用', async () => {
    const here = H.chatKey();
    const reserved = await app.drawNow(); assert.ok(reserved.ok);
    const history = state().history.length;
    assert.equal(state().pool.cards.filter(c => c.status === 'available').length, 0);
    const n = calls.length;
    const rerolled = await beginGeneration(env, 'swipe');
    assert.ok(!rerolled.some(m => m.content.includes('候选事件，尚未发生')));
    assert.match(app.snapshot().diagnostic, /无可用纸条/);
    assert.equal(state().history.length, history);
    assert.deepEqual(state().pool.pending.ids, reserved.cards.map(c => c.id));
    assert.equal(calls.length, n);
    await env.emitter.emit(TYPES.GENERATION_STOPPED);
    assert.equal(H.chatKey(), here);
});
await test('每张单独掷标签；全池兜底、整组投送、逐张重掷、兼容旧纸条', async () => {
    const here = H.chatKey();
    await app.setRainMode(true, here);
    const { rainCue, rainOptions, rainTags, rollStyles } = await import('../rain.js');
    assert.equal(rainOptions({}).count, 3);
    assert.match(rainCue({ rainMode: true, rainPending: { id: 'old', text: '旧版纸条' } }).prompt, /旧版纸条/);
    const originalRandom = Math.random;
    try {
        const opts = rainOptions({ rainOptions: { tags: ['狗血', '甜宠'], extraTags: '重逢、狗血' } });
        const rolls = [0, 0.99, 0];
        Math.random = () => rolls.shift();
        assert.deepEqual(rollStyles(opts), ['狗血', '重逢', '狗血']);
        Math.random = () => 0;
        assert.deepEqual(rollStyles(opts, { tags: ['狗血', '甜宠', '重逢'] }), ['甜宠', '狗血', '狗血']);
        assert.deepEqual(rollStyles(opts, { tag: '狗血' }), ['甜宠','甜宠','甜宠']);
        assert.deepEqual(rainTags({ tag: '旧标签', cards: ['一','二'] }), ['旧标签','旧标签']);
        Math.random = () => 0.99;
        assert.deepEqual(rollStyles({ ...opts, tags: [] }), ['重逢','重逢','重逢']);
    } finally { Math.random = originalRandom; }
    const count = calls.length;
    await app.saveRainOptions({ count: 5, every: 1 }, here);
    await assert.rejects(app.saveRainOptions({ count: 6 }, here));
    await assert.rejects(app.saveRainOptions({ count: 0 }, here));
    const tags = state().rainOptions.tags;
    for (const toggleTag of tags) await app.saveRainOptions({ toggleTag }, here);
    plan.reply = JSON.stringify({cards: tags.concat('试写四','试写五')});
    const preview = await app.writeRainNow(here, true);
    assert.ok(preview.ok, preview.reason); assert.equal(calls.length, count + 1);
    assert.equal(preview.batch.tags.length, 5); assert.equal(state().rainPending, null);
    for (const [i, tag] of preview.batch.tags.entries()) {
        assert.ok(state().rainOptions.tagPool.some(t => t.name === tag));
        assert.ok(calls.at(-1).body.messages[1].content.includes((i + 1) + '. ' + tag));
    }
    await app.saveRainOptions({ addTag: '重逢' }, here);
    plan.reply = '{"cards":["不足一组"]}';
    assert.equal((await app.writeRainNow(here)).ok, false); assert.equal(state().rainPending, null);
    plan.reply = JSON.stringify({ cards: Array(5).fill('同一个变化') });
    assert.equal((await app.writeRainNow(here)).ok, false); assert.equal(state().rainPending, null);
    const cards = ['信封里有半张车票', '来客认错了旧姓', '座位上放着两把雨伞', '故人的账单还没结', '寄件时间比约定早一天'];
    plan.reply = JSON.stringify({ cards });
    env.ctx.chat.push(botMsg('门外的脚步声停了。'));
    const prompt = await send('要见的人到了吗？');
    const written = state().rainPending; assert.deepEqual(written.tags, Array(5).fill('重逢')); assert.deepEqual(written.cards, cards);
    assert.equal(calls.length, count + 4);
    assert.match(calls.at(-1).body.messages[1].content, /每条纸条的标签（按序）】\n1\. 重逢[\s\S]+5\. 重逢/);
    const original = prompt.find(m => cards.every(c => m.content.includes(c))).content;
    assert.match(original, /本轮候选剧情纸条/); await reply();
    const histories = state().rainHistory.length, cadence = state().rainLastDrawAt;
    env.ctx.chat.at(-1).mes = '被刷掉的独有结局'; env.ctx.chat.at(-1).extra = { memory: '被刷掉的独有总结' };
    await app.saveRainOptions({ toggleTag: '狗血' }, here);
    const initial = state().turnDelivery;
    for (const type of ['swipe', 'regenerate']) {
        const variants = cards.map((_, i) => type + ' 的新机会 ' + i);
        plan.reply = JSON.stringify({ cards: variants });
        const regen = await beginGeneration(env, type);
        assert.ok(regen.some(m => variants.every(c => m.content.includes(c))));
        assert.ok(!regen.some(m => m.content === original));
        const materials = calls.at(-1).body.messages[1].content;
        assert.doesNotMatch(materials, /被刷掉的独有结局|被刷掉的独有总结/);
        assert.ok(materials.includes(Array.from({ length: 5 }, (_, i) => (i + 1) + '. 狗血').join('\n')));
        if (type === 'swipe') {
            await env.emitter.emit(TYPES.GENERATION_STOPPED);
            assert.equal(state().turnDelivery.key, initial.key);
            assert.equal(state().rainPending, null);
        } else {
            env.ctx.chat.at(-1).mes = '新的候选带来另一种结局';
            await env.emitter.emit(TYPES.MESSAGE_RECEIVED, env.ctx.chat.length - 1, type);
            await env.emitter.emit(TYPES.GENERATION_ENDED);
        }
    }
    assert.equal(calls.length, count + 6); assert.equal(state().rainHistory.length, histories + 1);
    assert.notEqual(state().turnDelivery.key, initial.key); assert.equal(state().rainLastDrawAt, cadence);
    assert.deepEqual(state().rainHistory.at(-1).cards, cards.map((_, i) => 'regenerate 的新机会 ' + i));
    await app.saveRainOptions({ auto: false }, here);
    const queued = cards.map((_, i) => '留给下一轮的候选 ' + i);
    plan.reply = JSON.stringify({ cards: queued });
    assert.ok((await app.writeRainNow(here)).ok);
    const saved = state().rainPending.id;
    plan.reply = '无效响应';
    const failed = await beginGeneration(env, 'swipe');
    assert.ok(!failed.some(m => m.content.includes('本轮候选剧情纸条')));
    await env.emitter.emit(TYPES.GENERATION_STOPPED);
    assert.equal(state().rainPending.id, saved);
    const next = await send('下一轮');
    assert.ok(next.some(m => queued.every(c => m.content.includes(c)))); await reply();
    const noCard = await send('再下一轮'); assert.ok(!noCard.some(m => m.content.includes('本轮候选剧情纸条'))); await reply();
    const quietCalls = calls.length;
    assert.ok(!(await beginGeneration(env, 'swipe')).some(m => m.content.includes('本轮候选剧情纸条')));
    assert.equal(calls.length, quietCalls);
    await env.emitter.emit(TYPES.GENERATION_STOPPED);
});
await test('旧标签池迁移、批量添加、逐个停用和删除，空池刷新后仍为空', async () => {
    const here = H.chatKey();
    const { rainOptions } = await import('../rain.js');
    await S.change(s => { s.rainOptions = { tags: ['狗血'], extraTags: '旧信、旧信，狗血' }; });
    assert.deepEqual(rainOptions(state()).tags, ['狗血', '旧信']);
    await app.saveRainOptions({ extraTags: '旧信、临时标签' }, here);
    await app.saveRainOptions({ extraTags: '旧信' }, here);
    assert.ok(!state().rainOptions.tagPool.some(t => t.name === '临时标签'));
    await app.saveRainOptions({ addTag: '错递的花、陌生来信，错递的花', group: '际遇' }, here);
    let o = state().rainOptions;
    assert.equal(o.extraTags, undefined);
    assert.deepEqual(o.tagPool.find(t => t.name === '旧信'), { name: '旧信', group: '自定义' });
    assert.equal(o.tagPool.filter(t => t.name === '错递的花').length, 1);
    assert.equal(o.tagPool.find(t => t.name === '陌生来信').group, '际遇');
    await assert.rejects(app.saveRainOptions({ addTag: '错递的花' }, here), /已有标签/);
    await app.saveRainOptions({ toggleTag: '旧信' }, here);
    assert.ok(!state().rainOptions.tags.includes('旧信'));
    assert.ok(state().rainOptions.tagPool.some(t => t.name === '旧信'));
    for (const t of o.tagPool) await app.saveRainOptions({ removeTag: t.name }, here);
    o = rainOptions(JSON.parse(JSON.stringify(state())));
    assert.deepEqual(o.tagPool, []); assert.deepEqual(o.tags, []);
    const before = calls.length, empty = await app.writeRainNow(here, true);
    assert.equal(empty.ok, false); assert.match(empty.reason, /标签池为空/); assert.equal(calls.length, before);
    await app.saveRainOptions({ addTag: '旧信', group: '悬念' }, here);
    assert.deepEqual(state().rainOptions.tagPool, [{ name: '旧信', group: '悬念' }]);
});

await test('独立写手、提示词与参考实际进入请求，试写及停止均保留待投和历史', async () => {
    const here = H.chatKey(), { apiConfig } = await import('../config.js');
    const eye = apiConfig('chime'), coord = apiConfig('coord'), chat = apiConfig('chat');
    assert.deepEqual(apiConfig('rain'), eye);
    await app.saveRelay('rain', { name: '写手专线', url: 'https://writer.test/v1', model: 'writer-independent', key: 'writer-test-key' });
    const writerId = app.snapshot().cfg.rainRelayId;
    await assert.rejects(app.removeRelay(writerId), /绑定/);
    const models = await app.listModels('rain');
    assert.ok(models.models.length); assert.match(calls.at(-1).url, /writer\.test\/v1\/models$/);
    await app.saveCfg({ rainPrompt: '在一个动作里埋线索。', rainReference: '写法样例，细节落在票根上。' });
    await app.saveRainOptions({ auto: true, every: 1, count: 2 }, here);
    const cards = ['多出一张侧门票根', '有人折起领口的回执'];
    plan.reply = JSON.stringify({ cards }); assert.ok((await app.writeRainNow(here)).ok);
    const cfg = app.snapshot().cfg;
    assert.ok(!Object.hasOwn(cfg, 'rainReference')); assert.equal(cfg.rainPrompt.split('写法样例，细节落在票根上。').length, 2);
    const { normalizeCfg } = await import('../config.js');
    assert.equal(normalizeCfg(cfg).rainPrompt, cfg.rainPrompt);
    assert.equal(normalizeCfg({ rainPrompt: cfg.rainPrompt, rainReference: '写法样例，细节落在票根上。' }).rainPrompt, cfg.rainPrompt);
    const pending = state().rainPending, history = state().rainHistory, cadence = state().rainLastDrawAt;
    const samples = ['试写中的雨折断了窗上的一枝花', '试写中的客人把车钥匙落下了'];
    plan.reply = JSON.stringify({ cards: samples });
    const preview = await app.writeRainNow(here, true); assert.ok(preview.ok, preview.reason);
    assert.deepEqual(preview.batch.cards, samples);
    const call = calls.at(-1); assert.match(call.url, /writer\.test\/v1\/chat\/completions$/);
    assert.equal(call.body.model, 'writer-independent');
    for (const fragment of ['在一个动作里埋线索。', '写法样例，细节落在票根上。', '恰好 2 个']) assert.ok(call.body.messages[0].content.includes(fragment));
    assert.match(call.body.messages[1].content, /旧信/);
    assert.deepEqual(state().rainPending, pending); assert.deepEqual(state().rainHistory, history); assert.equal(state().rainLastDrawAt, cadence);
    let release; delayed = new Promise(r => { release = r; });
    const cancelled = app.writeRainNow(here, true);
    try {
        for (let i = 0; i < 100 && !app.snapshot().rainRoll; i++) await new Promise(r => setTimeout(r, 5));
        assert.ok(app.snapshot().rainManualBusy); app.stopRainManual(here);
        assert.equal((await cancelled).ok, false);
    } finally { release(); delayed = null; }
    assert.deepEqual(state().rainPending, pending);
    const prompt = await send('现在递给我'); assert.ok(prompt.some(m => cards.every(c => m.content.includes(c))));
    assert.ok(!prompt.some(m => samples.some(c => m.content.includes(c)))); await reply();
    plan.reply = '{"cards":["隔壁柜台认出了那件雨衣","便笺被折出另一行字"]}';
    const reroll = await beginGeneration(env, 'swipe');
    assert.ok(reroll.some(m => m.content.includes('隔壁柜台'))); assert.equal(calls.at(-1).body.model, 'writer-independent');
    await env.emitter.emit(TYPES.GENERATION_STOPPED);
    plan.reply = '{"cards":["电话又响了半声","玻璃门反照出另一双鞋"]}';
    const auto = await send('收好信封'); assert.ok(auto.some(m => m.content.includes('玻璃门')));
    assert.equal(calls.at(-1).body.model, 'writer-independent'); await reply();
    await app.selectRelay('rain', app.snapshot().cfg.eyeRelayId, 'writer-on-shared-relay');
    assert.equal(apiConfig('rain').url, eye.url); assert.equal(apiConfig('rain').model, 'writer-on-shared-relay');
    assert.deepEqual(apiConfig('chime'), eye); assert.deepEqual(apiConfig('coord'), coord); assert.deepEqual(apiConfig('chat'), chat);
    await app.saveCfg({ rainUseEye: true, rainPrompt: '', rainReference: '' });
    assert.deepEqual(apiConfig('rain'), eye); assert.equal(app.snapshot().cfg.rainPrompt, app.getDefaultPrompts().rainPrompt);
});
await test('现写面板的保存按钮各自生效，标签支持表单添加及管理删除', async () => {
    const el = id => document.getElementById(id);
    const ids = [...document.querySelectorAll('#dr-panel [id]')].map(e => e.id);
    assert.equal(new Set(ids).size, ids.length);
    async function until(check) {
        for (let i = 0; i < 80; i++) {
            if (check()) return;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.fail('面板没有出现预期状态');
    }
    const optionsHeader = document.querySelector('[data-fold="rainoptions"]');
    const options = el('dr-rain-options');
    assert.equal(optionsHeader.getAttribute('aria-expanded'), 'false');
    assert.ok(options.classList.contains('hide') && options.contains(el('dr-rain-tag-form')) && options.contains(el('dr-rain-options-save')));
    optionsHeader.click();
    assert.equal(optionsHeader.getAttribute('aria-expanded'), 'true');
    assert.ok(!options.classList.contains('hide'));
    await until(() => !el('dr-rain-add').disabled);
    el('dr-rain-newtag').value = '留错号码';
    el('dr-rain-group').value = '悬念';
    el('dr-rain-tag-form').requestSubmit();
    await until(() => document.querySelector('[data-tag="留错号码"]'));
    assert.ok(state().rainOptions.tags.includes('留错号码'));
    el('dr-rain-manage').click();
    document.querySelector('[data-remove-tag="留错号码"]').click();
    await until(() => !document.querySelector('[data-tag="留错号码"]'));
    const revision = app.snapshot().cfg.relayRevision;
    el('dr-rain-floors').value = '7'; el('dr-rain-floors').dispatchEvent(new window.Event('input'));
    el('dr-rain-options-save').click(); await until(() => state().rainOptions.floors === 7);
    assert.equal(app.snapshot().cfg.relayRevision, revision);
    optionsHeader.click();
    optionsHeader.click();
    assert.equal(el('dr-rain-floors').value, '7');
    assert.equal(el('dr-rain-reference'), null);
    el('dr-rain-prompt').value = '参考票根上的号码。';
    el('dr-rain-prompt').dispatchEvent(new window.Event('input'));
    el('dr-rain-prompt-save').click();
    await until(() => app.snapshot().cfg.rainPrompt === '参考票根上的号码。');
    assert.equal(state().rainOptions.floors, 7);
});
await test('共享条目关闭时跳过自动写手；宏展开后关闭模块保留待投和预设说明', async () => {
    env.ctx.chatMetadata = {}; env.ctx.chatId = 'shared-entry';
    await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
    const here = H.chatKey(), before = calls.length;
    const entry = { content: '保留这段说明。\n{{getvar::director_chime_context}}' };
    env.ctx.chatCompletionSettings = presetWith([{ ...entry, enabled: false }]);
    await app.setRainMode(true, here); await app.saveRainOptions({ every: 1, count: 1 }, here);
    env.ctx.chat.push(botMsg('等待了一回合。'));
    const disabled = await send('这轮正好到点。'); await reply();
    assert.equal(calls.length, before); assert.ok(!state().rainPending);
    assert.ok(!disabled.some(m => m.content.includes('本轮候选剧情纸条')));
    env.ctx.chatCompletionSettings = presetWith([entry]);
    plan.reply = '{"cards":["抽屉夹层只放着一张座位签。"]}';
    await env.emitter.emit(TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
    env.ctx.chat.push(userMsg('她拉开抽屉。'));
    await interceptGeneration(env);
    const expanded = env.ctx.substituteParams(entry.content);
    assert.match(expanded, /座位签/); assert.equal(calls.length, before + 1);
    const pending = state().rainPending.id;
    await app.saveCfg({ rainEnabled: false });
    const sent = await emitPromptReady(env, 'normal', [{ role: 'system', content: expanded }]);
    await reply();
    assert.deepEqual(sent, [{ role: 'system', content: '保留这段说明。\n' }]);
    assert.equal(state().rainPending.id, pending); assert.ok(!state().rainHistory?.length);
});
await test('按实际回复编号记录选用，重刷不串楼，最近八组之外仍能避重', async () => {
    env.ctx.chatMetadata = {}; env.ctx.chatId = 'idea-selection';
    await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
    const here = H.chatKey();
    await app.saveCfg({ rainEnabled: true });
    await app.setRainMode(true, here); await app.saveRainOptions({ auto: false, count: 2 }, here);
    env.ctx.chatCompletionSettings = presetWith(BOTH_ENTRIES);
    const unused = '买菜回来的邻居拎着一串钥匙', used = '退回的家书信封背后盖着明天的邮戳';
    plan.reply = JSON.stringify({ cards: [unused, used] });
    assert.ok((await app.writeRainNow(here)).ok);
    const batch = state().rainPending;
    const request = await send('她拿起桌上的家书。');
    assert.ok(request.some(m => m.content.includes('<!--jiji-pick:' + batch.id + ':N-->')));
    const answer = botMsg('她对着信封上的邮戳看了两遍，日期竟是明天。\n<!--jiji-pick:' + batch.id + ':2-->');
    env.ctx.chat.push(answer); const floor = env.ctx.chat.length - 1;
    await env.emitter.emit(TYPES.MESSAGE_RECEIVED, floor, 'normal'); await env.emitter.emit(TYPES.GENERATION_ENDED);
    assert.deepEqual(state().rainHistory.at(-1).selected, [2]);
    const archive = state().rainHistory;
    const { selectionFor, adoptedGroups, ideaKey, repeatsUsed } = await import('../rain-selection.js');
    const raw = text => ({ ...answer, mes: text });
    const receipt = n => '<!--jiji-pick:' + batch.id + ':' + n + '-->';
    assert.deepEqual(selectionFor(raw(receipt('0')), batch), []);
    assert.deepEqual(selectionFor(raw(receipt('2，1')), batch), [1, 2]);
    for (const text of ['这轮没回报', receipt('3'), receipt('0,1'), receipt('N'), receipt('1') + '\n' + receipt('2'),
        '<think>\n' + receipt('1') + '\n</think>', String.fromCharCode(96).repeat(3) + '\n' + receipt('1') + '\n' + String.fromCharCode(96).repeat(3),
        '<!--jiji-pick:old:1-->']) assert.equal(selectionFor(raw(text), batch), null);
    assert.deepEqual(adoptedGroups([raw('重刷的回复')], archive), []);
    assert.deepEqual(adoptedGroups([{ ...answer, is_system: true }], archive), []);
    assert.deepEqual(adoptedGroups([{ ...answer, is_user: true }], archive), []);
    assert.deepEqual(adoptedGroups([answer], archive), [{ floor: 0, ideas: [used] }]);
    assert.ok(repeatsUsed(ideaKey('退回的家书信封背后盖着明天的邮戳！'), [ideaKey(used)]));
    assert.ok(repeatsUsed(ideaKey('那封多次被退回的家书信封背后竟然盖着明天的邮戳'), [ideaKey('这封多次被退回的家书信封背后竟然盖着明天的邮戳')]));
    // Each ordinary reply gets a fresh batch; only its chosen item reaches the next writer.
    for (let i = 1; i <= 8; i++) {
        const pair = ['备用的候选暗号' + i, '主角采用的暗号' + i];
        plan.reply = JSON.stringify({ cards: pair });
        assert.ok((await app.writeRainNow(here)).ok);
        const input = calls.at(-1).body.messages[1].content;
        assert.ok(!input.includes(unused) && !input.includes('备用的候选暗号'));
        assert.ok(!input.includes('近期已投纸条'));
        const recent = input.split('【最近已选用的鬼点子')[1];
        if (i === 1) assert.ok(recent.includes(floor + ' 楼 · ' + used));
        if (i > 5) assert.ok(!recent.includes(used));
        if (i > 6) assert.ok(!recent.includes('主角采用的暗号' + (i - 6)));
        if (i > 1) assert.ok(recent.includes('主角采用的暗号' + (i - 1)));
        await send('继续第' + i + '次调查。');
        const next = state().rainPending;
        env.ctx.chat.push(botMsg('她读完了那行字。\n<!--jiji-pick:' + next.id + ':2-->'));
        await env.emitter.emit(TYPES.MESSAGE_RECEIVED, env.ctx.chat.length - 1, 'normal');
        await env.emitter.emit(TYPES.GENERATION_ENDED);
    }
    assert.equal(state().rainHistory.length, 9);
    const historyView = document.getElementById('dr-rain-history');
    for (let wait = 0; wait < 30 && !historyView.querySelector('button'); wait++) await new Promise(r => setTimeout(r, 10));
    assert.equal(historyView.querySelectorAll('details').length, 8);
    historyView.querySelector('button').click();
    assert.equal(historyView.querySelectorAll('details').length, Math.min(16, app.snapshot().records.rainHistory.length));
    const oldRecord = historyView.querySelector('[data-id="' + batch.id + '"]');
    assert.equal(oldRecord.querySelector('.dr-picked').textContent, '已选用 ✅');
    assert.ok(oldRecord.querySelector('p').textContent.includes(used + '\u00a0已选用 ✅'));
    plan.reply = JSON.stringify({ cards: [used + '。', '巷口的摊主在收旧报纸'] });
    const dup = await app.writeRainNow(here); assert.equal(dup.ok, false); assert.match(dup.reason, /已选用/);
    assert.ok(!state().rainPending);
    const material = calls.at(-1).body.messages[1].content.split('【最近已选用的鬼点子')[1];
    assert.ok(!material.includes(used)); assert.ok(!material.includes(unused));
    env.ctx.chat[floor] = raw('这次她将信交给了邮差。');
    assert.ok((await app.writeRainNow(here, true)).ok);
    assert.ok(!calls.at(-1).body.messages[1].content.includes(unused));
});
await test('538 楼投放后在 540 楼总结隐藏，按助手回合在 548、558 楼按期投送', async () => {
    const chat = Array.from({ length: 539 }, (_, i) => i % 2 ? userMsg('发言' + i) : botMsg('回复' + i));
    const floorAnchor = '537:' + H.hash('发言537');
    env.ctx.chat = chat; env.ctx.chatId = 'summary-at-540';
    env.ctx.chatMetadata = { baobaodai: {
        rainMode: true, rainOptions: { auto: true, every: 5, count: 1 },
        rainAt: 269, rainAnchor: floorAnchor, rainHistory: [{ id: 'rain-538', floor: 538, cards: ['已投'] }],
    } };
    env.ctx.chatCompletionSettings = presetWith(BOTH_ENTRIES);
    await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
    const start = calls.length;
    plan.reply = () => JSON.stringify({ cards: ['新线索' + calls.length] });
    for (let floor = 540; floor <= 558; floor += 2) {
        const payload = await send('玩家发言' + (floor - 1));
        const due = floor === 548 || floor === 558;
        assert.equal(payload.some(m => m.content.includes('<!--jiji-pick:')), due, '回复楼 ' + floor);
        await reply();
        if (floor === 540) {
            chat.slice(0, 539).forEach(m => { m.is_system = true; });
            chat[540].extra = { memory: '只保留这段总结' };
            // Reload the old saved clock after a summary, as on an in-place upgrade.
            Object.assign(env.ctx.chatMetadata.baobaodai, { rainAt: 269, rainAnchor: floorAnchor });
            delete env.ctx.chatMetadata.baobaodai.rainTurnDate;
            delete env.ctx.chatMetadata.baobaodai.rainLastDrawAt;
            await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
        }
        if (floor === 544) {
            await beginGeneration(env, 'continue'); await env.emitter.emit(TYPES.GENERATION_STOPPED);
            await beginGeneration(env, 'swipe'); await env.emitter.emit(TYPES.GENERATION_STOPPED);
            // Another summarizer hides the last two player turns. They still count.
            chat[541].is_system = chat[543].is_system = true;
        }
    }
    assert.equal(calls.length - start, 2);
    assert.deepEqual(state().rainHistory.map(row => row.floor), [538, 548, 558]);
    assert.ok(!calls[start].body.messages[1].content.includes('玩家发言543'));
});
await test('空投与捣蛋在同一组连续角色回复后到期；忽略系统楼和同楼重掷', async () => {
    const injectedAt = [];
    for (const rain of [false, true]) {
        env.ctx.chat = [botMsg('开场'), userMsg('开门'), botMsg('此前已投')];
        env.ctx.chatId = 'cadence-parity-' + rain;
        env.ctx.chatMetadata = { baobaodai: {
            rainMode: rain, lastDrawAt: 1, rainAt: 1, rainAnchor: H.anchorOf(H.messages()),
            rainTurnDate: String(env.ctx.chat[1].send_date), rainOptions: { auto: true, every: 5, count: 1 },
            rainHistory: rain ? [{ id: 'old', floor: 2, date: String(env.ctx.chat[2].send_date), cards: ['旧点子'] }] : [],
        } };
        await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
        await app.saveCfg({ chimeN: 5, chimeEnabled: true, chimeInjectCount: 1, poolTotalCount: 4, poolPlotOn: true, poolEmotionOn: false });
        if (!rain) {
            plan.reply = '剧情|老照片背面多了一行字\n剧情|抽屉里压着半张票根\n剧情|地址末尾涂过一遍\n剧情|名单最后是旧名';
            const r = await app.buildPool({ confirmed: true, expectedChatId: H.chatKey() }); assert.ok(r.ok, r.reason);
        }
        plan.reply = JSON.stringify({ cards: ['壁钟里有一封信'] });
        const before = calls.length;
        env.ctx.chat.push(hiddenMsg('角色甲回答'), botMsg('角色乙跟着说'),
            { ...botMsg('系统通知'), is_system: true, extra: { type: 'generic' } });
        env.ctx.chat.at(-2).swipes = ['旧回复', '角色乙跟着说'];
        const early = await send('还有呢？');
        assert.ok(!early.some(m => m.content.includes('壁钟里有一封信')));
        assert.equal(state().pool.pending, null);
        assert.equal(calls.length, before);
        await reply(); env.ctx.chat.push(botMsg('另一位角色补充'));
        const due = await send('去看看。');
        const text = rain ? state().rainPending?.cards[0] : state().activeCards[0]?.hook;
        assert.ok(text && due.some(m => m.content.includes(text)));
        assert.equal(calls.length - before, rain ? 1 : 0);
        await reply();
        injectedAt.push(rain ? state().rainHistory.at(-1).floor : state().turnDelivery.floor);
    }
    assert.deepEqual(injectedAt, [10, 10]);
});
await test('单开捣蛋叽，按第 5、10、15 个回复投；同楼重掷与摘要隐藏独立于发言锚点', async () => {
    env.ctx.chat = [botMsg('开场'), userMsg('我听着。')];
    env.ctx.chatId = 'consecutive-role-replies';
    env.ctx.chatMetadata = {};
    await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
    await app.saveCfg({ chimeEnabled: false, coordEnabled: false, rainEnabled: true });
    await app.setRainMode(true, H.chatKey());
    await app.saveRainOptions({ auto: true, every: 5, count: 1 }, H.chatKey());
    plan.reply = () => JSON.stringify({ cards: ['这次的提议' + calls.length] });
    const start = calls.length;
    for (let n = 1; n <= 15; n++) {
        if (n === 10) plan.reply = '暂时无效';
        const payload = await beginGeneration(env);
        assert.equal(payload.some(m => m.content.includes('<!--jiji-pick:')), n === 5 || n === 15);
        await reply();
        if (n === 5 || n === 10) {
            const floor = env.ctx.chat.length - 1;
            env.ctx.chat[1].is_system = true;
            plan.reply = () => JSON.stringify({ cards: ['新版本' + calls.length] });
            const variants = [];
            for (const type of ['swipe', 'regenerate', 'swipe']) {
                await env.emitter.emit(TYPES.GENERATION_AFTER_COMMANDS, type, {}, false);
                if (type === 'regenerate') { env.ctx.chat.pop(); await env.emitter.emit(TYPES.MESSAGE_DELETED); }
                await interceptGeneration(env, type);
                const req = await emitPromptReady(env, type);
                const prompt = req.find(m => m.content.includes('<!--jiji-pick:'));
                assert.ok(prompt, type + ' 应在投放楼给出新纸条');
                const id = prompt.content.match(/<!--jiji-pick:([\w-]+):N-->/)[1];
                variants.push(id);
                env.ctx.chat[floor] = botMsg('角色选择这个版本。\n<!--jiji-pick:' + id + ':1-->');
                await env.emitter.emit(TYPES.MESSAGE_RECEIVED, floor, type === 'regenerate' ? 'normal' : type);
                const ended = env.emitter.emit(TYPES.GENERATION_ENDED);
                // Tavern's next generation can start before the end listener settles.
                if (type !== 'swipe') void ended; else await ended;
            }
            assert.equal(new Set(variants).size, 3);
            assert.equal(state().rainHistory.at(-1).id, variants[2]);
            assert.equal(state().rainHistory.at(-1).floor, floor);
        }
    }
    assert.equal(calls.length - start, 9);
    const dueFloor = env.ctx.chat.length - 1;
    // Another frontend deletes the reply before it starts a normal generation.
    env.ctx.chat.pop(); await env.emitter.emit(TYPES.MESSAGE_DELETED);
    const rebuilt = await beginGeneration(env);
    assert.ok(rebuilt.some(m => m.content.includes('<!--jiji-pick:')));
    await reply(); assert.equal(state().rainHistory.at(-1).floor, dueFloor);

    const blindCount = calls.length, clock = state().rainLastDrawAt;
    await beginGeneration(env); await reply();
    // The previously delivered assistant is now directly above this ordinary floor.
    await env.emitter.emit(TYPES.GENERATION_AFTER_COMMANDS, 'regenerate', {}, false);
    env.ctx.chat.pop(); await env.emitter.emit(TYPES.MESSAGE_DELETED); await interceptGeneration(env, 'regenerate');
    const off = await emitPromptReady(env, 'regenerate');
    assert.ok(!off.some(m => m.content.includes('<!--jiji-pick:')));
    await reply(); assert.equal(calls.length, blindCount);

    const everyRoll = document.getElementById('dr-rain-all-rerolls');
    everyRoll.click(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(state().rainOptions.rerollEveryFloor, true);
    for (const type of ['swipe', 'regenerate']) {
        const req = await beginGeneration(env, type);
        assert.ok(req.some(m => m.content.includes('<!--jiji-pick:')));
        env.ctx.chat.at(-1).mes = '选择新版本' + type;
        await env.emitter.emit(TYPES.MESSAGE_RECEIVED, dueFloor + 1, type);
        await env.emitter.emit(TYPES.GENERATION_ENDED);
    }
    assert.equal(calls.length, blindCount + 2);
    assert.equal(state().rainLastDrawAt, clock);
    assert.equal(state().rainHistory.at(-1).floor, dueFloor + 1);
    await env.emitter.emit(TYPES.MESSAGE_SWIPED, dueFloor + 1);
    assert.equal(calls.length, blindCount + 2);
    for (let n = 2; n <= 5; n++) {
        const req = await beginGeneration(env);
        assert.equal(req.some(m => m.content.includes('<!--jiji-pick:')), n === 5);
        await reply();
    }
});
console.log(suites.length + ' 组捣蛋叽测试通过');
