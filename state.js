import * as H from './host.js';
import { reportInstruction } from './rain-selection.js';
import { config, isOn, apiConfig, savingCount } from './config.js';

export const CHIME_VAR = 'director_chime_context';
export const COORD_VAR = 'director_coord_context';

export let epoch = 0;
export const jobs = new Set();
let queue = Promise.resolve();
let diagnostic = '';
let replayBinding = null;
const repairedStates = new WeakSet();

export function bumpEpoch() { epoch++; }
export function setDiagnostic(text) { diagnostic = H.cut(text, 240); }
export function getDiagnostic() { return diagnostic; }

export function notify() {
    try { window.dispatchEvent(new CustomEvent('baobaodai:updated')); } catch (_) {}
}

export function serial(fn) { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; }

export function newPool() {
    return { schema: 1, owner: null, source: null, cards: [], targets: {}, nextId: 1, status: 'empty', error: '', pending: null, autoAttempted: false };
}

export function poolOf(s) {
    if (!s.pool || s.pool.schema !== 1) s.pool = newPool();
    if (!Array.isArray(s.pool.cards)) s.pool.cards = [];
    if (!s.pool.targets || typeof s.pool.targets !== 'object') s.pool.targets = {};
    return s.pool;
}

function cardIds(cards) {
    if (!Array.isArray(cards) || !cards.length) return null;
    const ids = cards.map(c => c && c.id);
    return ids.every(id => typeof id === 'string' && id) && new Set(ids).size === ids.length ? ids : null;
}

function sameIds(a, b) {
    return !!a && !!b && a.length === b.length && a.every(id => b.includes(id));
}

function poolHistory(s, ids) {
    return s.history.slice().reverse().find(h => h && h.mode === 'pool' && !h.previousPool
        && h.status === 'active' && sameIds(cardIds(h.cards), ids));
}

function reservation(s) {
    const p = poolOf(s), pending = p.pending;
    const ids = pending && Array.isArray(pending.ids) ? cardIds(pending.ids.map(id => ({ id }))) : null;
    if (!ids || s.floatStage === 'done' || !sameIds(ids, cardIds(s.activeCards))) return null;
    const cards = ids.map(id => p.cards.filter(c => c && c.id === id));
    if (cards.some(matches => matches.length !== 1 || matches[0].status !== 'reserved')) return null;
    return { ids, cards: cards.map(matches => matches[0]) };
}

// Recover reservations without inferring whether a suggestion reached the model.
// A complete pending/active/reserved group is retryable; detached reservations are released.
export function normalizePoolState(s) {
    const before = JSON.stringify([s.pool, s.activeCards, s.floatStage, s.history]);
    const p = poolOf(s), previousPending = p.pending, activeIds = cardIds(s.activeCards);
    const current = reservation(s);
    const activePool = !!activeIds && (s.history.some(h => h && h.mode === 'pool' && h.status === 'active'
        && sameIds(cardIds(h.cards), activeIds)) || activeIds.some(id => p.cards.some(c => c && c.id === id))
        || !!previousPending);
    let keepHistory;
    if (current) {
        if (typeof p.pending.key !== 'string') p.pending.key = '';
        // Old attempts have no reliable origin: a retry's empty key is not evidence of a manual draw.
        if (!['manual', 'automatic', 'legacy'].includes(p.pending.origin)) p.pending.origin = 'legacy';
        if (s.floatStage === 'faded') s.floatStage = 'active';
        keepHistory = poolHistory(s, current.ids);
        if (!keepHistory) {
            // The reservation itself proves only selection, so restore an active record, never a receipt.
            keepHistory = { cards: H.clone(s.activeCards), round: s.floatAt, status: 'active', mode: 'pool', recovered: true };
            s.history.push(keepHistory);
            s.history = s.history.slice(-20);
        }
        keepHistory.origin = p.pending.origin;
    } else {
        p.pending = null;
        if (activePool) { s.activeCards = []; s.floatStage = 'done'; s.floatCard = null; }
    }
    const keepIds = new Set(current ? current.ids : []);
    if (p.reroll) {
        const ids = p.reroll.ids;
        if (typeof p.reroll.key === 'string' && Array.isArray(ids) && ids.length && ids.every(id =>
            !keepIds.has(id) && p.cards.some(c => c.id === id && c.status === 'reserved'))) {
            ids.forEach(id => keepIds.add(id));
        } else delete p.reroll;
    }
    p.cards.forEach(c => { if (c && c.status === 'reserved' && !keepIds.has(c.id)) c.status = 'available'; });
    s.history.forEach(h => {
        if (h && h.mode === 'pool' && h.status === 'active' && h !== keepHistory) h.status = 'invalidated';
    });
    if (!s.activeCards.length) s.floatStage = 'done';
    return before !== JSON.stringify([s.pool, s.activeCards, s.floatStage, s.history]);
}

export function releasePool(s) {
    const p = poolOf(s); if (!p.pending) return;
    const ids = new Set(Array.isArray(p.pending.ids) ? p.pending.ids : []);
    p.cards.forEach(c => { if (c && ids.has(c.id) && c.status === 'reserved') c.status = 'available'; });
    p.pending = null;
}

export function consumePool(s, key, force, status = 'delivered') {
    const p = poolOf(s); if (!p.pending || (!force && p.pending.key !== key)) return false;
    const current = reservation(s), h = current && poolHistory(s, current.ids);
    if (!current || !h) return false;
    const at = Date.now();
    current.cards.forEach(c => { c.status = 'used'; c.usedAt = at; c.generationKey = key; });
    h.status = status; h.generationKey = key; h.deliveredAt = at;
    if (status === 'fulfilled') h.confirmedAt = at;
    p.pending = null; return true;
}

export function archiveActive(s, status) {
    const ids = cardIds(s.activeCards), p = poolOf(s);
    const isPool = !!p.pending || !!poolHistory(s, ids);
    if (status === 'fulfilled' && isPool) return consumePool(s, 'manual-confirmation', true, 'fulfilled');
    const signature = cards => JSON.stringify((cards || []).map(c => [c.title || '', c.hook || '', c.anchor || '', c.kind || '']));
    const h = ids ? poolHistory(s, ids) : s.history.slice().reverse().find(item => item && item.status === 'active'
        && item.mode !== 'pool' && signature(item.cards) === signature(s.activeCards));
    releasePool(s);
    if (h) h.status = status;
    return !!h;
}

export function readState() {
    let s = H.readRawState();
    s = Object.assign({
        schemaVersion: 3, revision: 0, lastDrawAt: -1, coordAt: -1, paused: false, tone: '', coordExtra: '', coordText: '',
        coordLog: [], history: [], candidates: [], activeCards: [], floatStage: 'done', floatAt: -1,
        lastDecision: '', lastPreparedAnchor: '', rerollAnchor: '', rerolls: 0, ngSuggested: false,
    }, s || {});
    ['history', 'coordLog', 'candidates', 'activeCards'].forEach(k => { if (!Array.isArray(s[k])) s[k] = []; });
    s.history = s.history.slice(-20); s.coordLog = s.coordLog.slice(-5);
    if (s.schemaVersion !== 3 || (!s.dynamicMigrated && s.floatCard && s.floatStage !== 'done')) {
        if (!s.activeCards.length && s.floatCard) s.activeCards = [{ title: '迁移的剧情条', hook: H.cut(s.floatCard.card, 600), anchor: '', kind: '迁移' }];
    }
    s.schemaVersion = 3; s.dynamicMigrated = true;
    if (normalizePoolState(s)) repairedStates.add(s);
    return s;
}

// A receipt belongs to the reply floor that actually received the group. A
// regenerate may already have removed that floor when the interceptor runs.
export function deliveryForReroll(s, event, ms) {
    if (!event.reroll || event.groupFollowup) return null;
    const last = ms.at(-1);
    const matches = d => d?.chatId === event.chatId && Number.isInteger(d.floor)
        && (event.targetFloor == null || event.targetFloor === d.floor)
        && (last?.role === 'assistant' && last.index === d.floor || ms.length === d.floor)
        && (d.anchor === H.anchorOf(ms, true) || d.anchor === H.anchorOf(ms));
    const d = s.turnDelivery;
    if (s.rainMode) {
        if (!isOn('rain')) return null;
        if (d?.mode === 'rain' && matches(d)) return d;
        return matches(s.rainTarget) ? s.rainTarget : null;
    }
    if (!matches(d) || d.mode !== 'pool' || !Array.isArray(d.ids) || !d.ids.length || !isOn('chime') || s.paused || s.pool.status === 'stale') return null;
    return d.ids.every(id => s.pool.cards.some(c => c.id === id && c.status === 'used')) ? d : null;
}

export function validRainReplay(s, cue) {
    return !!cue?.key && (s.turnDelivery?.key === cue.key || s.rainTarget?.key === cue.key);
}

export function bindReplayVariable(event, receipt) {
    replayBinding = { chatId: event.chatId, generationId: event.generationId, receipt };
    syncVars(readState());
}

export function releaseReplayVariable(event) {
    if (!replayBinding || (event && replayBinding.generationId !== event.generationId)) return;
    const owner = replayBinding.chatId;
    replayBinding = null;
    if (owner === H.chatKey()) syncVars(readState());
}

// v0.7.0 stored a single text in the pending slip and in delivery history.
export function rainTexts(batch) { return batch?.cards || (batch?.text ? [batch.text] : []); }

export function rainBatchCue(batch) {
    const choices = rainTexts(batch).map((text, i) => (i + 1) + '. ' + text);
    return { id: batch.id, prompt: '【本轮候选剧情纸条】\n' + choices.join('\n') + '\n\n' + reportInstruction(batch.id) };
}

export function rainCue(s) {
    return isOn('rain') && s.rainMode && s.rainPending ? rainBatchCue(s.rainPending) : null;
}

export function chimeText(s) {
    const bound = replayBinding && replayBinding.chatId === H.chatKey() ? replayBinding.receipt : null;
    if (s.rainMode) {
        if (!isOn('rain')) return '';
        if (bound) return bound.mode === 'rain' && validRainReplay(s, bound) ? bound.prompt : '';
        return rainCue(s)?.prompt || '';
    }
    if (!isOn('chime') || s.paused) return '';
    if (bound) {
        const valid = bound.mode === 'pool' && s.turnDelivery?.key === bound.key &&
            s.pool.reroll?.key === replayBinding.chatId + ':' + replayBinding.generationId;
        return valid ? bound.prompt : '';
    }
    if (s.floatStage === 'done' || !s.activeCards.length) return '';
    return poolPrompt(s.activeCards, s.floatStage === 'faded');
}

export function poolPrompt(cards, faded = false) {
    let header = '【幕后空投叽｜候选事件，尚未发生】\n以下是可选叙事建议，不是既定事实。不要展示幕后调度；不得替用户决定行动、发言或心理。尊重角色设定、已有事实及用户当轮选择。每轮至多择一自然承接，允许全部暂缓；不得强行把多个事件同时落实。';
    if (faded) header += '\n这组建议已降为低优先级；是否发生只以聊天正文为准，未发生的不得当作回忆。';
    return header + '\n' + cards.map((c, i) => (i + 1) + '. ' + (c.title && c.title !== c.hook ? H.safeText(c.title, 50) + '：' : '') + H.safeText(c.hook, 600)).join('\n');
}

export function coordText(s) {
    if (!isOn('coord') || s.chatCue || !s.coordText) return '';
    return '【幕后弹幕叽｜执行建议而非已发生事实】\n不展示此调度，不替用户做决定；不得覆盖既有设定与用户选择。\n' + H.safeText(s.coordText, 1200);
}

// 值没变不写，免得每次刷新都触发一次聊天存盘
export function syncVars(s) {
    [[CHIME_VAR, chimeText(s)], [COORD_VAR, coordText(s)]].forEach(([name, text]) => {
        if (H.getChatVar(name) !== text) H.setChatVar(name, text);
    });
}

// revision 兼作抽卡的乐观锁；没有真实变化时不能 bump，否则会把正在跑的抽卡判成「状态已变化」白跳一轮
function sameState(a, b) {
    try {
        const ra = a.revision, rb = b.revision;
        a.revision = b.revision = 0;
        const equal = JSON.stringify(a) === JSON.stringify(b);
        a.revision = ra; b.revision = rb;
        return equal;
    } catch (_) { return false; }
}

export async function scope(job) {
    const key = H.chatKey();
    if (!key || (job && (job.epoch !== epoch || String(key) !== String(job.chatId) || (job.cardKey && job.cardKey !== H.cardKey())))) throw Error('聊天已切换，已丢弃旧任务');
    return key;
}

export async function guard(job) {
    if (job && (job.cancelled || Date.now() >= job.deadline)) throw Error('任务已取消或超时');
    return scope(job);
}

export async function writeState(next, old, job) {
    await guard(job);
    if (!repairedStates.has(old) && sameState(next, old)) {
        next.revision = old.revision || 0; syncVars(next); notify(); return next;
    }
    next.revision = (old.revision || 0) + 1;
    H.writeRawState(next);
    syncVars(next);
    notify();
    return next;
}

export function change(fn, job) {
    return serial(async () => {
        await guard(job);
        const old = readState();
        const next = H.clone(old);
        await fn(next);
        return writeState(next, old, job);
    });
}

// 场外私聊和帮答共用一个请求位，均不占用剧情投放的请求位。
function isChatJob(kind) { return kind === 'chat' || kind === 'reply'; }

export async function startJob(kind, generationId) {
    const key = H.chatKey(); if (!key) throw Error('当前没有可用聊天');
    if (savingCount()) throw Error('接口设置正在保存，请稍后再试');
    if (Array.from(jobs).some(j => !j.cancelled && String(j.chatId) === String(key)
        && isChatJob(j.kind) === isChatJob(kind))) throw Error('咕叽扭蛋正在处理，请稍后再试');
    const module = { draw: 'chime', preview: 'chime', 'pool-build': 'chime', rain: 'rain', 'rain-preview': 'rain', coord: 'coord', chat: 'coord', reply: 'coord' }[kind];
    checkPower(module);
    const routes = isChatJob(kind) ? [kind] : ['rain', 'chime', 'coord'];
    const j = createJob({
        module, connections: Object.fromEntries(routes.map(route => [route, H.clone(apiConfig(route))])),
        kind, chatId: key, cardKey: H.cardKey(), epoch, generationId: generationId || '', cancelled: false,
        deadline: Date.now() + config.prepareTimeout * 1000,
    });
    jobs.add(j); notify(); return j;
}

function checkPower(module) {
    if (!isOn()) throw Error('咕叽扭蛋总开关已关闭');
    if (!isOn(module)) throw Error(({ chime: '空投叽', rain: '捣蛋叽', coord: '弹幕叽' })[module] + '已关闭');
}

function createJob(fields) {
    const controller = new AbortController();
    const j = { ...fields, controller, signal: controller.signal, cancelled: false };
    j.cancelPromise = new Promise((_, reject) => { j.rejectCancel = reject; });
    j.cancelPromise.catch(() => {});
    return j;
}

// A main reply can prepare a slip and run a patrol. Give each operation its own cancellation scope.
export async function moduleStep(parent, module, run) {
    checkPower(module);
    await guard(parent);
    const step = createJob({ kind: parent.kind, module, chatId: parent.chatId, cardKey: parent.cardKey, epoch: parent.epoch,
        generationId: parent.generationId, connections: parent.connections, deadline: parent.deadline });
    const abort = () => stop(step);
    if (parent.signal.aborted || !isOn(module)) throw Error('任务已取消');
    parent.signal.addEventListener('abort', abort, { once: true });
    jobs.add(step);
    try { return await Promise.race([run(step), step.cancelPromise]); }
    finally { parent.signal.removeEventListener('abort', abort); jobs.delete(step); }
}

export function powerChanged() {
    for (const job of jobs) if (!isOn(job.module)) stop(job);
    if (H.chatKey()) syncVars(readState());
}

export function stop(job) {
    job.cancelled = true;
    try { job.controller.abort(); } catch (_) {}
    if (job.rejectCancel) job.rejectCancel(Error('咕叽扭蛋任务已取消，旧结果不会投放'));
}

export function cancelAll() { jobs.forEach(stop); }
export function cancelModule(module) { for (const job of jobs) if (job.module === module) stop(job); }

export function busy() { return Array.from(jobs).some(j => !j.cancelled); }

export function localEdit(fn, expectedChatId, { keepChat = false } = {}) {
    const key = H.chatKey();
    if (!key) throw Error('当前没有可用聊天');
    if (expectedChatId != null && String(key) !== String(expectedChatId)) throw Error('聊天已切换，未执行操作');
    for (const job of jobs) if (!keepChat || !isChatJob(job.kind)) stop(job);
    const j = { chatId: key, epoch, deadline: Date.now() + 10000 };
    return change(fn, j);
}

// Old saves stored a player-turn checkpoint. Recover its position in this
// chat, then count assistant replies before it exactly as the blind pool does.
export function alignRainClock(s, ms, round = H.assistantRound(ms)) {
    if (!s.rainMode) return;
    if (Number.isInteger(s.rainLastDrawAt) && s.rainLastDrawAt >= -1) {
        s.rainLastDrawAt = Math.min(s.rainLastDrawAt, round);
        return;
    }
    const oldFloor = Number.parseInt(s.rainAnchor, 10);
    const player = ms[oldFloor];
    let checkpoint = player && H.anchorOf([player], true) === s.rainAnchor ? oldFloor : -1;
    if (checkpoint < 0 && s.rainTurnDate) {
        checkpoint = ms.findIndex(m => H.isPlayerSpeech(m) && String(m.raw?.send_date) === s.rainTurnDate);
    }
    const delivery = s.rainHistory?.findLast(row => Number.isInteger(row.floor) && ms[row.floor]?.role === 'assistant'
        && (!row.date || String(ms[row.floor].raw?.send_date) === row.date));
    if (delivery) checkpoint = Math.max(checkpoint, delivery.floor);
    if (checkpoint < 0 && Number.isInteger(s.rainAt)) {
        const players = ms.filter(H.isPlayerSpeech);
        checkpoint = s.rainAt === 0 ? (players[0]?.index ?? -1) : (players[s.rainAt - 1]?.index ?? -1);
    }
    s.rainLastDrawAt = checkpoint < 0 ? round : H.assistantRound(ms.slice(0, checkpoint));
}

export async function lifecycle(ms, job) {
    const round = H.assistantRound(ms);
    await change(s => {
        alignRainClock(s, ms, round);
        if (s.lastDrawAt < 0 || s.lastDrawAt > round) s.lastDrawAt = round;
        if (s.coordAt < 0 || s.coordAt > round) s.coordAt = round;
        // A failed or interrupted main reply may have advanced the assistant round.
        // Keep its pending cards until a receipt or an explicit withdrawal resolves them.
        if (poolOf(s).pending) return;
        const age = round - s.floatAt;
        if (s.floatAt > round) { archiveActive(s, 'invalidated'); s.activeCards = []; s.floatStage = 'done'; }
        if (s.activeCards.length && s.floatStage !== 'done') {
            if (config.chimeLifeMode === 'once' && age >= 1) { archiveActive(s, 'retired'); s.floatStage = 'done'; }
            else if (config.chimeLifeMode === 'half' && age >= Math.max(1, Math.ceil(config.chimeN / 2))) s.floatStage = 'faded';
        }
    }, job);
    return round;
}
