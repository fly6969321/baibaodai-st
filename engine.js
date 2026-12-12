import * as H from './host.js';
import { config, isOn, usesPool, loadCfg, apiConfig, configured, bindTavern, saveCfg, saveRelay, selectRelay, removeRelay, repairRelays, setConfigHooks, getDefaultPrompts, faultText } from './config.js';
import {
    jobs, epoch, bumpEpoch, readState, change, guard, startJob, stop, cancelAll, cancelModule, notify, busy,
    archiveActive, localEdit, lifecycle, setDiagnostic, getDiagnostic, syncVars, CHIME_VAR, COORD_VAR,
    poolOf, deliveryForReroll, moduleStep, powerChanged, alignRainClock,
} from './state.js';
import { buildContext } from './context.js';
import { ask } from './ask.js';
import {
    buildPool, resetPool, discardPoolCard, drawPool, validatePoolSource, bindPool, settlePool, rerollPool, releasePoolReroll,
    maybeAutoPool, retireOutOfScopeCards, realignPoolSource,
} from './pool.js';
import { listModels as relayListModels, directAvailable } from './relay.js';
import { setRainMode, saveRainOptions, rainOptions, writeRain, rerollRain, settleRainHistory } from './rain.js';

import { cardRecords, archiveCurrent, loadCardRecords } from './card-records.js';

export const VERSION = '0.8.20';

const prepared = new Map(), terminal = new Set();
let bootPromise = null;

function parseCards(raw, s, fromReasoning) {
    const text = raw.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, '').replace(/\s*\x60\x60\x60$/, '');
    let data;
    try { data = JSON.parse(text); } catch (_) {
        // 推理字段里常混着思考过程，把 JSON 块剥出来再试一次
        const start = fromReasoning ? text.indexOf('{') : -1, end = fromReasoning ? text.lastIndexOf('}') : -1;
        if (start >= 0 && end > start) { try { data = JSON.parse(text.slice(start, end + 1)); } catch (_) {} }
        if (!data) throw Error('空投叽响应不是有效剧情 JSON，未投放');
    }
    if (!data || typeof data.intervene !== 'boolean' || !Array.isArray(data.cards)) throw Error('剧情 JSON 结构不完整，未投放');
    if (!data.intervene) return { cards: [], reason: H.safeText(data.reason || '当前场景无需介入', 240) };
    const seen = new Set();
    s.history.slice(-8).forEach(h => (h.cards || [{ hook: h.card }]).forEach(c => seen.add(H.safeText(c.hook, 600).replace(/\s/g, ''))));
    const cards = [];
    data.cards.slice(0, 10).forEach(c => {
        if (!c || typeof c.hook !== 'string' || typeof c.title !== 'string' || typeof c.anchor !== 'string') return;
        const hook = H.safeText(c.hook, 600), anchor = H.safeText(c.anchor, 200), key = hook.replace(/\s/g, '');
        if (hook.length < 12 || !anchor || seen.has(key)) return;
        seen.add(key); cards.push({ title: H.safeText(c.title, 50), hook, anchor, kind: H.safeText(c.kind || '事件', 30) });
    });
    if (!cards.length) throw Error('没有有效的新剧情条（空白、重复或缺少依据），未投放');
    return { cards: cards.slice(0, config.chimeCandidates), reason: H.safeText(data.reason, 240) };
}

async function draw(s, round, ms, job, preview) {
    if (s.rainMode && !preview) throw Error('请切回空投叽再盲投');
    if (!preview && s.paused) throw Error('本局空投已暂停');
    if (usesPool(s)) return drawPool(s, round, ms, job, preview);
    let body = await buildContext(job, ms, s);
    body += '\n\n请生成 ' + config.chimeCandidates + ' 条不同方向的候选；无法贴合时返回不介入。';
    const reply = await ask(job, 'chime', config.chimePrompt, body, {});
    const result = parseCards(reply.content, s, reply.fromReasoning);
    if (preview) return { ok: true, preview: true, cards: result.cards, reason: result.reason };
    await change(next => {
        if (next.revision !== s.revision) throw Error('剧情生成期间状态已变化，未覆盖新状态');
        next.candidates = result.cards; next.lastDecision = result.reason; next.lastDrawAt = round;
        if (!result.cards.length) return;
        archiveActive(next, 'retired'); next.activeCards = result.cards.slice(0, config.chimeInjectCount);
        next.floatStage = 'active'; next.floatAt = round; next.floatCard = null;
        next.activeOrigin = job.generationId ? 'automatic' : 'manual';
        next.history.push({ cards: next.activeCards, round, status: 'active', mode: 'dynamic', origin: next.activeOrigin, t: Date.now() });
        next.history = next.history.slice(-20);
    }, job);
    return { ok: true, cards: result.cards, skipped: !result.cards.length, reason: result.reason };
}

async function coordinator(s, round, ms, job, extra) {
    if (!isOn('coord')) throw Error('弹幕叽已关闭');
    let body = await buildContext(job, ms, s);
    const usedExtra = extra === undefined ? s.coordExtra : extra;
    if (usedExtra) body = '【用户一次性补充｜优先处理，不覆盖角色事实】\n' + H.cut(usedExtra, 2000) + '\n\n' + body;
    const reply = await ask(job, 'coord', config.coordPreset, body, {});
    if (reply.fromReasoning) throw Error('弹幕叽只返回了推理内容，已保留原有安排');
    let text = H.safeText(reply.content, 1200);
    if (!text) throw Error('弹幕叽返回空内容');
    if (Array.from(text).length > 350) text = Array.from(text).slice(0, 349).join('') + '…';
    await change(next => {
        if (next.revision !== s.revision || next.chatCue?.id !== s.chatCue?.id) throw Error('弹幕叽期间状态已变化，未覆盖新状态');
        next.coordText = text; next.coordAt = round;
        next.chatCue = null;
        if (next.coordExtra === usedExtra) next.coordExtra = '';
        next.coordLog.push({ t: Date.now(), text }); next.coordLog = next.coordLog.slice(-5); next.ngSuggested = false;
    }, job);
    return { ok: true, text };
}

async function pipeline(event, job) {
    loadCfg(); await guard(job);
    const ms = H.messages();
    let s = readState();
    const anchor = H.anchorOf(ms);
    if (s.pool.reroll) s = await change(releasePoolReroll, job);
    if (!isOn(s.rainMode ? 'rain' : 'chime') && !isOn('coord')) return;
    const checked = checkChannels(event.type);
    const rain = s.rainMode && checked.chime;
    if (!checked.chime && !checked.coord) {
        // Private chat directions are sent directly with the main completion.
        if (!config.chimeEnabled && readState().chatCue && !config.coordPatrol) { setDiagnostic(''); return; }
        throw Error(checked.reason);
    }
    const chime = !rain && checked.chime, coord = checked.coord;
    if (chime) await validatePoolSource(job, ms);
    s = readState();
    if (!event.reroll && s.turnDelivery && s.turnDelivery.anchor !== anchor && s.turnDelivery.anchor !== H.anchorOf(ms, true)) {
        s = await change(next => { next.turnDelivery = null; }, job);
    }
    let replay = (chime || rain) && deliveryForReroll(s, event, ms);
    if (!rain && !replay) await bindPool(job, chime);
    if (event.reroll) {
        const o = rain && rainOptions(s);
        const extra = !replay && o?.auto && o.rerollEveryFloor && o.tagPool.length && !event.groupFollowup
            && event.targetFloor > 0 && (ms.length === event.targetFloor || ms.at(-1)?.index === event.targetFloor);
        s = await change(next => {
            next.rerolls = next.rerollAnchor === anchor ? next.rerolls + 1 : 1;
            next.rerollAnchor = anchor;
            next.ngSuggested = next.rerolls >= 3;
            if (extra) next.rainTarget = { mode: 'rain', chatId: event.chatId, key: event.generationId,
                floor: event.targetFloor, anchor: H.anchorOf(ms, true), extra: true };
        }, job);
        if (extra) replay = s.rainTarget;
        if (!replay) return;
        try {
            const replacement = rain
                ? await moduleStep(job, 'rain', j => rerollRain(s, ms, j, replay))
                : await moduleStep(job, 'chime', j => rerollPool(replay, ms, j));
            setDiagnostic('');
            return replacement;
        } catch (e) {
            setDiagnostic(e.message || e);
            if (rain && isOn('rain')) await change(next => { next.rainError = H.cut(e.message, 240); }, job);
            return { mode: replay.mode, key: replay.key, prompt: '' };
        }
    }
    if (event.continuation || (event.groupFollowup && !rain) || !ms.length) return;
    const round = H.assistantRound(ms);
    if (s.lastPreparedAnchor === anchor && s.lastPreparedRound === round) return;
    await lifecycle(ms, job);
    s = readState();
    const errors = checked.ok ? [] : [checked.reason];
    let failed = false;
    const options = rain ? rainOptions(s) : null;
    const canDraw = rain ? options.auto && options.tagPool.length && !s.rainPending
        : chime && !s.paused && !(usesPool(s) && poolOf(s).pending);
    const lastDraw = rain ? s.rainLastDrawAt : s.lastDrawAt;
    const interval = rain ? options.every : config.chimeN;
    const due = canDraw && round - lastDraw >= interval;
    if (rain && (due || s.rainPending)) {
        s = await change(next => {
            next.rainTarget = { mode: 'rain', chatId: event.chatId, key: event.generationId, floor: ms.length,
                anchor: H.anchorOf(ms, true), round, clock: due ? lastDraw : null, pendingId: next.rainPending?.id || null };
        }, job);
    }
    if (due) {
        try {
            if (rain) await moduleStep(job, 'rain', j => writeRain(s, ms, j));
            else await moduleStep(job, 'chime', j => draw(s, round, ms, j, false));
        } catch (e) {
            failed = true; errors.push(e.message);
            if (rain && isOn('rain')) await change(next => { next.rainError = H.cut(e.message, 240); }, job);
        }
    }
    await guard(job); s = readState();
    if (coord && !event.groupFollowup
        && !s.chatCue && config.coordPatrol && round - s.coordAt >= config.coordPatrolN) {
        try { await moduleStep(job, 'coord', j => coordinator(s, round, ms, j)); } catch (e) { failed = true; errors.push(e.message); }
    }
    await guard(job);
    await change(next => {
        // A failed selection must remain retryable for the same user message.
        if (!failed) {
            next.lastPreparedAnchor = anchor;
            next.lastPreparedRound = round;
        }
        next.rerolls = 0; next.ngSuggested = false;
    }, job);
    setDiagnostic(errors.length ? errors.join('；') : '');
}

export function prepare(event) {
    const key = String(event.chatId) + ':' + event.generationId;
    if (prepared.has(key)) return prepared.get(key);
    const p = (async () => {
        let j, timer;
        try {
            if (terminal.has(key)) return;
            if (bootPromise) await bootPromise;
            if (terminal.has(key)) return;
            j = await startJob('prepare', event.generationId);
            if (String(j.chatId) !== String(event.chatId)) { stop(j); return; }
            const timeout = new Promise((_, reject) => {
                timer = setTimeout(() => { stop(j); reject(Error('叽叽家族准备超时，主回复正常继续')); }, config.prepareTimeout * 1000);
            });
            return await Promise.race([pipeline(event, j), timeout, j.cancelPromise]);
        } catch (e) { setDiagnostic(e.message || e); }
        finally { clearTimeout(timer); if (j) { stop(j); jobs.delete(j); } notify(); }
    })();
    prepared.set(key, p);
    if (prepared.size > 50) prepared.delete(prepared.keys().next().value);
    return p;
}

export async function finish(event) {
    const key = String(event.chatId) + ':' + event.generationId;
    if (terminal.has(key)) return;
    terminal.add(key);
    if (terminal.size > 80) terminal.delete(terminal.values().next().value);
    jobs.forEach(j => {
        if (j.generationId === event.generationId && String(j.chatId) === String(event.chatId)) stop(j);
    });
    try { await settlePool(event); } catch (e) { setDiagnostic(e.message || e); }
    notify();
}

async function manual(kind, fn) {
    let j, timer;
    try {
        if (bootPromise) await bootPromise;
        loadCfg(); j = await startJob(kind);
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => { stop(j); reject(Error('叽叽家族任务超时')); }, config.prepareTimeout * 1000);
        });
        return await Promise.race([(async () => {
            const check = checkChannels();
            const needs = kind === 'coord' ? 'coord' : (kind === 'draw' || kind === 'preview') ? 'chime' : null;
            if (needs && !check[needs]) throw Error(check.reason);
            const ms = H.messages();
            let round = H.assistantRound(ms);
            if (kind !== 'preview' && kind !== 'rain-preview') round = await lifecycle(ms, j);
            return fn(readState(), round, ms, j);
        })(), timeout, j.cancelPromise]);
    } catch (e) {
        setDiagnostic(e.message || e);
        return { ok: false, reason: getDiagnostic() };
    } finally { clearTimeout(timer); if (j) { stop(j); jobs.delete(j); } notify(); }
}

// 两个模块各判各的：缺调度条目不能拖垮接好的空投
export function checkChannels(generationType) {
    const entries = H.presetEntries();
    if (!entries) return { ok: false, chime: false, coord: false, reason: '需要对话补全（Chat Completion）预设；当前接口模式读不到预设条目' };
    const judge = (variable, enabled) => {
        if (!enabled) return { ok: true, live: false, note: '' };
        const matching = entries.filter(e => e.enabled && e.role === 'system' && e.content.indexOf('{{getvar::' + variable + '}}') >= 0);
        if (!matching.length) return { ok: false, live: false, note: variable + '：预设缺少已启用的 system 条目' };
        const type = String(generationType || '').trim().toLowerCase();
        const live = !type || matching.some(e => !e.triggers.length || e.triggers.includes(type));
        return live ? { ok: true, live: true, note: '' }
            : { ok: false, live: false, note: variable + '：预设条目未允许本次生成类型 ' + type };
    };
    const chime = judge(CHIME_VAR, isOn(readState().rainMode ? 'rain' : 'chime')), coord = judge(COORD_VAR, isOn('coord'));
    const notes = [chime.note, coord.note].filter(Boolean);
    const conn = apiConfig('chime');
    const route = conn.tavern ? '使用酒馆连接' : conn.url && !directAvailable(conn.url) ? '请求经酒馆后端转发' : '请求优先直连，被拦则自动转发';
    const name = H.presetName();
    return {
        ok: chime.ok && coord.ok, chime: chime.live, coord: coord.live,
        reason: notes.length ? notes.join('；') : '预设' + (name ? '「' + name + '」' : '') + '条目检查通过 · ' + route,
    };
}

function manualRainJob(chatId) {
    return Array.from(jobs).find(job => !job.cancelled && job.chatId === chatId && ['rain', 'rain-preview'].includes(job.kind));
}

export function snapshot() {
    const chatId = H.chatKey();
    const writing = Array.from(jobs).find(job => !job.cancelled && job.chatId === chatId && job.rainRoll);
    const state = readState();
    return {
        version: VERSION, cfg: H.clone(config), state, chatId, cardKey: H.cardKey(), records: H.clone(cardRecords(state)), rainRoll: writing?.rainRoll,
        rainManualBusy: !!manualRainJob(chatId),
        channels: checkChannels(), diagnostic: getDiagnostic(), configFault: faultText(), busy: busy(),
    };
}

export async function boot() {
    try {
        loadCfg();
        const key = H.chatKey();
        if (!key) { notify(); return; }
        archiveCurrent(H.readRawState());
        void loadCardRecords();
        await settleRainHistory();
        if (H.chatKey() !== key) return;
        const j = { chatId: key, epoch, deadline: Date.now() + 15000 };
        if (!isOn()) {
            if (readState().rainMode) await change(s => alignRainClock(s, H.messages()), j);
            syncVars(readState()); notify(); return;
        }
        const ms = H.messages();
        await validatePoolSource(j, ms);
        const round = H.assistantRound(ms);
        await change(s => {
            releasePoolReroll(s);
            alignRainClock(s, ms, round);
            if (s.lastDrawAt < 0) s.lastDrawAt = round;
            if (s.coordAt < 0) s.coordAt = round;
        }, j);
    } catch (e) { setDiagnostic(e.message || e); }
    notify();
    setTimeout(maybeAutoPool, 0);
}

export function reboot() { bootPromise = boot(); return bootPromise; }
export function ready() { return bootPromise; }

export function onChatClosed() {
    bumpEpoch(); cancelAll(); notify();
}

export function onChatChanged() {
    bumpEpoch(); cancelAll(); prepared.clear(); terminal.clear(); reboot();
}

// 编辑/删除正文让旧调度失效；回合计数不动（重生成就是先删一楼，清零会让自动空投永远不投）
export function invalidateGrounding(index) {
    return localEdit(s => {
        if (s.turnDelivery && (index == null || index < s.turnDelivery.floor)) s.turnDelivery = null;
        if (s.rainTarget && (index == null || index < s.rainTarget.floor)) s.rainTarget = null;
        archiveActive(s, 'invalidated');
        s.activeCards = []; s.floatStage = 'done'; s.floatCard = null;
        s.coordText = ''; s.lastPreparedAnchor = '';
        if (s.rainMode) {
            s.rainPending = null; s.rainError = '';
            alignRainClock(s, H.messages());
        }
    });
}

setConfigHooks({
    powerChanged, cancelAll,
    notify,
    afterCommit: async () => {
        try { await localEdit(s => { retireOutOfScopeCards(s); }); }
        catch (_) { try { syncVars(readState()); } catch (__) {} }
    },
});

export const app = {
    version: VERSION,
    snapshot,
    listModels: async (kind, draft) => {
        const conn = draft && draft.relayDraft
            ? { url: String(draft.relayDraft.url || '').trim(), key: String(draft.relayDraft.key || '').trim() }
            : apiConfig(kind);
        const result = await relayListModels(conn);
        return { ok: true, models: result.models, via: result.via };
    },
    cancelModelList: () => {},
    buildPool, resetPool, discardPoolCard, realignPoolSource,
    setRainMode, saveRainOptions,
    writeRainNow: (expected, preview = false) => manual(preview ? 'rain-preview' : 'rain', (s, n, ms, j) => {
        if (j.chatId !== expected) throw Error('聊天已切换');
        return writeRain(s, ms, j);
    }),
    stopRainManual: expected => {
        if (H.chatKey() !== expected) return;
        const job = manualRainJob(expected);
        if (job) { stop(job); notify(); }
    },
    withdrawRain: expected => localEdit(s => {
        if (s.rainPending && s.rainTarget?.pendingId === s.rainPending.id) s.rainTarget = null;
        s.rainPending = null; s.rainError = '';
    }, expected, { keepChat: true }),
    bindTavern, saveCfg, saveRelay, selectRelay, removeRelay, repairRelays,
    getDefaultPrompts,
    setTone: text => localEdit(s => { s.tone = H.cut(text, 4000); }),
    setCoordExtra: text => localEdit(s => { s.coordExtra = H.cut(text, 4000); }),
    setPaused: on => localEdit(s => { s.paused = !!on; }),
    previewDraw: () => manual('preview', (s, n, ms, j) => draw(s, n, ms, j, true)),
    drawNow: () => manual('draw', (s, n, ms, j) => draw(s, n, ms, j, false)),
    runCoordinator: extra => manual('coord', (s, n, ms, j) => coordinator(s, n, ms, j, extra)),
    closeCard: fulfilled => localEdit(s => {
        archiveActive(s, fulfilled ? 'fulfilled' : 'retired');
        s.floatStage = 'done'; s.activeCards = []; s.floatCard = null;
    }),
    clearCoord: () => localEdit(s => { s.coordText = ''; s.chatCue = null; }),
    resync: () => manual('resync', async (s, n, ms, j) => {
        await change(next => { next.lastDrawAt = n; next.coordAt = n; }, j);
        return { ok: true, round: n };
    }),
    selfCheck: async () => {
        if (bootPromise) await bootPromise;
        try { await localEdit(() => {}); } catch (_) {}
        const r = checkChannels();
        return Object.assign({}, r, {
            chimeConfigured: configured(apiConfig('chime')),
            coordConfigured: configured(apiConfig('coord')),
        });
    },
    cancel: module => { if (module) cancelModule(module); else cancelAll(); notify(); },
    refresh: () => { notify(); },
};
