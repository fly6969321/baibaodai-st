import { isOn } from './config.js';
import * as H from './host.js';
import { prepare, finish, onChatChanged, onChatClosed, invalidateGrounding, reboot, app, VERSION, checkChannels } from './engine.js';
import { mountPanel } from './panel.js';
import { CHIME_VAR, COORD_VAR, chimeText, coordText, setDiagnostic, notify, epoch, readState, deliveryForReroll, bindReplayVariable, releaseReplayVariable, validRainReplay } from './state.js';
import { sendDingChat, currentChatCue, consumeChatCue } from './dingchat.js';
import { suggestReplies } from './reply.js';
import { moveCardRecords } from './card-records.js';
import { rainCue, consumeRain, settleRainHistory } from './rain.js';

const SKIP_TYPES = ['impersonate', 'quiet'];
const REROLL_TYPES = ['regenerate', 'swipe'];

let active = null;
let settling = Promise.resolve();
let groupTurn = null;
const grounding = new Map();

function newGenerationId() {
    return 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function remember(replace, ms = H.messages()) {
    ms.forEach(m => {
        if (replace || !grounding.has(m.index)) grounding.set(m.index, H.groundingSignature(m));
    });
}

function changedAt(index) {
    const m = H.messageAt(index);
    if (!m) return true;
    const previous = grounding.get(index);
    const signature = H.groundingSignature(m);
    grounding.set(index, signature);
    return previous === undefined || previous !== signature;
}

async function onBeforeGeneration(type, _params, dryRun) {
    // 预设编辑器点 token 预览也会走生成流程；不挡住就是每次预览白烧一次付费接口
    if (dryRun) return;
    if (SKIP_TYPES.indexOf(type) >= 0) return;
    // Tavern can unlock the swipe button before the previous delivery is saved.
    const initialChat = H.chatKey();
    await settling;
    if (initialChat !== H.chatKey()) return;
    releaseReplayVariable();
    if (active && (active.ended || !isOn())) {
        const previous = active;
        active = null;
        await finish({ chatId: previous.chatId, generationId: previous.generationId,
            ok: false, verifiedInjection: false, reason: 'no-reply' });
    }
    const chatId = H.chatKey();
    if (!chatId || !isOn()) return;
    if (groupTurn) groupTurn.seen++;
    const reroll = REROLL_TYPES.includes(type);
    const chat = H.ctx().chat;
    const event = {
        chatId,
        generationId: newGenerationId(),
        type: type || 'normal',
        reroll,
        // Regenerate removes the reply before the interceptor. Adjacent
        // character replies may share a player anchor, so capture the floor now.
        targetFloor: reroll ? chat.length - (chat.at(-1)?.is_user ? 0 : 1) : undefined,
        continuation: type === 'continue',
        groupFollowup: !!(groupTurn && groupTurn.seen > 1),
    };
    active = { event, chatId, generationId: event.generationId, gotReply: false, ready: false, generationData: null, request: null };
}

// AFTER_COMMANDS 发生在用户消息入库之前。官方拦截器位于入库之后、
// 世界书扫描和预设宏展开之前；dryRun 不会调用它。
export async function generationInterceptor(_chat, _contextSize, _abort, type) {
    if (SKIP_TYPES.indexOf(type) >= 0) return;
    const current = active;
    if (!current || current.chatId !== H.chatKey()) return;
    if (current.preparing) return current.preparing;
    const previousStream = H.streamStatus();
    current.previousStream = previousStream && previousStream.processor;
    current.preparing = (async () => {
        // Some frontends delete the last reply and request a normal generation.
        // Detect replacement only after any new player message has entered chat.
        const ms = H.messages(), before = readState(), event = current.event;
        const lastDelivery = before.turnDelivery;
        if (event.type === 'normal' && lastDelivery?.floor === ms.length) {
            const replacement = { ...event, reroll: true, targetFloor: ms.length };
            if (deliveryForReroll(before, replacement, ms) === lastDelivery) Object.assign(event, replacement);
        }
        // A failed/cancelled replacement must never pick up a manual cue
        // queued for the next turn, even when the preparation deadline wins.
        const previous = event.reroll && deliveryForReroll(before, event, ms);
        try { current.replay = await prepare(current.event); } catch (_) {}
        if (!current.replay && previous) current.replay = { mode: previous.mode, key: previous.key, prompt: '' };
        if (active !== current || current.chatId !== H.chatKey()) return;
        const state = readState();
        current.storyModule = state.rainMode ? 'rain' : 'chime';
        if (state.rainMode) {
            if (!event.continuation && checkChannels(event.type).chime) {
                if (!event.reroll) current.rain = rainCue(state);
                else if (current.replay?.mode === 'rain' && current.replay.batch) current.rain = current.replay;
            }
            // Keep a separately queued batch out of continuations and replacement requests.
            if (event.reroll || !current.rain) bindReplayVariable(event, current.rain || { mode: 'rain', prompt: '' });
        } else if (current.replay?.mode === 'pool') bindReplayVariable(event, current.replay);
        const prepared = H.messages();
        current.anchor = H.anchorOf(prepared, true);
        current.baseline = H.replyBaseline(prepared);
        current.injectionText = H.getChatVar(CHIME_VAR);
        current.coordInjectionText = H.getChatVar(COORD_VAR);
        current.ready = true;
        remember(true, prepared);
    })();
    return current.preparing;
}

function matchesType(current, type) {
    type = type || 'normal';
    return type === current.event.type
        || (current.event.type === 'regenerate' && type === 'normal')
        || (current.event.type === 'continue' && ['append', 'appendFinal'].indexOf(type) >= 0);
}

function onGenerationData(data, dryRun) {
    if (!active || !active.ready || active.request || dryRun || active.chatId !== H.chatKey()) return;
    if (data && Array.isArray(data.prompt)) active.generationData = data;
}

function removeExpansion(messages, text) {
    if (!text) return;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.role !== 'system') continue;
        if (typeof m.content === 'string' && m.content.includes(text)) {
            const content = m.content.replaceAll(text, '');
            if (content.trim()) messages[i] = { ...m, content };
            else messages.splice(i, 1);
        } else if (Array.isArray(m.content)) {
            const content = m.content.map(part => part?.type === 'text' && typeof part.text === 'string' ? { ...part, text: part.text.replaceAll(text, '') } : part)
                .filter(part => part?.type !== 'text' || part.text?.trim());
            if (content.length) messages[i] = { ...m, content };
            else messages.splice(i, 1);
        }
    }
}

function onRequestReady(data) {
    if (!Array.isArray(data?.messages) || !H.chatKey()) return;
    const current = active, state = readState();
    const pending = rainCue(state), story = chimeText(state), coord = coordText(state);
    // Auxiliary generations can also expand the preset while a batch is queued.
    if (!current?.ready || !current.generationData || current.chatId !== H.chatKey() ||
        current.request || SKIP_TYPES.includes(data.type) || !matchesType(current, data.type)) {
        if (data !== current?.request) {
            const expansions = new Set([story, coord, pending?.prompt, current?.injectionText, current?.coordInjectionText]);
            for (const text of expansions) removeExpansion(data.messages, text);
        }
        return;
    }
    current.request = data;
    const rain = current.rain;
    const rainLive = rain && isOn('rain') && state.rainMode && checkChannels(current.event.type).chime &&
        (rain.batch ? validRainReplay(state, rain) : state.rainPending?.id === rain.id);
    if (pending && (!rainLive || pending.id !== rain.id)) removeExpansion(data.messages, pending.prompt);
    // A withdrawal or replacement can happen after Tavern expanded the preset.
    // Do not deliver either a withdrawn instruction or a new, unbound batch.
    if (current.injectionText !== story || !isOn(current.storyModule) || (current.storyModule === 'rain' ? !rainLive : state.rainMode)) {
        removeExpansion(data.messages, current.injectionText);
        if (story !== current.injectionText) removeExpansion(data.messages, story);
        current.storySuppressed = true;
    }
    if (current.coordInjectionText !== coord) {
        removeExpansion(data.messages, current.coordInjectionText);
        removeExpansion(data.messages, coord);
    }
    if (!rainLive) current.rain = null;
    releaseReplayVariable(current.event);
    current.cueEpoch = epoch;
    const cue = currentChatCue();
    if (cue) {
        const firstTurn = data.messages.findIndex(m => m.role !== 'system');
        data.messages.splice(firstTurn < 0 ? data.messages.length : firstTurn, 0, { role: 'system', content: cue.prompt });
        current.chatCue = cue;
    }
}

function onReply(index, type) {
    const current = active;
    if (!current || !current.ready || current.chatId !== H.chatKey() || !matchesType(current, type)) return;
    const stream = H.streamStatus();
    if (stream && matchesType(current, stream.type) && stream.messageId === Number(index)
        && stream.processor !== current.previousStream) current.streamEvidence = stream;
    if (H.hasNewReply(index, current.baseline, current.event.type)) {
        current.gotReply = true;
        current.replyIndex = Number(index);
        if (current.ended) return completeGeneration(false);
    }
}

async function completeGeneration(stopped) {
    const current = active;
    if (!current) return;
    if (current.chatId !== H.chatKey()) { active = null; return; }
    // 流式 finalize 先 ENDED，后 MESSAGE_RECEIVED，不能靠事件先后猜成功。
    // 此时 processor 仍在上下文中，正文已更新；onErrorStreaming 会设置 isStopped。
    const stream = H.streamStatus() || current.streamEvidence;
    const ownStream = stream && matchesType(current, stream.type);
    // 切聊天后旧流可能还在结束；新拦截器之前已经存在的流不属于本轮。
    if (ownStream && (stream.processor === current.previousStream || (!stream.finished && !stream.failed))) {
        current.ended = true;
        return;
    }
    const hasReply = current.ready && (ownStream
        ? stream.finished && !stream.failed && H.hasNewReply(stream.messageId, current.baseline, current.event.type)
        : current.gotReply && H.hasNewReply(current.replyIndex, current.baseline, current.event.type));
    const partial = !!(hasReply && ownStream && stream.aborted);
    // 无请求 ID 的 ENDED 也可能来自别的聊天/后台生成。没有流或正文证据时
    // 保留会话，等迟到正文或下一次生成再收尾，不能提前抹掉当前回复的归属。
    if (!ownStream && !hasReply && !stopped) { current.ended = true; return; }
    const verifiedInjection = H.promptContainsText(current.request && current.request.messages, current.injectionText);
    const ok = current.storyModule === 'chime' && !!hasReply && verifiedInjection;
    const reason = ownStream && stream.failed ? 'generation-error'
        : !hasReply ? (stopped || (ownStream && stream.aborted) ? 'stopped' : 'no-reply')
        : !verifiedInjection ? 'not-injected' : '';
    active = null;
    releaseReplayVariable(current.event);
    const delivery = { chatId: current.chatId, key: current.generationId, anchor: current.anchor,
        floor: ownStream ? stream.messageId : current.replyIndex };
    if (hasReply && current.injectionText && !verifiedInjection && !current.storySuppressed) {
        setDiagnostic('本轮最终请求没有包含纸条变量内容；请检查预设条目的启用状态、触发类型和上下文预算。待投纸条已保留。');
    }
    const rainReply = current.rain && H.ctx().chat[delivery.floor];
    const reportSource = rainReply && { mes: rainReply.mes, is_user: rainReply.is_user, is_system: rainReply.is_system,
        send_date: rainReply.send_date, extra: { ...rainReply.extra } };
    settling = (async () => {
        await finish({ chatId: current.chatId, generationId: current.generationId, ok, verifiedInjection, partial, reason,
            receipt: ok ? { ...delivery, mode: 'pool' } : null });
        if (hasReply && current.rain && H.promptContainsText(current.request?.messages, current.rain.prompt)) {
            await consumeRain(current.rain, current.chatId, current.cueEpoch, { ...delivery, mode: 'rain' }, reportSource);
        }
        if (hasReply && current.chatCue?.scope === 'once' && H.promptContainsText(current.request?.messages, current.chatCue.prompt)) {
            await consumeChatCue(current.chatCue.id, current.chatId, current.cueEpoch);
        }
        if (current.chatId === H.chatKey()) remember(true);
    })().catch(e => setDiagnostic(e.message || e));
    return settling;
}

function onGenerationEnded() { return completeGeneration(false); }
function onGenerationStopped() { return completeGeneration(true); }

async function onEdited(index) {
    if (active && !active.ended) return;
    if (!changedAt(Number(index))) return;
    try { await invalidateGrounding(Number(index)); } catch (_) {}
}

async function onDeleted() {
    // 重生成会先删掉最后一楼再生成，生成中的删楼不能当成她手动删
    if (active && !active.ended) return;
    grounding.clear();
    try { await invalidateGrounding(H.messages().length); } catch (_) {}
    remember(true);
}

function register() {
    const { source, types } = H.events();
    if (!source || !types) throw Error('酒馆事件系统不可用');
    // 必须用 on：once 不返回 listener 的 Promise，拿不到阻塞主流程的等待
    source.on(types.GENERATION_AFTER_COMMANDS, onBeforeGeneration);
    source.on(types.GENERATE_AFTER_DATA, onGenerationData);
    source.on(types.CHAT_COMPLETION_SETTINGS_READY, onRequestReady);
    source.on(types.MESSAGE_RECEIVED, onReply);
    const settleHistory = () => settleRainHistory().catch(error => setDiagnostic(error.message));
    source.on(types.MESSAGE_SENT, settleHistory);
    source.on(types.MESSAGE_RECEIVED, settleHistory);
    source.on(types.GENERATION_ENDED, onGenerationEnded);
    source.on(types.GENERATION_STOPPED, onGenerationStopped);
    // ENDED 的 emit 不被主流程 await；优先同步读取证据，避免前面的异步
    // 扩展监听器等待期间，酒馆已经清空 streamingProcessor。
    if (typeof source.makeFirst === 'function') {
        source.makeFirst(types.GENERATION_ENDED, onGenerationEnded);
        source.makeFirst(types.GENERATION_STOPPED, onGenerationStopped);
        source.makeFirst(types.MESSAGE_RECEIVED, onReply);
    }
    source.on(types.MESSAGE_EDITED, onEdited);
    source.on(types.MESSAGE_UPDATED, onEdited);
    source.on(types.MESSAGE_DELETED, onDeleted);
    source.on(types.MESSAGE_SWIPE_DELETED, onDeleted);
    if (types.MESSAGE_SWIPED) source.on(types.MESSAGE_SWIPED, notify);
    if (types.GROUP_WRAPPER_STARTED) source.on(types.GROUP_WRAPPER_STARTED, () => { groupTurn = { seen: 0 }; });
    if (types.GROUP_WRAPPER_FINISHED) source.on(types.GROUP_WRAPPER_FINISHED, () => { groupTurn = null; });
    if (types.CHARACTER_RENAMED) source.on(types.CHARACTER_RENAMED, moveCardRecords);
    if (types.CHARACTER_DELETED) source.on(types.CHARACTER_DELETED, data => moveCardRecords(data?.character?.avatar));
    source.on(types.CHAT_CHANGED, () => {
        releaseReplayVariable();
        active = null; groupTurn = null; grounding.clear();
        if (H.chatKey()) { onChatChanged(); remember(true); } else onChatClosed();
    });
}

async function start() {
    if (!H.hasCtx()) { setTimeout(start, 400); return; }
    const generating = () => !!active && !active.ended;
    app.sendDingChat = (message, chatId) => sendDingChat(message, chatId, generating);
    app.suggestReplies = (request, owner) => suggestReplies(request, owner, generating);
    window.__baobaodaiApp = app;
    globalThis.baobaodaiGenerationInterceptor = generationInterceptor;
    try { register(); } catch (e) { H.toast('error', '咕叽扭蛋接入酒馆事件失败：' + (e.message || e)); return; }
    try { await mountPanel(); } catch (e) { H.toast('error', '咕叽扭蛋面板未能挂载：' + (e.message || e)); }
    remember(true);
    reboot();
}

jQuery(() => { start(); });

export { VERSION };
