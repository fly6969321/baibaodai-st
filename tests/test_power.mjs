import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setupDom, createContext, installFetch, botMsg, TYPES, beginGeneration, interceptGeneration, emitPromptReady } from './harness.mjs';

setupDom();
const env = createContext({ chat: [botMsg('她在窗边等着。')] });
env.ctx.extensionSettings.baobaodai = { eyeApiUrl: 'https://writer.test/v1', eyeModel: 'writer',
    chatUseCoord: false, chatApiUrl: 'https://chat.test/v1', chatModel: 'friend' };
const calls = installFetch({ reply: body => body.model === 'friend' ? '听懂了。' : '{"cards":["第一张","第二张","第三张"]}' });
const serve = globalThis.fetch;
let intercept;
globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('panel.html')) return { ok: true, text: () => fs.readFileSync(new URL('../panel.html', import.meta.url), 'utf8') };
    if (intercept) await intercept(JSON.parse(options.body).model, options.signal);
    return serve(url, options);
};
const H = await import('../host.js'), S = await import('../state.js');
const { loadCfg } = await import('../config.js');
const { app, ready } = await import('../engine.js');
await import('../index.js'); await globalThis.__bbdReady; await ready();
const id = H.chatKey();
const power = (key, enabled) => app.saveCfg({ [key + 'Enabled']: enabled });
const stopMain = () => env.emitter.emit(TYPES.GENERATION_STOPPED);

assert.equal(document.querySelector('#dr-panel-head [role=switch]').dataset.power, 'family');
for (const key of ['chime','rain','coord']) {
    const page = document.querySelector('#dr-page-' + key);
    assert.equal(page.querySelectorAll('[data-power]').length, 1);
    assert.equal(page.querySelector('section:first-child .dr-delivery-head [data-power]').dataset.power, key);
}
await app.setRainMode(true, id);
await app.saveRainOptions({ auto: false }, id);
assert.equal((await app.writeRainNow(id)).ok, true);
const batch = S.readState().rainPending;
await S.change(s => { s.chatCue = { id: 'direction', scope: 'once', text: '弹幕的安排' }; });
await power('rain', false);
let request = await beginGeneration(env);
assert.doesNotMatch(JSON.stringify(request), /第一张/);
assert.match(JSON.stringify(request), /弹幕的安排/);
await stopMain();
await power('family', false);
const before = calls.length;
assert.equal((await app.writeRainNow(id, true)).ok, false);
assert.equal((await app.runCoordinator()).ok, false);
assert.equal((await app.previewDraw()).ok, false);
assert.match((await app.buildPool({ confirmed: true })).reason, /总开关已关闭/);
await assert.rejects(app.sendDingChat('聊一聊', id));
request = await beginGeneration(env);
assert.doesNotMatch(JSON.stringify(request), /第一张|弹幕的安排/);
assert.equal(calls.length, before);
assert.equal(S.readState().rainPending.id, batch.id);
assert.equal(S.readState().chatCue.id, 'direction');
await stopMain();
await power('family', true);
assert.equal(loadCfg().rainEnabled, false);
await app.setRainMode(false, id);
assert.equal(S.readState().rainPending.id, batch.id);
await app.setRainMode(true, id);
await power('coord', false); await power('rain', true);
request = await beginGeneration(env);
assert.match(JSON.stringify(request), /第一张/);
assert.doesNotMatch(JSON.stringify(request), /弹幕的安排/);
await stopMain();

await power('coord', true);
await app.withdrawRain(id);
let writerStarted, chatStarted, releaseWriter, releaseChat, writerSignal, chatSignal;
const started = Promise.all([new Promise(r => { writerStarted = r; }), new Promise(r => { chatStarted = r; })]);
intercept = (model, signal) => new Promise(resolve => {
    if (model === 'writer') { releaseWriter = resolve; writerSignal = signal; writerStarted(); }
    else { releaseChat = resolve; chatSignal = signal; chatStarted(); }
});
const writing = app.writeRainNow(id);
const chatting = app.sendDingChat('说说刚才的剧情', id);
await started;
assert.throws(() => app.withdrawRain('previous-chat'), /切换/);
assert.equal(writerSignal.aborted, false);
assert.equal(chatSignal.aborted, false);
await power('rain', false);
assert.equal(writerSignal.aborted, true);
assert.equal(chatSignal.aborted, false);
assert.equal((await writing).ok, false);
await app.saveRainOptions({ count: 2 }, id);
await app.setRainMode(false, id);
assert.equal(chatSignal.aborted, false);
releaseChat(); releaseWriter(); intercept = null;
await chatting;
assert.equal(S.readState().dingTurns.at(-1).assistant, '听懂了。');
assert.equal(S.readState().rainPending, null);

// Switching off after the preset is expanded must also remove that expansion from the final RP request.
await S.change(s => { s.chatCue = null; s.coordText = '只在开启时注入的调度'; });
await env.emitter.emit(TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
await interceptGeneration(env);
const expanded = H.getChatVar(S.COORD_VAR);
assert.match(expanded, /只在开启时/);
await power('coord', false);
const late = await emitPromptReady(env, 'normal', [{ role: 'system', content: '保留的预设正文' + expanded }, { role: 'user', content: '接下去' }]);
assert.deepEqual(late, [{ role: 'system', content: '保留的预设正文' }, { role: 'user', content: '接下去' }]);
await stopMain();
console.log('✓ 各页独立开关、总开关恢复、暂停中的待投纸条、并发取消隔离与最终请求');
