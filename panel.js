import { apiConfig, configured, isOn, usesPool } from './config.js';
import { STYLE_GROUPS, rainOptions, rainTags, rainTexts } from './rain.js';
import { t } from './text.js';
import { activeReports, rainVersionAt } from './rain-selection.js';
import { currentFile } from './card-records.js';
import { ctx } from './host.js';
import { createTavernUI } from './panel-tavern.js';
import { createReplyUI } from './panel-reply.js';
import { createChatUI } from './panel-chat.js';
import { createRelayUI } from './panel-api.js';

const PREFS_KEY = 'com.fly6969321.director.panel.v1';

let panel = null, ball = null, relayUI = null, chatUI = null, replyUI = null, tavernUI = null;
let cleanups = [], disposed = false, refreshId = 0, currentChat = null, snap = null;
const dirty = new Set(), inputRevision = new Map();
let pending = 0, poll = null, pollCount = 0;
const powerIntents = new Map();
let currentCard = null;
let previousMode = null;
let resetConfirmationChat = null, repairArmed = false;
let realignConfirmation = null, realignRequestId = 0;
let poolPage = 0, poolCategory = 'plot';
let prefs = {}, theme = 'day', themeMode = 'auto', colorScheme, switchingMode = false, managingTags = false;

function $(id) { return document.getElementById(id); }
function app() { return window.__baobaodaiApp; }

function on(target, name, fn, options) {
    target.addEventListener(name, fn, options);
    cleanups.push(() => target.removeEventListener(name, fn, options));
}

function msg(id, text, kind) {
    const e = $(id); if (!e) return;
    e.textContent = text || '';
    e.className = 'dr-msg' + (kind ? ' ' + kind : '');
}

function keyOf(e) { return e.dataset.config || e.id; }
function value(e) { return e.type === 'checkbox' ? e.checked : e.type === 'number' ? Number(e.value) : e.value; }
function recordEdit(e) { const key = keyOf(e); dirty.add(key); inputRevision.set(key, (inputRevision.get(key) || 0) + 1); }
function remember() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (_) {} }

function localize() {
    panel.querySelectorAll('[data-dr-i18n]').forEach(e => { e.textContent = t(e.dataset.drI18n); });
    [ball, panel].forEach(root => {
        [root].concat(Array.from(root.querySelectorAll('*'))).forEach(e => {
            ['title', 'placeholder', 'aria-label'].forEach(a => {
                const key = e.getAttribute('data-dr-i18n-' + a);
                if (key) e.setAttribute(a, t(key));
            });
        });
    });
    applyTheme();
    if (snap) render(snap);
}

function applyTheme() {
    const system = colorScheme?.matches ? 'night' : 'day';
    theme = themeMode === 'auto' ? system : themeMode;
    ball.dataset.theme = panel.dataset.theme = theme;
    const entry = $('dr-entry');
    if (entry) entry.dataset.theme = theme;
    const button = $('dr-theme');
    button.dataset.mode = themeMode;
    const labels = { auto: '跟随系统', day: '浅色', night: '深色' };
    const next = themeMode === 'auto' ? (system === 'day' ? 'night' : 'day') : themeMode === system ? 'auto' : system;
    button.dataset.next = next;
    button.querySelector('use').setAttribute('href', '#dr-glyph-' + ({ day: 'sun', night: 'moon', auto: 'auto' })[next]);
    button.title = '当前' + labels[themeMode] + '，切换为' + labels[next];
    button.setAttribute('aria-label', button.title);
}

function applyBallHidden(hidden) {
    ball.classList.toggle('hide', !!hidden);
    if (!hidden) placeBall();
    const btn = $('dr-ball-toggle');
    if (btn) {
        btn.setAttribute('aria-pressed', String(!hidden));
        btn.title = hidden ? '显示小叽浮窗入口' : '隐藏小叽浮窗入口';
        btn.setAttribute('aria-label', btn.title);
    }
}

function insets() {
    const form = document.getElementById('send_form');
    const bottom = form && form.offsetHeight ? form.offsetHeight : 0;
    return { topBar: 0, bottomInput: bottom };
}

function clampPosition(e, x, y) {
    const i = insets(), r = e.getBoundingClientRect();
    const top = Math.max(0, Number(i.topBar) || 0) + 8;
    const right = Math.max(4, innerWidth - r.width - 4);
    const bottom = Math.max(top, innerHeight - (Number(i.bottomInput) || 0) - r.height - 8);
    e.style.left = Math.max(4, Math.min(right, x)) + 'px';
    e.style.top = Math.max(top, Math.min(bottom, y)) + 'px';
}

function hasPosition(pos) {
    return Number.isFinite(pos?.x) && Number.isFinite(pos?.y);
}

function placeBall() {
    if (ball.classList.contains('hide')) return;
    const pos = hasPosition(prefs.ball) ? prefs.ball : { x: 14, y: innerHeight * 0.6 };
    clampPosition(ball, pos.x, pos.y);
}

function clampAll() {
    placeBall();
    if (panel.classList.contains('show') && innerWidth > 720 && hasPosition(prefs.panel)) {
        clampPosition(panel, prefs.panel.x, prefs.panel.y);
    }
}

function openPanel() {
    $('dr-pool-list-section').open = false;
    panel.classList.add('show'); clampAll(); refresh();
}

function setupDrag(target, element, launcher) {
    let drag = null, suppressUntil = 0;
    on(target, 'pointerdown', e => {
        if (e.isPrimary === false || (e.pointerType === 'mouse' && e.button !== 0)) return;
        if (!launcher && (innerWidth <= 720 || e.target.closest('button,input,textarea,select'))) return;
        // A native HTML drag cancels the pointer before pointerup can save its position.
        e.preventDefault();
        const r = element.getBoundingClientRect();
        drag = { started: Date.now(), id: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
        try { target.setPointerCapture(e.pointerId); } catch (_) {}
    });
    on(target, 'pointermove', e => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 7) drag.moved = true;
        if (drag.moved) { e.preventDefault(); clampPosition(element, drag.left + dx, drag.top + dy); }
    });
    on(target, 'pointerup', e => {
        if (!drag || drag.id !== e.pointerId) return;
        const moved = drag.moved;
        const quickReply = launcher && !moved && Date.now() - drag.started >= 450;
        drag = null;
        if (moved) {
            const r = element.getBoundingClientRect();
            prefs[launcher ? 'ball' : 'panel'] = { x: r.left, y: r.top };
            remember();
        }
        if (launcher) {
            suppressUntil = moved || quickReply ? Date.now() + 500 : 0;
            e.stopPropagation();
            if (moved || quickReply) e.preventDefault();
            if (quickReply) replyUI.open();
        }
    });
    const cancel = e => {
        if (!drag || e.pointerId !== drag.id) return;
        if (drag.moved) clampPosition(element, drag.left, drag.top);
        suppressUntil = Date.now() + 500;
        drag = null;
    };
    on(target, 'pointercancel', cancel);
    on(target, 'lostpointercapture', cancel);
    if (launcher) {
        on(target, 'contextmenu', e => e.preventDefault());
        on(target, 'click', e => {
            e.preventDefault(); e.stopPropagation();
            if (!$('dr-reply-dialog').open && (e.detail === 0 || Date.now() > suppressUntil)) openPanel();
        });
    }
}

function slipRow(card) {
    const row = document.createElement('div'), body = document.createElement('p');
    row.className = 'dr-event'; row.dataset.category = card.category;
    body.textContent = card.hook || card.card || '';
    const title = card.title && card.title !== card.hook ? document.createElement('strong') : null;
    if (title) { title.textContent = card.title; row.appendChild(title); }
    row.appendChild(body);
    return row;
}

function cards(host, list, emptyKey) {
    host.replaceChildren();
    if (!list || !list.length) { host.textContent = t(emptyKey || 'repair.noCards'); return; }
    list.forEach(card => {
        const row = slipRow(card);
        if (card.anchor) { const anchor = document.createElement('small'); anchor.textContent = card.anchor; row.appendChild(anchor); }
        host.appendChild(row);
    });
}

function fill(e, val, chatChanged) {
    if (!chatChanged && (dirty.has(keyOf(e)) || document.activeElement === e)) return;
    if (e.type === 'checkbox') e.checked = !!val; else e.value = val == null ? '' : val;
}

function drawCategories(c) {
    return Array.isArray(c.poolDrawCategories) ? c.poolDrawCategories : [c.poolDrawCategory || 'auto'];
}

function renderDrawCategories(c) {
    const selected = drawCategories(c);
    panel.querySelectorAll('[data-draw-category]').forEach(e => {
        e.checked = selected.indexOf(e.dataset.drawCategory) >= 0;
        e.disabled = pending > 0;
    });
}

function renderPool(r) {
    const p = r.state.pool || { cards: [], targets: {}, status: 'empty' }, all = p.cards || [];
    const names = { plot: t('pool.plot'), emotion: t('pool.emotion'), nsfw: 'NSFW' };
    const statuses = ['available', 'reserved', 'used'];
    for (const row of $('dr-stock-types').tBodies[0].rows) {
        const group = row.dataset.stockGroup;
        const groupCards = all.filter(card => card.category === group);
        const values = [groupCards.length + ' / ' + (p.targets?.[group] || 0),
            ...statuses.map(status => groupCards.filter(card => card.status === status).length)];
        values.forEach((value, i) => { row.cells[i + 1].textContent = value; });
    }
    for (const el of $('dr-pool-summary').querySelectorAll('[data-stock]')) {
        el.textContent = all.filter(card => card.status === el.dataset.stock).length;
    }
    const state = p.status === 'building' && !r.busy ? 'paused' : p.status || 'empty';
    const stateText = t('pool.status.' + state);
    const shortStatus = { building: '建池中', error: '建池失败', partial: '部分完成', paused: '已暂停', stale: '待核对' };
    const badge = $('dr-pool-state');
    badge.dataset.state = state;
    badge.textContent = shortStatus[state] || stateText;
    $('dr-stock-note').textContent = [shortStatus[state] && stateText, p.pending && t('pool.pendingHint'), p.error].filter(Boolean).join(' · ');
    ['dr-pool-build', 'dr-pool-refill'].forEach(id => { $(id).disabled = !isOn('chime', r.cfg) || !!r.busy || pending > 0; });
    ['dr-pool-save', 'dr-pool-reset'].forEach(id => { $(id).disabled = !!r.busy || pending > 0; });
    const canRealign = p.status === 'stale' && p.sourceMismatch && p.sourceMismatch.openingOnly === true;
    $('dr-pool-realign-row').hidden = !canRealign;
    $('dr-pool-realign').disabled = !!r.busy || pending > 0 || !app() || typeof app().realignPoolSource !== 'function';
    if (!canRealign) closeRealignDialog();
    const status = $('dr-pool-view').value;
    panel.querySelectorAll('[data-pool-category]').forEach(button => {
        const category = button.dataset.poolCategory;
        const count = all.filter(c => c.status === status && (category === 'all' || c.category === category)).length;
        button.setAttribute('aria-pressed', String(category === poolCategory));
        button.querySelector('.dr-category-count').textContent = count;
    });
    const order = ['plot', 'emotion', 'nsfw'];
    const filtered = all.filter(c => c.status === status && (poolCategory === 'all' || c.category === poolCategory))
        .sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
    const pages = Math.max(1, Math.ceil(filtered.length / 10));
    poolPage = Math.min(poolPage, pages - 1);
    $('dr-pool-page').textContent = (poolPage + 1) + '/' + pages + ' · ' + filtered.length;
    $('dr-pool-prev').disabled = poolPage <= 0;
    $('dr-pool-next').disabled = poolPage >= pages - 1;
    const host = $('dr-pool-cards');
    host.replaceChildren();
    let lastCategory = null;
    filtered.slice(poolPage * 10, poolPage * 10 + 10).forEach(card => {
        if (poolCategory === 'all' && lastCategory !== card.category) {
            const heading = document.createElement('h6');
            heading.className = 'dr-category-heading';
            heading.textContent = names[card.category] || card.category;
            host.appendChild(heading); lastCategory = card.category;
        }
        const row = slipRow(card), meta = document.createElement('small');
        meta.textContent = (card.when ? t('pool.when') + card.when : '') + (card.avoid ? (card.when ? '；' : '') + t('pool.avoid') + card.avoid : '');
        if (meta.textContent) row.appendChild(meta);
        if (card.status === 'available') {
            const button = document.createElement('button');
            button.type = 'button'; button.className = 'dr-delete';
            button.title = t('pool.delete'); button.setAttribute('aria-label', t('pool.delete'));
            button.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6"/></svg>';
            button.disabled = !!r.busy || pending > 0;
            button.onclick = () => { act('dr-pool-msg', a => a.discardPoolCard(card.id)); };
            row.appendChild(button);
        }
        host.appendChild(row);
    });
    if (!filtered.length) host.textContent = t('pool.categoryEmpty');
}

const rainFields = ['custom', 'count', 'every', 'floors'];

async function saveRainFields(api, id) {
    const fields = rainFields.map(key => $('dr-rain-' + key));
    const revisions = fields.map(e => inputRevision.get(e.id));
    await api.saveRainOptions(Object.fromEntries(fields.map((e, i) => [rainFields[i], value(e)])), id);
    fields.forEach((e, i) => { if (revisions[i] === inputRevision.get(e.id)) dirty.delete(e.id); });
    return { ok: true, reason: '本局设置已保存' };
}

function showPage(page) {
    panel.querySelectorAll('.dr-tab').forEach(tab => {
        const active = tab.dataset.page === page;
        tab.classList.toggle('on', active);
        tab.setAttribute('aria-selected', String(active));
    });
    panel.querySelectorAll('.dr-page').forEach(el => el.classList.toggle('on', el.id === 'dr-page-' + page));
    $('dr-panel-body').scrollTop = 0;
}

const formatExamples = ['柜台上多了一把和她手中一模一样的钥匙。', '店员把找零和一张旧车票一起推了过来。', '收据背面写着他已经停用的电话号码。', '那封退信的邮戳，比寄出的日期还早一天。', '门外的人敲了三下，和旧约定一模一样。'];

function renderRainTags(o, blocked) {
    const host = $('dr-rain-tags'), signature = JSON.stringify([o.tagPool, managingTags]);
    if (host.dataset.signature !== signature) {
        const groups = new Map();
        for (const { name, group } of o.tagPool) {
            if (!groups.has(group)) {
                const field = document.createElement('fieldset'), legend = document.createElement('legend');
                legend.textContent = group; field.appendChild(legend); groups.set(group, field);
            }
            const item = document.createElement('span'), button = document.createElement('button');
            item.className = 'dr-rain-chip';
            button.type = 'button'; button.textContent = name; button.dataset.tag = name;
            item.appendChild(button);
            if (managingTags) {
                const remove = document.createElement('button');
                remove.type = 'button'; remove.dataset.removeTag = name; remove.textContent = '×';
                remove.setAttribute('aria-label', '删除标签「' + name + '」'); item.appendChild(remove);
            }
            groups.get(group).appendChild(item);
        }
        host.replaceChildren(...groups.values());
        if (!groups.size) host.textContent = '标签池为空，添加一个标签就可以开始掷骰。';
        host.dataset.signature = signature;
    }
    for (const button of host.querySelectorAll('button')) {
        if (button.dataset.tag) button.setAttribute('aria-pressed', String(o.tags.includes(button.dataset.tag)));
        button.disabled = blocked;
    }
    $('dr-rain-add').disabled = blocked;
    $('dr-rain-manage').disabled = blocked;
    $('dr-rain-manage').setAttribute('aria-pressed', String(managingTags));
    $('dr-rain-manage').textContent = managingTags ? '完成管理' : '管理标签';
    $('dr-rain-tag-count').textContent = o.tags.length ? '已选 ' + o.tags.length + ' / ' + o.tagPool.length
        : o.tagPool.length ? '全池随机 · ' + o.tagPool.length + ' 个' : '空池';
}

function rainLines(batch) {
    const tags = rainTags(batch);
    return rainTexts(batch).map((text, i) => (i + 1) + '. ' + (tags[i] ? '「' + tags[i] + '」' : '') + text);
}

let rainHistoryLimit = 8;

function rainFloorLabel(batch) {
    return Number.isInteger(batch?.floor) && batch.floor >= 0 ? batch.floor + ' 楼' : '';
}

function renderRainIdeas(body, batch) {
    body.replaceChildren();
    rainLines(batch).forEach((line, i) => {
        if (i) body.append('\n\n');
        body.append(line.trimEnd());
        if (!batch.selected?.includes(i + 1)) return;
        const mark = document.createElement('small');
        mark.className = 'dr-picked';
        mark.textContent = '已选用 ✅';
        body.append('\u00a0', mark);
    });
}

function renderRainHistory(history, localHistory) {
    const host = $('dr-rain-history');
    const visible = history.slice(-rainHistoryLimit).reverse();
    const localIds = new Set(localHistory.map(batch => batch.id));
    const live = activeReports(ctx().chat || [], visible.filter(batch => localIds.has(batch.id) && Array.isArray(batch.selected)));
    const signature = JSON.stringify([currentCard, currentFile(), history.length, visible.map(batch => [batch.id, batch.floor, batch.selected, live.has(batch.id)])]);
    if (host.dataset.signature === signature) return;
    host.dataset.signature = signature;
    const open = new Set(Array.from(host.querySelectorAll('details[open]'), item => item.dataset.id));
    host.replaceChildren();
    for (const batch of visible) {
        const item = document.createElement('details'), title = document.createElement('summary'), body = document.createElement('p');
        item.dataset.id = batch.id; item.open = open.has(batch.id);
        const tags = [...new Set(rainTags(batch))].join('、') || '纸条';
        title.textContent = [rainFloorLabel(batch), tags].filter(Boolean).join(' · ')
            + (!localIds.has(batch.id) && batch.file ? '（同卡其他聊天）'
                : Array.isArray(batch.selected) && !live.has(batch.id) ? '（非当前回复）' : '');
        renderRainIdeas(body, batch);
        item.append(title, body); host.appendChild(item);
    }
    if (history.length > visible.length) {
        const more = document.createElement('button');
        more.type = 'button'; more.className = 'dr-btn sm'; more.textContent = '查看更早的投放';
        more.onclick = () => { rainHistoryLimit += 8; renderRainHistory(history, localHistory); };
        host.appendChild(more);
    }
    if (!history.length) host.textContent = '还没有投放记录。';
}

function renderRain(r, changed) {
    const s = r.state, o = rainOptions(s), blocked = !r.chatId || pending > 0 || !!r.busy;
    const page = panel.querySelector('.dr-tab.on')?.dataset.page;
    const mode = s.rainMode ? 'rain' : 'chime';
    if (!switchingMode && page !== 'coord' && (changed || previousMode !== mode) && page !== mode) showPage(mode);
    previousMode = mode;
    if (changed) {
        rainHistoryLimit = 8; managingTags = false; $('dr-rain-newtag').value = ''; $('dr-rain-group').value = '自定义';
        $('dr-rain-preview-box').hidden = true; $('dr-rain-reveal').open = false;
        for (const id of ['dr-rain-msg', 'dr-rain-tag-msg', 'dr-rain-api-msg', 'dr-rain-prompt-msg']) msg(id, '');
    }
    const writer = apiConfig('rain', r.cfg);
    $('dr-rain-model').textContent = (r.cfg.tavernBindings?.rain ? '酒馆 · ' : r.cfg.rainUseEye ? '沿用空投 · ' : '写手模型 · ') + (configured(writer) ? writer.model : '待配置');
    const canWrite = isOn('rain', r.cfg) && s.rainMode && o.tagPool.length > 0 && !blocked;
    $('dr-rain-preview').disabled = !canWrite;
    $('dr-rain-stop').hidden = !r.rainManualBusy;
    $('dr-rain-format-label').textContent = '查看返回格式（' + o.count + ' 条）';
    $('dr-rain-format').textContent = JSON.stringify({ cards: formatExamples.slice(0, o.count) }, null, 2);
    renderRainHistory(r.records.rainHistory || [], s.rainHistory || []);
    $('dr-rain-schedule').textContent = o.auto ? '每 ' + o.every + ' 个助手回合出 ' + o.count + ' 个点子' : '手动掷骰出点子';
    $('dr-rain-auto').checked = o.auto;
    $('dr-rain-auto').disabled = blocked;
    $('dr-rain-all-rerolls').checked = !!o.rerollEveryFloor;
    $('dr-rain-all-rerolls').disabled = blocked || !o.auto;
    renderRainTags(o, blocked);
    rainFields.forEach(key => fill($('dr-rain-' + key), o[key], changed));
    $('dr-rain-options-save').disabled = blocked;
    $('dr-rain-write').disabled = !canWrite || !!s.rainPending;
    $('dr-rain-withdraw').hidden = !s.rainPending;
    const chat = ctx().chat || [], tail = chat.length - 1;
    const showing = rainVersionAt(chat[tail], (s.rainHistory || []).filter(batch => batch.floor === tail));
    const last = s.rainPending || showing || s.rainHistory?.at(-1);
    if ($('dr-rain-result').dataset.id !== (last?.id || '')) $('dr-rain-reveal').open = false;
    $('dr-rain-result').dataset.id = last?.id || '';
    $('dr-rain-result').hidden = !last;
    const roll = $('dr-rain-roll');
    const recent = [...new Set(rainTags(last))].join('、');
    roll.textContent = r.rainRoll ? '正在琢磨 · ' + r.rainRoll.tags.join('、')
        : !o.tagPool.length ? '标签池为空，请先添加一个标签' : '';
    roll.hidden = !roll.textContent;
    $('dr-rain-caption').textContent = recent ? '掷中 · ' + recent : '掷中结果';
    $('dr-rain-delivery').textContent = s.rainPending ? '待投 ' + rainTexts(last).length + ' 条' : rainFloorLabel(last);
    renderRainIdeas($('dr-rain-text'), last);
    const channelNote = s.rainMode && isOn('rain', r.cfg) && !r.channels.chime
        ? '投送需在对话补全预设中启用含 {{getvar::director_chime_context}} 的 system 条目。' : '';
    $('dr-rain-error').textContent = [s.rainError, channelNote].filter(Boolean).join(' · ');
    $('dr-rain-error').hidden = !$('dr-rain-error').textContent;
}

function renderPower(c, state) {
    for (const button of panel.querySelectorAll('[data-power]')) {
        const key = button.dataset.power, master = key === 'family';
        const enabled = powerIntents.get(key) ?? (c[key + 'Enabled'] !== false && (key !== 'chime' || !state.paused));
        button.setAttribute('aria-checked', String(enabled));
        button.setAttribute('aria-busy', String(powerIntents.has(key)));
        button.disabled = powerIntents.has(key);
        const target = master ? panel : $('dr-page-' + key);
        target.dataset.powerState = enabled ? 'on' : 'off';
    }
    const notice = $('dr-master-note');
    notice.hidden = c.familyEnabled !== false;
}

async function togglePower(button) {
    const key = button.dataset.power, api = app(), id = currentChat;
    if (!api || !snap || powerIntents.has(key)) return;
    const enabled = button.getAttribute('aria-checked') !== 'true';
    powerIntents.set(key, enabled);
    renderPower(snap.cfg, snap.state); msg('dr-power-msg', '');
    try {
        const saved = await api.saveCfg({ [key + 'Enabled']: enabled });
        if (saved?.ok === false) throw Error(saved.reason);
        const r = await api.snapshot();
        if (enabled && id && r.chatId === id && currentChat === id) {
            const page = panel.querySelector('.dr-tab.on')?.dataset.page;
            // Browsing settings while paused doesn't change the active delivery mode.
            if (key === 'family' && page !== 'coord' && (page === 'rain') !== !!r.state.rainMode)
                showPage(r.state.rainMode ? 'rain' : 'chime');
            if (key === 'chime' && r.state.paused) await api.setPaused(false);
            if (isOn(key, r.cfg) && (key === 'chime' || key === 'rain') && page === key && !!r.state.rainMode !== (key === 'rain'))
                await api.setRainMode(key === 'rain', id);
        }
    } catch (e) { msg('dr-power-msg', e.message, 'err'); }
    finally { powerIntents.delete(key); await refresh(); }
}

function render(r) {
    const s = r.state, c = r.cfg, changed = currentChat !== r.chatId || currentCard !== r.cardKey;
    currentCard = r.cardKey;
    if (changed) {
        relayUI.resetEditors();
        for (const kind of ['chime', 'coord', 'rain']) relayUI.invalidateModels(kind, false);
        dirty.clear(); inputRevision.clear();
        $('dr-preview-box').hidden = true;
    }
    currentChat = r.chatId;
    if (changed) { poolPage = 0; $('dr-pool-consent').checked = false; closeResetDialog(); closeRealignDialog(); }
    renderPool(r);
    $('dr-channel').textContent = r.channels ? r.channels.reason : t('repair.channelPending');
    if (s.ngSuggested) $('dr-channel').textContent += ' · ' + t('repair.ng');
    const origin = s.pool && s.pool.pending ? s.pool.pending.origin : s.activeOrigin;
    const manualCards = s.floatStage !== 'done' && origin === 'manual' ? s.activeCards : [];
    $('dr-stage').textContent = manualCards.length && s.floatStage === 'faded' ? t('repair.fade') : '';
    cards($('dr-face'), manualCards);
    $('dr-face').classList.toggle('dr-empty', !manualCards.length);
    $('dr-retire-row').hidden = !manualCards.length;
    $('dr-close-card').disabled = !manualCards.length || !!r.busy || pending > 0;
    const direction = s.chatCue?.text || s.coordText;
    $('dr-coord-text').textContent = direction || t('ui.noCoord');
    $('dr-coord-text').classList.toggle('dr-empty', !direction);
    $('dr-clear-row').hidden = !direction;
    renderPower(c, s);
    renderDrawCategories(c);
    fill($('dr-tone'), s.tone || '', changed);
    fill($('dr-extra'), s.coordExtra || '', changed);
    panel.querySelectorAll('[data-config]').forEach(e => {
        if (c.relaySchemaVersion === 1 && /^(eyeApi|coordApi|eyeModel|coordModel|coordUseEye|rainApi|rainModel|rainUseEye)/.test(e.dataset.config)) return;
        fill(e, c[e.dataset.config], changed);
    });
    renderRain(r, changed);
    panel.querySelectorAll('[data-pool-only]').forEach(e => { e.hidden = !usesPool(s, c); });
    panel.querySelectorAll('[data-dynamic-only]').forEach(e => { e.hidden = usesPool(s, c); });
    tavernUI.render(c);
    chatUI.render(r);
    replyUI.render(r);
    relayUI.renderRelays(c);
    ['chime', 'coord', 'rain'].forEach(kind => {
        const sig = relayUI.signatureOf(kind);
        if (sig && sig !== relayUI.connectionSignature(kind)) relayUI.invalidateModels(kind, true);
    });
    const history = $('dr-hist');
    history.replaceChildren();
    if (!(s.history || []).length) history.textContent = t('repair.noHistory');
    (s.history || []).slice().reverse().forEach(h => {
        const row = document.createElement('div'), label = document.createElement('small'), list = document.createElement('div');
        label.textContent = String(h.round) + ' · ' + t('repair.history.' + h.status);
        if (h.previousPool) label.textContent += ' · ' + t('repair.history.previousPool');
        cards(list, h.cards || (h.card ? [{ hook: h.card, title: h.pool }] : []));
        row.append(label, list); history.appendChild(row);
    });
    $('dr-pool-stop').disabled = $('dr-cancel').disabled = !isOn('chime', c);
    ['dr-draw', 'dr-preview'].forEach(id => { $(id).disabled = !isOn('chime', c) || !!r.busy || pending > 0; });
    $('dr-coord-run').disabled = !isOn('coord', c) || !!r.busy || pending > 0;
    const fault = r.configFault || '';
    $('dr-config-fault').hidden = !fault;
    $('dr-config-fault').textContent = fault;
    $('dr-config-repair-row').hidden = !fault;
    if (!fault) repairArmed = false;
    if (fault) msg('dr-msg1', t('relay.faultHint'), 'err');
    else if (r.diagnostic) msg('dr-msg1', r.diagnostic, 'warn');
}

async function refresh() {
    if (disposed) return;
    if (!app()) {
        $('dr-delivery-toggle').disabled = true;
        panel.querySelectorAll('[data-draw-category]').forEach(e => { e.disabled = true; });
        ['dr-draw', 'dr-preview', 'dr-cancel'].forEach(id => { $(id).disabled = true; });
        return;
    }
    const id = ++refreshId;
    try {
        const r = await app().snapshot();
        if (disposed || id !== refreshId) return;
        snap = r; render(r);
    } catch (e) { msg('dr-msg1', e.message || String(e), 'err'); }
}

async function act(id, fn) {
    if (!app()) { msg(id, t('ui.wait'), 'warn'); return; }
    const chatAtStart = currentChat;
    pending++; if (snap) render(snap);
    msg(id, t('ui.busy'));
    try {
        const result = await fn(app());
        if (disposed || currentChat !== chatAtStart) return;
        if (result && result.ok === false) throw Error(result.reason || t('repair.failed'));
        msg(id, (result && result.reason) || t('ui.saved'), 'ok');
        return result;
    } catch (e) {
        if (!disposed && currentChat === chatAtStart) msg(id, e.message || String(e), 'err');
    } finally {
        pending--; if (!disposed) await refresh();
    }
}

function click(id, messageId, fn) { on($(id), 'click', () => { act(messageId, fn); }); }

async function saveFields(api, selector) {
    const fields = Array.from(panel.querySelectorAll(selector)), patch = {}, revisions = {};
    fields.forEach(e => { patch[e.dataset.config] = value(e); revisions[keyOf(e)] = inputRevision.get(keyOf(e)); });
    const result = await api.saveCfg(patch);
    if (!result || result.ok !== false) {
        fields.forEach(e => { if (revisions[keyOf(e)] === inputRevision.get(keyOf(e))) dirty.delete(keyOf(e)); });
    }
    return result;
}

async function saveText(api, id, method) {
    const e = $(id), rev = inputRevision.get(id), result = await api[method](e.value);
    if ((!result || result.ok !== false) && rev === inputRevision.get(id)) dirty.delete(id);
    return result;
}

function closeResetDialog() {
    resetConfirmationChat = null;
    if ($('dr-reset-dialog').open) $('dr-reset-dialog').close();
}

function closeRealignDialog() {
    realignRequestId++;
    realignConfirmation = null;
    if ($('dr-realign-dialog').open) $('dr-realign-dialog').close();
}

async function previewPoolRealignment(api, chatId, requestId) {
    if (typeof api.realignPoolSource !== 'function') throw Error(t('ui.wait'));
    const preview = await api.realignPoolSource();
    if (disposed || requestId !== realignRequestId || currentChat !== chatId) return { ok: false, reason: t('pool.realignChanged') };
    if (!preview || preview.ok === false) return preview || { ok: false, reason: t('repair.failed') };
    if (!preview.confirmationRequired || preview.expectedChatId !== chatId) throw Error(t('pool.realignChanged'));
    const current = await api.snapshot();
    if (disposed || requestId !== realignRequestId || currentChat !== chatId || current.chatId !== chatId) {
        return { ok: false, reason: t('pool.realignChanged') };
    }
    const pool = current.state.pool;
    if (!pool || pool.status !== 'stale' || !pool.sourceMismatch || pool.sourceMismatch.openingOnly !== true
        || current.state.revision !== preview.expectedRevision) throw Error(t('pool.realignChanged'));
    realignConfirmation = preview;
    const counts = preview.counts || {};
    $('dr-realign-counts').textContent = t('pool.realignCounts').replace(/\{(total|available|reserved|used)\}/g,
        (_, key) => String(Number.isFinite(counts[key]) ? counts[key] : 0));
    $('dr-realign-dialog').showModal();
    $('dr-realign-cancel').focus();
    return { ok: true, reason: t('pool.realignReview') };
}

function poolConsent() { if (!$('dr-pool-consent').checked) throw Error(t('pool.needConsent')); }

async function startPool(a, refill) {
    poolConsent();
    const chatId = currentChat;
    const saved = await saveFields(a, '#dr-pool-pane [data-config]');
    if (saved && saved.ok === false) throw Error(saved.reason || t('repair.failed'));
    if (currentChat !== chatId || disposed) throw Error(t('repair.chatChanged'));
    return a.buildPool({ confirmed: true, refill: !!refill, expectedChatId: chatId });
}

function bind() {
    setupDrag(ball, ball, true);
    setupDrag($('dr-panel-head'), panel, false);
    on($('dr-close'), 'click', () => { closeResetDialog(); closeRealignDialog(); panel.classList.remove('show'); });
    on($('dr-theme'), 'click', () => { themeMode = $('dr-theme').dataset.next; prefs.theme = themeMode; applyTheme(); remember(); });
    on($('dr-ball-toggle'), 'click', () => {
        const hidden = !ball.classList.contains('hide');
        applyBallHidden(hidden);
        prefs.ballHidden = hidden; remember();
    });
    panel.querySelectorAll('.dr-tab').forEach(tab => {
        on(tab, 'click', async () => {
            const page = tab.dataset.page;
            if (page === 'coord' || !currentChat || !snap || !isOn(page, snap.cfg)) { showPage(page); return; }
            if (switchingMode) return;
            const rain = page === 'rain';
            if (!!snap.state.rainMode === rain) { showPage(page); return; }
            switchingMode = true;
            showPage(page);
            const chatId = currentChat;
            try {
                await app().setRainMode(rain, chatId);
            } catch (error) {
                if (currentChat === chatId) msg(rain ? 'dr-rain-msg' : 'dr-msg1', error.message, 'err');
            } finally { switchingMode = false; await refresh(); }
        });
    });
    for (const group of ['自定义', ...Object.keys(STYLE_GROUPS)]) {
        const option = document.createElement('option');
        option.value = option.textContent = group;
        $('dr-rain-group').appendChild(option);
    }
    on($('dr-rain-manage'), 'click', () => {
        managingTags = !managingTags; if (snap) renderRain(snap, false);
    });
    on($('dr-rain-tags'), 'click', e => {
        const button = e.target.closest('button');
        if (!button || button.disabled) return;
        const patch = button.dataset.removeTag ? { removeTag: button.dataset.removeTag } : { toggleTag: button.dataset.tag };
        act('dr-rain-tag-msg', api => api.saveRainOptions(patch, currentChat));
    });
    on($('dr-rain-tag-form'), 'submit', e => {
        e.preventDefault();
        const field = $('dr-rain-newtag'), raw = field.value, group = $('dr-rain-group').value, id = currentChat;
        act('dr-rain-tag-msg', async api => {
            await api.saveRainOptions({ addTag: raw, group }, id);
            if (currentChat === id && field.value === raw) field.value = '';
            return { ok: true, reason: '已添加并启用' };
        });
    });
    on($('dr-rain-count'), 'change', function () {
        const count = Number(this.value);
        const rev = inputRevision.get(this.id);
        act('dr-rain-msg', async api => {
            const result = await api.saveRainOptions({ count }, currentChat);
            if (rev === inputRevision.get(this.id)) dirty.delete(this.id);
            return result;
        });
    });
    on($('dr-rain-auto'), 'change', function () {
        const auto = this.checked;
        act('dr-rain-msg', a => a.saveRainOptions({ auto }, currentChat));
    });
    on($('dr-rain-all-rerolls'), 'change', function () {
        const rerollEveryFloor = this.checked;
        act('dr-rain-msg', a => a.saveRainOptions({ rerollEveryFloor }, currentChat));
    });
    click('dr-rain-options-save', 'dr-rain-msg', a => saveRainFields(a, currentChat));
    for (const action of ['write', 'preview']) {
        click('dr-rain-' + action, 'dr-rain-msg', async api => {
            const id = currentChat, preview = action === 'preview';
            if (!snap.cfg.tavernBindings?.rain && relayUI.hasDraft('rain')) throw Error('请先到「API配置」保存或放弃草稿。');
            if (dirty.has('rainPrompt')) throw Error('请先点「保存提示词」，再按新写法试写或投放。');
            if (rainFields.some(key => dirty.has('dr-rain-' + key))) await saveRainFields(api, id);
            if (preview) $('dr-rain-preview-box').hidden = true;
            const result = await api.writeRainNow(id, preview);
            if (result.ok && preview && currentChat === id && !disposed) {
                const { batch } = result;
                $('dr-rain-preview-text').textContent = rainLines(batch).join('\n\n');
                $('dr-rain-preview-reveal').open = true;
                $('dr-rain-preview-box').hidden = false;
            } else if (result.ok && currentChat === id) $('dr-rain-preview-reveal').open = false;
            return result;
        });
    }
    on($('dr-rain-stop'), 'click', () => app()?.stopRainManual(currentChat));
    click('dr-rain-withdraw', 'dr-rain-msg', a => a.withdrawRain(currentChat));
    panel.querySelectorAll('h5[data-fold]').forEach(head => {
        head.tabIndex = 0;
        head.setAttribute('role', 'button');
        head.setAttribute('aria-expanded', String(!panel.querySelector('[data-foldbody="' + head.dataset.fold + '"]').classList.contains('hide')));
        const toggle = () => {
            const body = panel.querySelector('[data-foldbody="' + head.dataset.fold + '"]');
            body.classList.toggle('hide');
            head.setAttribute('aria-expanded', String(!body.classList.contains('hide')));
            const caret = head.querySelector('.dr-caret');
            if (caret) caret.textContent = body.classList.contains('hide') ? '▸' : '▾';
        };
        on(head, 'click', toggle);
        on(head, 'keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
    });
    panel.querySelectorAll('input,select,textarea').forEach(e => { on(e, 'input', () => { recordEdit(e); }); });
    on(window, 'baobaodai:open', openPanel);
    on(window, 'baobaodai:reply', replyUI.open);
    on(window, 'baobaodai:updated', refresh);
    on(window, 'resize', clampAll);
    for (const button of panel.querySelectorAll('[data-power]')) on(button, 'click', () => togglePower(button));
    panel.querySelectorAll('[data-draw-category]').forEach(e => {
        on(e, 'change', () => {
            const category = e.dataset.drawCategory, checked = e.checked;
            let selected = drawCategories(snap.cfg).filter(k => k !== 'auto' && k !== category);
            if (category === 'auto') selected = checked ? ['auto'] : [];
            else if (checked) selected.push(category);
            act('dr-category-msg', api => api.saveCfg({ poolDrawCategories: selected }));
        });
    });
    click('dr-pool-build', 'dr-pool-msg', a => startPool(a, false));
    click('dr-pool-refill', 'dr-pool-msg', a => startPool(a, true));
    click('dr-pool-stop', 'dr-pool-msg', a => { a.cancel('chime'); return { ok: true, reason: t('pool.stopped') }; });
    click('dr-pool-save', 'dr-pool-msg', a => { if ($('dr-pool-auto').checked) poolConsent(); return saveFields(a, '#dr-pool-pane [data-config]'); });
    on($('dr-pool-realign'), 'click', () => {
        if (!snap || !app() || pending || snap.busy || $('dr-pool-realign-row').hidden
            || $('dr-realign-dialog').open || $('dr-reset-dialog').open) return;
        const chatId = currentChat, requestId = ++realignRequestId;
        act('dr-pool-msg', api => previewPoolRealignment(api, chatId, requestId));
    });
    on($('dr-realign-cancel'), 'click', closeRealignDialog);
    on($('dr-realign-dialog'), 'close', () => { if (!$('dr-realign-dialog').open) realignConfirmation = null; });
    on($('dr-realign-dialog'), 'cancel', () => { realignRequestId++; realignConfirmation = null; });
    on($('dr-realign-accept'), 'click', () => {
        const preview = realignConfirmation;
        if (!preview || !$('dr-realign-dialog').open || pending) return;
        closeRealignDialog();
        act('dr-pool-msg', async api => {
            const current = await api.snapshot();
            if (disposed || currentChat !== preview.expectedChatId || current.chatId !== preview.expectedChatId) {
                throw Error(t('repair.chatChanged'));
            }
            return api.realignPoolSource(Object.assign({}, preview, { confirmed: true }));
        });
    });
    on($('dr-pool-reset'), 'click', () => {
        if (!snap || !app() || pending || snap.busy || $('dr-reset-dialog').open || $('dr-realign-dialog').open) return;
        resetConfirmationChat = currentChat;
        $('dr-reset-dialog').showModal();
        $('dr-reset-cancel').focus();
    });
    on($('dr-reset-cancel'), 'click', closeResetDialog);
    on($('dr-reset-dialog'), 'close', () => { if (!$('dr-reset-dialog').open) resetConfirmationChat = null; });
    on($('dr-reset-dialog'), 'cancel', () => { resetConfirmationChat = null; });
    on($('dr-reset-accept'), 'click', () => {
        const chatId = resetConfirmationChat;
        if (chatId == null || !$('dr-reset-dialog').open) return;
        closeResetDialog();
        act('dr-pool-msg', async a => {
            const current = await a.snapshot();
            if (disposed || currentChat !== chatId || current.chatId !== chatId) throw Error(t('repair.chatChanged'));
            if (current.busy) throw Error(t('ui.busy'));
            return a.resetPool(true, chatId);
        });
    });
    panel.querySelectorAll('[data-pool-category]').forEach(button => {
        on(button, 'click', () => {
            poolCategory = button.dataset.poolCategory;
            prefs.poolCategory = poolCategory; poolPage = 0;
            remember(); if (snap) renderPool(snap);
        });
    });
    on($('dr-pool-view'), 'change', () => { poolPage = 0; if (snap) renderPool(snap); });
    on($('dr-pool-prev'), 'click', () => { poolPage = Math.max(0, poolPage - 1); if (snap) renderPool(snap); });
    on($('dr-pool-next'), 'click', () => { poolPage++; if (snap) renderPool(snap); });
    ['dr-draw', 'dr-preview', 'dr-cancel'].forEach(id => {
        const e = $(id); let timer;
        on(e, 'click', () => {
            clearTimeout(timer); e.classList.add('dr-feedback');
            timer = setTimeout(() => { e.classList.remove('dr-feedback'); }, 350);
        });
    });
    click('dr-draw', 'dr-msg1', a => a.drawNow());
    click('dr-preview', 'dr-msg1', async a => {
        const chatId = currentChat, r = await a.previewDraw();
        if (r.ok && chatId === currentChat && !disposed) {
            $('dr-preview-box').hidden = false;
            cards($('dr-preview-cards'), r.cards, 'ui.noIntervention');
        }
        return r;
    });
    click('dr-close-card', 'dr-msg1', a => a.closeCard(false));
    click('dr-cancel', 'dr-msg1', a => { a.cancel('chime'); return { ok: true, reason: t('repair.cancelled') }; });
    click('dr-check', 'dr-msg1', async a => {
        const r = await a.selfCheck();
        return { ok: r.ok, reason: r.reason + '\n' + t('ui.localOnly') };
    });
    click('dr-resync', 'dr-msg1', a => a.resync());
    click('dr-config-repair', 'dr-msg1', async a => {
        if (!a.repairRelays) throw Error(t('ui.wait'));
        const r = await a.repairRelays(repairArmed);
        repairArmed = r && r.ok === false;
        return r;
    });
    click('dr-pace-save', 'dr-pace-msg', a => saveFields(a, '[data-foldbody="pace"] [data-config]'));
    click('dr-patrol-save', 'dr-patrol-msg', a => saveFields(a, '[data-foldbody="patrol"] [data-config]'));
    click('dr-preset-save', 'dr-preset-msg', a => saveFields(a, '#dr-preset'));
    [['dr-pool-prompt-default', 'dr-chime-prompt', 'poolPrompt', 'dr-prompt-msg'],
        ['dr-rain-prompt-default', 'dr-rain-prompt', 'rainPrompt', 'dr-rain-prompt-msg'],
        ['dr-reply-prompt-default', 'dr-reply-prompt', 'replyPrompt', 'dr-reply-prompt-msg'],
        ['dr-coord-prompt-default', 'dr-preset', 'coordPreset', 'dr-preset-msg']].forEach(fields => {
        on($(fields[0]), 'click', () => {
            const runtime = app();
            if (!runtime || !runtime.getDefaultPrompts) { msg(fields[3], t('ui.wait'), 'warn'); return; }
            $(fields[1]).value = runtime.getDefaultPrompts()[fields[2]];
            recordEdit($(fields[1]));
            msg(fields[3], t('prompt.loaded'), 'ok');
        });
    });
    click('dr-reply-prompt-save', 'dr-reply-prompt-msg', a => saveFields(a, '#dr-reply-prompt'));
    click('dr-rain-prompt-save', 'dr-rain-prompt-msg', a => saveFields(a, '#dr-rain-prompt'));
    click('dr-chime-prompt-save', 'dr-prompt-msg', a => saveFields(a, '#dr-chime-prompt'));
    click('dr-tone-save', 'dr-msg3', a => saveText(a, 'dr-tone', 'setTone'));
    click('dr-extra-save', 'dr-msg3', a => saveText(a, 'dr-extra', 'setCoordExtra'));
    click('dr-coord-clear', 'dr-msg3', a => a.clearCoord());
    click('dr-coord-run', 'dr-msg3', async a => {
        const chatId = currentChat;
        await saveText(a, 'dr-tone', 'setTone');
        if (chatId !== currentChat || disposed) return { ok: false, reason: t('repair.chatChanged') };
        await saveText(a, 'dr-extra', 'setCoordExtra');
        if (chatId !== currentChat || disposed) return { ok: false, reason: t('repair.chatChanged') };
        const revision = inputRevision.get('dr-extra'), result = await a.runCoordinator();
        if (result.ok && chatId === currentChat && revision === inputRevision.get('dr-extra')) {
            $('dr-extra').value = ''; dirty.delete('dr-extra');
        }
        return result;
    });
    relayUI.bind();
}

// 两个等高入口在手机上可能各占 155.5 个物理像素。让它们的起点相隔
// 整数个物理像素，边框就会同向取整。只移动内层，外层测距不受修正影响。
function alignEntry(box, head) {
    const align = () => {
        const studio = $('sdgd-root');
        let top = '';
        if (studio && studio.parentElement === box.parentElement) {
            const a = box.getBoundingClientRect(), b = studio.getBoundingClientRect();
            if (a.height && b.height) {
                const scale = window.devicePixelRatio || 1;
                const distance = (b.top - a.top) * scale;
                const offset = (distance - Math.round(distance)) / scale / (head.currentCSSZoom || 1);
                if (offset) top = offset + 'px';
            }
        }
        head.style.top = top;
    };
    on(window, 'resize', align);
    if (window.ResizeObserver) {
        const observer = new window.ResizeObserver(align);
        observer.observe(box);
        observer.observe(box.parentElement);
        cleanups.push(() => observer.disconnect());
    }
    align();
}

function addEntry() {
    const host = $('extensions_settings2') || $('extensions_settings');
    if (!host || $('dr-entry-open')) return;
    const box = document.createElement('div');
    box.id = 'dr-entry';
    box.className = 'extension_settings dr-entry guji-entry';
    box.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header" id="dr-entry-open"
                 role="button" tabindex="0" aria-haspopup="dialog" aria-controls="dr-panel">
                <b class="dr-entry-brand">
                    <span class="dr-entry-mark"></span>
                    ${t('plugin.name')}
                    <small>v${app().version}</small>
                </b>
                <div class="inline-drawer-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" focusable="false"><path d="m10 6 6 6-6 6"/></svg>
                </div>
            </div>
        </div>`;
    box.querySelector('.dr-entry-mark').appendChild(ball.querySelector('.dr-bird').cloneNode(true));
    host.insertBefore(box, host.querySelector(':scope > .guji-entry'));
    const head = $('dr-entry-open');
    alignEntry(box, head);
    // 标题行直接打开面板，跳过酒馆默认的折叠处理。
    head.addEventListener('click', e => { e.stopPropagation(); openPanel(); });
    head.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPanel(); } });
}

export async function mountPanel() {
    if (document.getElementById('dr-panel')) return;
    const base = new URL('.', import.meta.url).href;
    const res = await fetch(base + 'panel.html', { cache: 'no-cache' });
    if (!res.ok) throw Error('panel.html 读取失败 HTTP ' + res.status);
    const holder = document.createElement('div');
    holder.id = 'dr-root';
    holder.innerHTML = await res.text();
    document.body.appendChild(holder);

    panel = $('dr-panel'); ball = $('dr-ball');
    if (!panel || !ball) throw Error('面板结构缺失');

    try { prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch (_) { prefs = {}; }
    themeMode = ['day', 'night'].includes(prefs.theme) ? prefs.theme : 'auto';
    colorScheme = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (colorScheme?.addEventListener) on(colorScheme, 'change', applyTheme);
    poolCategory = ['plot', 'emotion', 'nsfw', 'all'].indexOf(prefs.poolCategory) >= 0 ? prefs.poolCategory : 'plot';

    relayUI = createRelayUI({
        $, t, panel, on, app, msg, act, click, dirty, inputRevision, recordEdit, value, saveFields, keyOf,
        getSnap: () => snap, setSnap: r => { snap = r; }, render,
        getCurrentChat: () => currentChat,
        isPending: () => pending > 0,
        isDisposed: () => disposed,
    });

    tavernUI = createTavernUI({ panel, app, on, msg, refresh });
    replyUI = createReplyUI({ $, on, app, msg, saveFields, recordEdit, dirty, prefs, remember });
    chatUI = createChatUI({ $, on, app, msg, saveFields, recordEdit, getChat: () => currentChat });
    bind();
    addEntry();
    localize();
    applyBallHidden(prefs.ballHidden === true);
    const hv = $('dr-head-v');
    if (hv && app()) hv.textContent = 'v' + app().version;

    window.__baobaodaiPanelDispose = () => {
        replyUI.close(); chatUI.close();
        closeResetDialog();
        closeRealignDialog();
        disposed = true; clearInterval(poll); tavernUI.dispose();
        cleanups.forEach(f => { try { f(); } catch (_) {} });
        cleanups = [];
    };

    refresh();
    if (!app()) {
        poll = setInterval(() => {
            if (disposed || app() || ++pollCount >= 40) { clearInterval(poll); if (!disposed) refresh(); }
        }, 250);
    }
}
