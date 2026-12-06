import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setupDom, createContext, installFetch, botMsg, TYPES } from './harness.mjs';
setupDom();
const characters = ['A.png', 'B.png'].map(avatar => ({ name: '同名角色', avatar, description: '角色设定' }));
const env = createContext({ characters, chatId: '同名存档', chat: [botMsg('当前剧情。')] });
env.ctx.extensionSettings.baobaodai = { eyeApiUrl: 'https://writer.test/v1', eyeModel: 'writer',
    chatUseCoord: false, chatApiUrl: 'https://chat.test/v1', chatModel: 'friend' };
const oldTurn = { user: 'A 的旧话题', assistant: 'A 的旧答复', receipt: '' };
const oldBatch = { id: 'old-A', cards: ['A 未选事件', 'A 已选事件'], selected: [2], floor: 0, date: '旧日期' };
const oldState = { dingTurns: [oldTurn], rainHistory: [oldBatch] };
const calls = installFetch({ reply: body => body.model === 'friend' ? '继续说吧。' : '{"cards":["新信封","未拆的车票","留错的电话"]}' });
const serve = globalThis.fetch, scans = [];
globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('panel.html')) return { ok: true, text: () => fs.readFileSync(new URL('../panel.html', import.meta.url), 'utf8') };
    if (url === '/api/characters/chats') {
        const query = JSON.parse(opts.body); scans.push(query);
        return { ok: true, json: async () => query.avatar_url === 'A.png'
            ? [{ file_id: 'A旧局', chat_metadata: { baobaodai: JSON.stringify(oldState) } }] : [] };
    }
    return serve(url, opts);
};
const { app, ready } = await import('../engine.js');
const { loadCardRecords, moveCardRecords } = await import('../card-records.js');
await import('../index.js'); await globalThis.__bbdReady; await ready(); await loadCardRecords();
async function select(index, file, state = {}, messages = [botMsg('此局另有开场')]) {
    env.ctx.characterId = index; env.ctx.chatId = file; env.ctx.chatMetadata = { baobaodai: structuredClone(state) };
    env.ctx.chat = messages;
    await env.emitter.emit(TYPES.CHAT_CHANGED); await ready(); await loadCardRecords();
}
const snap = () => app.snapshot();
assert.deepEqual(scans, [{ avatar_url: 'A.png', metadata: true }]);
assert.deepEqual(snap().records.dingTurns.map(t => t.user), ['A 的旧话题']);
assert.equal(snap().records.rainHistory[0].id, 'old-A');
await app.sendDingChat('接着聊 A', snap().chatId);
assert.equal(JSON.parse(calls.at(-1).body.messages[1].content).privateConversation[0].context, '同卡其他聊天');
await app.setRainMode(true, snap().chatId);
assert.ok((await app.writeRainNow(snap().chatId, true)).ok);
assert.doesNotMatch(calls.at(-1).body.messages[1].content, /A 已选事件|A 未选事件/);
await select(1, '同名存档');
assert.equal(snap().records.dingTurns.length, 0); assert.equal(snap().records.rainHistory.length, 0);
await app.sendDingChat('只聊 B', snap().chatId);
assert.deepEqual(JSON.parse(calls.at(-1).body.messages[1].content).privateConversation, []);
await select(0, 'A旧局', oldState, [Object.assign(botMsg('剧情展开。\n<!--jiji-pick:old-A:2-->'), { send_date: '旧日期' })]);
assert.deepEqual(snap().records.dingTurns.map(t => t.user), ['A 的旧话题', '接着聊 A']);
assert.equal(snap().records.rainHistory.length, 1);
await app.setRainMode(true, snap().chatId);
assert.ok((await app.writeRainNow(snap().chatId, true)).ok);
assert.match(calls.at(-1).body.messages[1].content, /A 已选事件/);
assert.doesNotMatch(calls.at(-1).body.messages[1].content, /A 未选事件/);
assert.equal(scans.length, 2);
moveCardRecords('A.png', 'A-renamed.png'); env.ctx.characters[0].avatar = 'A-renamed.png';
assert.equal(snap().records.dingTurns.length, 2);
const saved = JSON.parse(JSON.stringify(env.ctx.extensionSettings));
env.ctx.extensionSettings = saved; await select(0, 'A新局');
assert.equal(snap().records.rainHistory.length, 1); assert.equal(snap().state.rainHistory, undefined);
moveCardRecords('A-renamed.png'); assert.equal(snap().records.dingTurns.length, 0);
await select(1, 'B新局'); assert.deepEqual(snap().records.dingTurns.map(t => t.user), ['只聊 B']);
env.ctx.groupId = 'team'; await select(1, '群局', { dingTurns: [{ user: '群里的讨论', assistant: '群里的答复' }] });
assert.equal(snap().cardKey, null); assert.deepEqual(snap().records.dingTurns.map(t => t.user), ['群里的讨论']);
console.log('✓ 同名卡隔离、旧记录归档、跨局接聊、当前剧情避重、改名与重载');
