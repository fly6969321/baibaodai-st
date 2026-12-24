import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setupDom, createContext, installFetch, botMsg, presetWith, TYPES, beginGeneration, emitPromptReady } from './harness.mjs';

setupDom();
const env = createContext({ chat: [botMsg('门口有一只旧箱子。')], preset: presetWith([]) });
env.ctx.chat[0].swipes = ['门口有一只旧箱子。', '另一种开场']; env.ctx.chat[0].swipe_id = 0;
env.ctx.extensionSettings.baobaodai = { chimeEnabled: false, coordUseEye: true, eyeApiUrl: 'https://other.test/v1', eyeModel: 'generation-model',
    chatUseCoord: false, chatApiUrl: 'https://private.test/v1', chatApiKey: 'dummy', chatModel: 'chat-only' };
const plan = {};
const calls = installFetch(plan), capture = globalThis.fetch;
let waitForModel;
globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('panel.html')) return { ok: true, text: () => fs.readFileSync(new URL('../panel.html', import.meta.url), 'utf8') };
    if (waitForModel) await waitForModel;
    return capture(url, opts);
};
const { ready, app } = await import('../engine.js');
const H = await import('../host.js'), S = await import('../state.js');
await import('../index.js');
await globalThis.__bbdReady; await ready();
const state = () => S.readState();
const chat = text => app.sendDingChat(text, H.chatKey());
const answer = (direction = null, edit = null) => { plan.reply = JSON.stringify({ reply: '私聊内容', direction, edit }); };
const once = text => ({ text, scope: 'once' });
const end = async () => {
    env.ctx.chat.push(botMsg('已生成新的回复'));
    await env.emitter.emit(TYPES.MESSAGE_RECEIVED, env.ctx.chat.length - 1, 'normal');
    await env.emitter.emit(TYPES.GENERATION_ENDED);
};
const suites = [];
async function test(name, fn) { await fn(); suites.push(name); console.log('✓', name); }

await test('私聊使用独立连接和模型，延续历史，闲聊不动正文或注入', async () => {
    answer(); const rev = state().revision;
    await chat('他刚才真的很嘴硬'); await chat('你也这么觉得？');
    assert.equal(state().revision, rev);
    assert.equal(env.ctx.chat.length, 1);
    assert.equal(state().dingTurns.length, 2);
    assert.equal(state().chatCue, undefined);
    assert.equal(H.getChatVar(S.COORD_VAR), '');
    assert.match(calls.at(-1).url, /private\.test/);
    assert.equal(calls.at(-1).body.model, 'chat-only');
    assert.ok(!Object.hasOwn(calls.at(-1).body, 'max_tokens'));
    assert.match(calls.at(-1).body.messages[1].content, /他刚才真的很嘴硬/);
});

await test('普通中文与 Markdown 直接私聊，混合文本中的指令不执行', async () => {
    const before = state().dingTurns.length;
    plan.reply = '确实有点直白。\n\n- **停一下**，让他先开口。';
    await chat('这么说也太直白了吧？');
    assert.equal(state().dingTurns.at(-1).assistant, plan.reply);
    assert.equal(state().dingTurns.length, before + 1);
    plan.reply = '举个例子：\n' + JSON.stringify({ reply: '可以这样安排', direction: once('样例不应生效') });
    await chat('举个例子？');
    assert.equal(state().dingTurns.at(-1).assistant, '可以这样安排');
    assert.match(state().dingTurns.at(-1).receipt, /未执行/);
    assert.equal(state().chatCue, undefined);
    plan.reply = '{"reply":"先让他停一拍。","direction":null,}';
    await chat('你接着说'); assert.equal(state().dingTurns.at(-1).assistant, '先让他停一拍。');
    assert.equal(state().chatCue, undefined);
    plan.reply = '123'; await chat('你会数数吗'); assert.equal(state().dingTurns.at(-1).assistant, '123');
});
await test('聊天记录的列表、加粗、段落和引用均按文档结构显示', async () => {
    const { formatReply } = await import('../chat-format.js');
    const body = formatReply('接着聊。\n\n- **第二，让他先说**：别点破。\n- 再等一拍。\n\n> 开门了吗？\n\n<img> 作为文字。');
    assert.equal(body.querySelector('strong').textContent, '第二，让他先说');
    assert.equal(body.querySelectorAll('li').length, 2);
    assert.equal(body.querySelector('blockquote').textContent, '开门了吗？');
    assert.equal(body.querySelectorAll('p').length, 2);
    assert.equal(body.querySelector('img'), null);
});

await test('私聊正文与剧情安排保留到末尾，指令仍清理宏', async () => {
    const reply = '这是一条长回复。'.repeat(800) + '正文结束';
    const instruction = '先听清楚再决定。'.repeat(200) + '{{标记}}安排结束';
    plan.reply = JSON.stringify({ reply, direction: once(instruction) });
    await chat('让这条安排在下一轮生效');
    assert.equal(state().dingTurns.at(-1).assistant, reply);
    assert.equal(state().chatCue.text, instruction.replace('{{标记}}', '｛｛标记｝｝'));
    answer(once('')); await chat('清掉一次性安排');
});

await test('站点标记截断时保留私聊文字，不改楼、不下达新指令、不重试', async () => {
    const before = calls.length, floor = env.ctx.chat[0].mes;
    plan.finishReason = 'length';
    answer(once('不要投放'), { floor: 0, from: '旧箱子', to: '新箱子' });
    await chat('修改第0楼的旧箱子');
    assert.equal(state().dingTurns.at(-1).assistant, '私聊内容');
    assert.match(state().dingTurns.at(-1).receipt, /未执行/);
    assert.equal(state().chatCue, null);
    assert.equal(env.ctx.chat[0].mes, floor);
    assert.equal(calls.length, before + 1);
    delete plan.finishReason;
});

await test('无需预设宏，只在匹配的主请求投送；空停止保留，成功后撤下', async () => {
    answer(once('门外响起两声叩门。')); await chat('下一轮让人敲门');
    const prompt = await beginGeneration(env, 'normal', { userText: '谁在门外？' });
    assert.match(JSON.stringify(prompt), /两声叩门/);
    assert.doesNotMatch(JSON.stringify(prompt), /私聊内容|嘴硬/);
    assert.doesNotMatch(JSON.stringify(await emitPromptReady(env, 'quiet', [], { raw: true })), /两声叩门/);
    await env.emitter.emit(TYPES.GENERATION_STOPPED);
    assert.equal(state().chatCue.scope, 'once');
    const second = await beginGeneration(env);
    second.splice(second.findIndex(m => m.content.includes('两声叩门')), 1);
    await end();
    assert.equal(state().chatCue.scope, 'once');
    await beginGeneration(env); await end(); assert.equal(state().chatCue, null);
});

await test('可替换持续安排，旧请求的回执不会撤掉新安排', async () => {
    answer(once('原先的安排')); await chat('按上次说的来');
    await beginGeneration(env);
    answer({ text: '换一个持续安排', scope: 'ongoing' }); await chat('改主意了，这几轮换个走向');
    await end(); assert.equal(state().chatCue.text, '换一个持续安排');
    await beginGeneration(env); await end(); assert.equal(state().chatCue.scope, 'ongoing');
    answer(once('')); await chat('撤回刚才的安排'); assert.equal(state().chatCue, null);
});

let saves = 0, renders = 0;
env.ctx.saveChat = async () => { saves++; };
env.ctx.updateMessageBlock = () => { renders++; };
const edit = { floor: 0, from: '旧箱子', to: '行李箱' };
await test('只改明确点名的原文和当前 swipe，同条话能调整下一轮', async () => {
    answer(null, edit);
    await assert.rejects(chat('我们来猜猜那个箱子里有什么'), /点名/);
    await assert.rejects(chat('不要改第0楼的箱子'), /点名/);
    await assert.rejects(chat('先聊聊第0楼怎么改'), /点名/);
    await assert.rejects(chat('第0楼不改了'), /点名/);
    await assert.rejects(chat('第0楼怎么改比较好？'), /点名/);
    await assert.rejects(chat('修改第一〇楼的箱子'), /点名/);
    env.ctx.chat[0].extra = { display_text: '旧渲染' };
    env.ctx.chat[0].swipe_info = [{ extra: { display_text: '分支缓存' } }, { extra: { display_text: '另一分支' } }];
    answer(once('楼梯响了一声'), edit);
    await chat('把第零楼的旧箱子改成行李箱，下一轮再来点动静');
    assert.deepEqual(env.ctx.chat[0].swipes, ['门口有一只行李箱。', '另一种开场']);
    assert.equal(env.ctx.chat[0].mes, env.ctx.chat[0].swipes[0]);
    assert.equal(env.ctx.chat[0].extra.display_text, undefined);
    assert.deepEqual(env.ctx.chat[0].swipe_info.map(m => m.extra.display_text), [undefined, '另一分支']);
    assert.equal(state().chatCue.text, '楼梯响了一声');
    assert.ok(saves && renders);
    assert.match(state().dingTurns.at(-1).receipt, /已改写第 0 楼/);
});

await test('改楼失败、格式错误和目标过期均保留原数据', async () => {
    const history = state().dingTurns.length;
    answer(once('无效的新安排'), edit);
    await assert.rejects(chat('改写#0'), /唯一匹配/);
    assert.equal(state().chatCue.text, '楼梯响了一声');
    plan.reply = '{not json}'; await assert.rejects(chat('闲聊'));
    assert.equal(state().dingTurns.length, history);
    env.ctx.saveChat = async () => { throw Error('保存失败'); };
    answer(null, { floor: 0, from: '行李箱', to: '木箱' });
    env.ctx.chat[0].extra.display_text = '缓存';
    env.ctx.chat[0].swipe_info[0].extra.display_text = '分支缓存';
    await assert.rejects(chat('帮我改第０楼'), /保存失败/);
    assert.equal(env.ctx.chat[0].extra.display_text, '缓存');
    assert.equal(env.ctx.chat[0].swipe_info[0].extra.display_text, '分支缓存');
    assert.equal(env.ctx.chat[0].mes, '门口有一只行李箱。');
    assert.equal(state().dingTurns.length, history);
});

await test('等待改楼时被隐藏的楼层和已改为系统消息的楼层均保留原文', async () => {
    env.ctx.saveChat = async () => {};
    const msg = env.ctx.chat[0], history = state().dingTurns.length;
    for (const key of ['is_system', 'type']) {
        let release;
        waitForModel = new Promise(resolve => { release = resolve; });
        answer(once('不要覆盖旧安排'), { floor: 0, from: '行李箱', to: '木箱' });
        const pending = chat('修改第0楼的行李箱');
        await new Promise(resolve => setImmediate(resolve));
        if (key === 'is_system') msg.is_system = true;
        else msg.extra.type = 'system';
        release(); waitForModel = null;
        await assert.rejects(pending, /已变化/);
        msg.is_system = false; delete msg.extra.type;
        assert.equal(msg.mes, '门口有一只行李箱。');
        assert.equal(state().dingTurns.length, history);
    }
});

await test('酒馆明确返回保存失败时回滚，旧楼省略 swipe_id 时只更新第一分支', async () => {
    const msg = env.ctx.chat[0], history = state().dingTurns.length;
    delete msg.swipe_id;
    answer(null, { floor: 0, from: '行李箱', to: '木箱' });
    env.ctx.saveChat = async () => false;
    await assert.rejects(chat('修改第0楼的行李箱'), /保存失败/);
    assert.equal(msg.mes, '门口有一只行李箱。');
    assert.equal(state().dingTurns.length, history);
    assert.equal(msg.swipe_info[0].extra.display_text, '分支缓存');
    env.ctx.saveChat = async () => {};
    await chat('修改第0楼的行李箱');
    assert.equal(msg.mes, '门口有一只木箱。');
    assert.deepEqual(msg.swipes, [msg.mes, '另一种开场']);
    assert.equal(msg.swipe_info[0].extra.display_text, undefined);
    answer(null, { floor: 0, from: '木箱', to: '行李箱' });
    await chat('修改第0楼的木箱');
    msg.swipe_id = 0;
});

await test('空分支列表按普通楼处理，越界分支拒绝改写', async () => {
    const msg = env.ctx.chat[0], branches = msg.swipes;
    msg.swipes = [];
    answer(null, { floor: 0, from: '行李箱', to: '木箱' });
    await chat('修改第0楼的行李箱');
    assert.equal(msg.mes, '门口有一只木箱。');
    assert.deepEqual(msg.swipes, []);
    msg.mes = branches[0];
    msg.swipes = branches;
    msg.swipe_id = 2;
    await assert.rejects(chat('修改第0楼的行李箱'), /分支已变化/);
    assert.equal(msg.mes, '门口有一只行李箱。');
    assert.equal(msg.swipes.length, 2);
    msg.swipe_id = 0;
});

await test('同聊天等待时改楼和切换聊天，丢弃过期编辑及迟到回包', async () => {
    let release;
    waitForModel = new Promise(resolve => { release = resolve; });
    answer(null, { floor: 0, from: '行李箱', to: '纸箱' });
    const p = chat('帮我改第0楼');
    await new Promise(resolve => setImmediate(resolve));
    env.ctx.chat[0].mes += '（新编辑）'; release(); waitForModel = null;
    await assert.rejects(p, /已变化/);
    waitForModel = new Promise(resolve => { release = resolve; });
    answer(once('不可串场'));
    const old = chat('安排下一轮'); const rejected = assert.rejects(old);
    await new Promise(resolve => setImmediate(resolve));
    env.ctx.chatId = 'another'; env.ctx.chatMetadata = {}; env.ctx.chat = [botMsg('另一个开场')];
    await env.emitter.emit(TYPES.CHAT_CHANGED); await ready();
    release(); waitForModel = null; await rejected;
    assert.equal(state().dingTurns, undefined); assert.equal(state().chatCue, undefined);
});
console.log(suites.length + ' 组场外私聊测试通过');
