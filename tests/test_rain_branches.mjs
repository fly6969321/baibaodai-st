import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setupDom, createContext, installFetch, botMsg, userMsg, TYPES, beginGeneration } from './harness.mjs';

setupDom();
const env = createContext({ chat: Array.from({ length: 173 }, (_, i) => i % 2 ? userMsg('旧对话') : botMsg('旧回复')) });
env.ctx.extensionSettings.baobaodai = { chimeEnabled: false, coordEnabled: false, eyeApiUrl: 'https://writer.test/v1', eyeModel: 'writer' };
let calls = 0;
const plan = { reply: () => JSON.stringify({ cards: ['来信' + ++calls, '旧照片' + calls] }) };
const requests = installFetch(plan);
const serve = globalThis.fetch;
globalThis.fetch = (url, opts) => String(url).endsWith('panel.html')
    ? Promise.resolve({ ok: true, text: () => fs.readFileSync(new URL('../panel.html', import.meta.url), 'utf8') }) : serve(url, opts);
const { app, ready } = await import('../engine.js');
const { readState } = await import('../state.js');
const { archiveCurrent, cardRecords } = await import('../card-records.js');
const { discardedRainIds } = await import('../rain-selection.js');
await import('../index.js'); await globalThis.__bbdReady; await ready();

const key = app.snapshot().chatId;
await app.setRainMode(true, key); await app.saveRainOptions({ auto: false, count: 2 }, key);
assert.ok((await app.writeRainNow(key)).ok);
assert.equal(document.getElementById('dr-rain-delivery').textContent, '待投 2 条');
assert.equal(document.querySelector('#dr-rain-text .dr-picked'), null);
const versions = [], ids = [], floor = 174;
for (let i = 0; i <= 10; i++) {
    const type = i ? 'swipe' : 'normal';
    // Tavern advances the swipe index before it replaces the same message in place.
    if (i === 4) env.ctx.chat[floor].swipe_id = i;
    const payload = await beginGeneration(env, type, i ? {} : { userText: '她拆开包裹。' });
    const prompt = payload.find(m => m.content.includes('<!--jiji-pick:'));
    const id = prompt.content.match(/<!--jiji-pick:([\w-]+):N-->/)[1];
    ids.push(id);
    // The third alternative intentionally omits its receipt.
    const choice = i === 8 ? '0' : i === 9 ? '1,2' : '2';
    const answer = botMsg('信中写的是第 ' + (i === 4 ? 3 : i) + ' 个地址。' + (i === 2 ? '' : '\n<!--jiji-pick:' + id + ':' + choice + '-->'));
    versions.push(answer);
    Object.assign(env.ctx.chat[floor] ||= {}, answer, { swipe_id: i, swipes: versions.map(m => m.mes), swipe_info: versions.map(m => ({ send_date: m.send_date })) });
    await env.emitter.emit(TYPES.MESSAGE_RECEIVED, floor, type);
    await env.emitter.emit(TYPES.GENERATION_ENDED);
}
assert.equal(readState().rainHistory.length, 11);
assert.equal(new Set(readState().rainHistory.map(row => row.series)).size, 1);
const pick = i => Object.assign(env.ctx.chat[floor], { swipe_id: i, mes: versions[i].mes, send_date: versions[i].send_date });
pick(2);
const next = [...env.ctx.chat, userMsg('按这个地址出发。')];
assert.deepEqual([...discardedRainIds(next, readState().rainHistory)].sort(), ids.filter((_, i) => i !== 2).sort());
pick(3);
await env.emitter.emit(TYPES.MESSAGE_SWIPED, floor);
await new Promise(r => setTimeout(r, 30));
assert.equal(readState().rainHistory.length, 11);
assert.equal(document.getElementById('dr-rain-delivery').textContent, '174 楼');
const labelsAt = selector => Array.from(document.querySelectorAll(selector + ' .dr-picked'), mark => mark.textContent);
const used = '已选用 ✅';
assert.deepEqual(labelsAt('#dr-rain-text'), [used]);
assert.match(document.getElementById('dr-rain-text').textContent, /旧照片4\u00a0已选用 ✅/);
const historyAt = i => '#dr-rain-history [data-id="' + ids[i] + '"]';
assert.deepEqual(labelsAt(historyAt(3)), [used]);
assert.deepEqual(labelsAt(historyAt(8)), []);
assert.deepEqual(labelsAt(historyAt(9)), [used, used]);
assert.equal(document.querySelector(historyAt(3)).textContent.match(/174 楼/g)?.length, 1);
assert.doesNotMatch(document.querySelector(historyAt(3) + ' summary').textContent, /已选用/);
await beginGeneration(env, 'continue');
env.ctx.chat[floor].mes += '\n信纸背面还有一行小字。';
env.ctx.chat[floor].send_date = 'continued';
env.ctx.chat[floor].swipes[3] = env.ctx.chat[floor].mes;
await env.emitter.emit(TYPES.MESSAGE_RECEIVED, floor, 'appendFinal');
await env.emitter.emit(TYPES.GENERATION_ENDED);
app.refresh();
assert.doesNotMatch(document.querySelector(historyAt(3) + ' summary').textContent, /非当前回复/);
const before = structuredClone(readState().rainHistory);
const currentFile = env.ctx.chatId;
env.ctx.chatId = '单独保存的剧情'; archiveCurrent({ rainHistory: [before[5]] }); env.ctx.chatId = currentFile;
env.ctx.chat.push(userMsg('我们就去第四个地址。'));
await env.emitter.emit(TYPES.MESSAGE_SENT, floor + 1);
assert.deepEqual(readState().rainHistory.map(b => b.id), [ids[3]]);
assert.equal(calls, 11);
archiveCurrent({ rainHistory: before }); // stale metadata must not repopulate discarded branches
const archived = cardRecords(readState()).rainHistory;
assert.deepEqual(new Set(archived.map(b => b.id)), new Set([ids[3], ids[5]]));
assert.equal(archived.find(b => b.id === ids[5]).file, '单独保存的剧情');
assert.equal(env.ctx.chat[floor].swipes.length, 11);
assert.ok((await app.writeRainNow(key, true)).ok);
const writerInput = requests.at(-1).body.messages[1].content;
const adoptedSection = writerInput.match(/【最近已选用的鬼点子[^】]*】\n([^【]*)/);
assert.equal(adoptedSection?.[1].trim(), '174 楼 · 旧照片4');
await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
assert.equal(readState().rainHistory.length, 1);
// Older versions can be reconciled from Tavern's swipe text. Unidentified records survive.
const legacy = before.map(({ series, replyHash, ...row }) => row);
const removed = discardedRainIds(env.ctx.chat, [...legacy, { id: 'different', floor, selected: [1] }]);
assert.ok(!removed.has(ids[3]) && !removed.has('different'));
assert.ok(removed.has(ids[1]));
console.log('✓ 174 楼初投后重掷十次，切回早期版本，续聊清理，跨存档独立及旧回执兼容');
