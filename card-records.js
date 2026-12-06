import * as H from './host.js';

// Stored beside the extension configuration, in the user's Tavern settings.
// No private conversation is written into an exportable character card.
const NS = 'baobaodaiCardRecords';
const requests = new Map();
const empty = { dingTurns: [], rainHistory: [] };

export function currentFile() {
    const c = H.ctx();
    return String(c.getCurrentChatId?.() ?? c.chatId ?? '');
}

export function cardRecords(state) {
    if (!H.chatKey()) return empty;
    const owner = H.cardKey();
    if (!owner) return { dingTurns: state.dingTurns || [], rainHistory: state.rainHistory || [] };
    const archive = H.ctx().extensionSettings[NS]?.[owner] || empty;
    const unique = new Map(), file = currentFile();
    for (const row of archive.rainHistory) {
        if (!unique.has(row.id) || row.file === file) unique.set(row.id, row);
    }
    return { dingTurns: archive.dingTurns, rainHistory: [...unique.values()] };
}

const rainRowKey = row => JSON.stringify([row.file, row.id]);

function mergeRows(previous, incoming, key = row => row.id) {
    const ids = new Set(previous.map(key));
    const next = [];
    for (const row of incoming) {
        const id = key(row);
        if (ids.has(id)) continue;
        ids.add(id); next.push(row);
    }
    if (!next.length) return previous;
    return previous.concat(next).sort((a, b) => a.at - b.at);
}

function importRecords(owner, sources, backfilled = false) {
    if (!owner) return;
    const c = H.ctx(), bucket = c.extensionSettings[NS] || {};
    const previous = bucket[owner] || empty;
    const turns = [], batches = [];
    const removed = new Set(previous.removedRain || []);
    for (const { file, parent, state } of sources) {
        if (!state || !file) continue;
        (Array.isArray(state.dingTurns) ? state.dingTurns : []).forEach((row, i) => {
            if (typeof row?.user !== 'string' || typeof row.assistant !== 'string') return;
            // Pre-0.8.10 turns have no ID or timestamp. Keep their order within the original chat.
            const id = row.id || 'legacy:' + (parent || file) + ':' + i + ':' + H.hash(JSON.stringify([row.user, row.assistant, row.receipt]));
            turns.push({ ...row, id, file, at: row.at || 0 });
        });
        for (const batch of Array.isArray(state.rainHistory) ? state.rainHistory : []) {
            if (!batch?.id || removed.has(rainRowKey({ file, id: batch.id }))) continue;
            const stamp = /^rain-([a-z0-9]+)-/i.exec(batch.id);
            batches.push({ ...batch, file, at: batch.at || (stamp && parseInt(stamp[1], 36)) || 0 });
        }
    }
    const dingTurns = mergeRows(previous.dingTurns, turns);
    const rainHistory = mergeRows(previous.rainHistory, batches, rainRowKey);
    if (dingTurns === previous.dingTurns && rainHistory === previous.rainHistory && (!backfilled || previous.sourcesIndexed)) return;
    bucket[owner] = { ...previous, dingTurns, rainHistory, sourcesIndexed: !!(backfilled || previous.sourcesIndexed) };
    c.extensionSettings[NS] = bucket;
    c.saveSettingsDebounced();
}

export function discardArchivedRain(ids, owner, file) {
    if (!owner || !ids.size) return;
    const c = H.ctx(), bucket = c.extensionSettings[NS] ||= {};
    const archive = bucket[owner] || empty;
    // An in-flight metadata import can still contain the pre-cleanup chat.
    const removedRain = new Set(archive.removedRain || []);
    for (const id of ids) removedRain.add(rainRowKey({ file, id }));
    bucket[owner] = { ...archive, removedRain: [...removedRain],
        rainHistory: archive.rainHistory.filter(row => !(row.file === file && ids.has(row.id))) };
    c.saveSettingsDebounced();
}

function metadataState(metadata) {
    const raw = metadata?.baobaodai;
    if (typeof raw !== 'string') return raw;
    try { return JSON.parse(raw); } catch { return null; }
}

export function archiveCurrent(state) {
    importRecords(H.cardKey(), [{ file: currentFile(), parent: H.ctx().chatMetadata?.main_chat, state }]);
}

// Import pre-upgrade chats from their metadata headers, without loading their RP transcripts.
export function loadCardRecords() {
    const owner = H.cardKey();
    if (!owner) return Promise.resolve();
    const c = H.ctx();
    if (c.extensionSettings[NS]?.[owner]?.sourcesIndexed) return Promise.resolve();
    if (requests.has(owner)) return requests.get(owner).promise;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const promise = (async () => {
        const response = await fetch('/api/characters/chats', {
            method: 'POST', headers: c.getRequestHeaders(), signal: controller.signal,
            body: JSON.stringify({ avatar_url: c.characters[c.characterId].avatar, metadata: true }),
        });
        if (!response.ok) throw Error('读取角色卡旧记录失败');
        const rows = await response.json();
        if (!Array.isArray(rows) || controller.signal.aborted || H.ctx().extensionSettings !== c.extensionSettings) return;
        const sources = rows.map(row => ({
            file: row.file_id || String(row.file_name || '').replace(/\.jsonl$/, ''),
            parent: row.chat_metadata?.main_chat, state: metadataState(row.chat_metadata),
        }));
        importRecords(owner, sources, true);
        window.dispatchEvent(new CustomEvent('baobaodai:updated'));
    })().catch(() => { /* Current chat remains available. Retry on the next open. */ }).finally(() => {
        clearTimeout(timer);
        if (requests.get(owner)?.controller === controller) requests.delete(owner);
    });
    requests.set(owner, { controller, promise });
    return promise;
}

export function moveCardRecords(oldAvatar, newAvatar) {
    if (!oldAvatar || oldAvatar === newAvatar) return;
    const from = 'card:' + oldAvatar, to = 'card:' + newAvatar;
    requests.get(from)?.controller.abort();
    const c = H.ctx(), bucket = c.extensionSettings[NS];
    if (!bucket?.[from]) return;
    if (newAvatar) {
        const source = bucket[from], target = bucket[to] || empty;
        const removed = new Set([...(target.removedRain || []), ...(source.removedRain || [])]);
        bucket[to] = { dingTurns: mergeRows(target.dingTurns, source.dingTurns),
            rainHistory: mergeRows(target.rainHistory, source.rainHistory, rainRowKey).filter(row => !removed.has(rainRowKey(row))),
            removedRain: [...removed], sourcesIndexed: false };
    }
    delete bucket[from];
    c.saveSettingsDebounced();
}
