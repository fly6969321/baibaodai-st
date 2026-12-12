import { hash, narrativeText } from './host.js';

// The receipt is scoped to one delivered batch. It is read from the raw reply,
// since the host intentionally removes HTML comments from narrative excerpts.
export function reportInstruction(id) {
    return '正文写完后另起一行，用隐藏注释回报本轮实际写进正文的纸条：<!--jiji-pick:' + id +
        ':N-->。把 N 换成选用的编号，多条用逗号分隔，全部暂缓填 0。';
}

function parseReport(message) {
    const raw = message?.mes;
    if (message?.is_user || message?.is_system || message?.extra?.type || Array.isArray(message?.extra?.tool_invocations) || typeof raw !== 'string' || !raw.includes('<!--jiji-pick:')) return null;
    const body = raw.replace(/^```[^\n]*[\s\S]*?(?:^```[^\n]*$|(?![\s\S]))/gm, '')
        .replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
    const matches = [...body.matchAll(/^[\t ]*<!--jiji-pick:([\w-]+):([^<>\r\n]*?)-->[\t ]*\r?$/gm)];
    if (matches.length !== 1) return null;
    const [, id, field] = matches[0], value = field.normalize('NFKC').trim();
    if (value === '0') return { id, numbers: [] };
    if (!/^[1-5](?:\s*[,、]\s*[1-5])*$/.test(value)) return null;
    const numbers = [...new Set(value.split(/[,、]/).map(Number))].sort((a, b) => a - b);
    return { id, numbers };
}

export function selectionFor(message, batch) {
    const report = parseReport(message);
    return report?.id === batch.id && report.numbers.every(n => n <= batch.cards.length) ? report.numbers : null;
}

// Prefer the batch-specific receipt. Some models omit it, so newly delivered
// versions also keep a fingerprint of their visible reply, never the RP text itself.
export function rainVersionAt(message, candidates) {
    if (!message || message.is_user || message.is_system || message.extra?.type || Array.isArray(message.extra?.tool_invocations) || !candidates.length) return null;
    const report = parseReport(message);
    if (report) return candidates.find(row => row.id === report.id) || null;
    const text = narrativeText(message);
    if (!text) return null;
    const fingerprint = hash(text);
    const matches = candidates.filter(row => row.replyHash === fingerprint &&
        (!row.date || !message.send_date || row.date === String(message.send_date)));
    return matches.length === 1 ? matches[0] : null;
}

// Only resolve an assistant floor that already has a later real story message.
// A bare floor number is insufficient evidence after a chat was edited or truncated.
export function discardedRainIds(chat, history) {
    const remove = new Set(), byFloor = new Map();
    if (!Array.isArray(history) || history.length < 2 || !Array.isArray(chat)) return remove;
    const last = chat.findLastIndex(m => m && !m.is_system && !m.extra?.type && !Array.isArray(m.extra?.tool_invocations)
        && typeof m.mes === 'string' && m.mes.trim() && m.mes.trim() !== '...');
    for (const row of history) {
        if (!Number.isInteger(row.floor) || row.floor < 0 || row.floor >= last) continue;
        if (!byFloor.has(row.floor)) byFloor.set(row.floor, []);
        byFloor.get(row.floor).push(row);
    }
    for (const [floor, versions] of byFloor) {
        if (versions.length < 2) continue;
        const message = chat[floor], kept = rainVersionAt(message, versions);
        if (!kept) continue;
        for (const row of versions) {
            if (row.id !== kept.id && (row.series || row.id) === (kept.series || kept.id)) remove.add(row.id);
        }
        // Old plugin versions had no series ID. Tavern's saved alternative replies
        // can still prove that two deliveries belonged to this very floor.
        if (!Array.isArray(message.swipes)) continue;
        for (const [i, mes] of message.swipes.entries()) {
            if (i === message.swipe_id || typeof mes !== 'string') continue;
            const other = rainVersionAt({ ...message.swipe_info?.[i], mes }, versions);
            if (other && other.id !== kept.id) remove.add(other.id);
        }
    }
    return remove;
}

// Deleting an earlier floor moves a reply. Continuing it changes its send date.
// Accept either anchor only with a matching batch receipt and selection.
// Only the selected swipe's raw text is scanned, never the discarded alternatives.
export function activeReports(messages, records) {
    const wanted = new Map(records.map(record => [record.id, record])), active = new Map();
    if (!wanted.size) return active;
    const dates = new Set(records.filter(r => r.date).map(r => r.date));
    const floors = new Set(records.map(r => r.floor));
    messages.forEach((message, floor) => {
        if (!dates.has(String(message?.send_date)) && !floors.has(floor)) return;
        const report = parseReport(message);
        if (!report) return;
        const record = wanted.get(report.id);
        if (!record || (floor !== record.floor && (!record.date || record.date !== String(message.send_date)))) return;
        if (record.selected?.length === report.numbers.length && record.selected.every((n, i) => n === report.numbers[i])) active.set(record.id, { floor, record });
    });
    return active;
}

export function adoptedGroups(messages, records) {
    const chosen = (records || []).filter(batch => batch.selected?.length);
    return [...activeReports(messages, chosen).values()].map(({ floor, record }) => ({
        floor, ideas: record.selected.map(n => record.cards[n - 1]),
    }));
}

export function ideaKey(text) {
    return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
}

// Near-verbatim edits of longer ideas should not bypass the used-idea list.
export function repeatsUsed(key, keys) {
    return keys.some(old => {
        if (key === old) return true;
        if (Math.min(key.length, old.length) < 12 || Math.min(key.length, old.length) < Math.max(key.length, old.length) * .85) return false;
        const trigrams = text => new Set(Array.from({ length: text.length - 2 }, (_, i) => text.slice(i, i + 3)));
        const a = trigrams(key), b = trigrams(old);
        let common = 0;
        for (const gram of a) if (b.has(gram)) common++;
        return 2 * common >= .85 * (a.size + b.size);
    });
}
