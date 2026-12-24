import { bindConnection } from './panel-connection.js';
import { apiConfig, isOn } from './config.js';
import { formatReply } from './chat-format.js';

export function createChatUI({ $, on, app, msg, saveFields, getChat, recordEdit }) {
    const dialog = $('dr-chat-dialog'), input = $('dr-chat-input'), log = $('dr-chat-log');
    const connection = bindConnection('chat', { $, on, app, msg, saveFields, recordEdit });
    let sending = null, drawn = '', context = null;

    function bubble(who, text, receipt) {
        const row = document.createElement('article'), label = document.createElement('small');
        label.textContent = who === 'user' ? '你' : '弹幕叽';
        row.dataset.speaker = who;
        label.className = 'dr-chat-speaker';
        row.append(label);
        if (who === 'assistant') row.append(formatReply(text));
        else { const message = document.createElement('p'); message.textContent = text; row.append(message); }
        if (receipt) { const result = document.createElement('small'); result.className = 'dr-chat-receipt'; result.textContent = receipt; row.append(result); }
        return row;
    }

    const settings = $('dr-chat-settings'), toggle = $('dr-chat-settings-toggle');
    function showSettings(show) { settings.hidden = !show; toggle.setAttribute('aria-expanded', String(show)); }
    on(toggle, 'click', () => showSettings(settings.hidden));
    const panel = $('dr-panel');
    function fitDialog() {
        if (!dialog.open) return;
        const rect = panel.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const viewport = window.visualViewport;
        const x = viewport?.offsetLeft || 0, y = viewport?.offsetTop || 0;
        const width = Math.min(rect.width, (viewport?.width || window.innerWidth) - 8);
        const height = Math.min(rect.height, (viewport?.height || window.innerHeight) - 8);
        const left = Math.max(x + 4, Math.min(rect.left, x + (viewport?.width || window.innerWidth) - width - 4));
        const top = Math.max(y + 4, Math.min(rect.top, y + (viewport?.height || window.innerHeight) - height - 4));
        for (const [name, value] of Object.entries({ left, top, width, height })) {
            dialog.style.setProperty('--dr-chat-' + name, value + 'px');
        }
    }
    const observer = window.ResizeObserver && new window.ResizeObserver(fitDialog);
    on(window, 'resize', fitDialog);
    if (window.visualViewport) {
        on(window.visualViewport, 'resize', fitDialog);
        on(window.visualViewport, 'scroll', fitDialog);
    }
    on(dialog, 'close', () => { observer?.disconnect(); showSettings(false); });
    function close() { observer?.disconnect(); if (dialog.open) dialog.close(); showSettings(false); }

    function resizeInput() {
        input.style.height = 'auto';
        input.style.height = Math.min(105, Math.max(32, input.scrollHeight)) + 'px';
    }
    on(input, 'input', resizeInput);
    let shownTurns = -1;
    function render(r) {
        const key = JSON.stringify([r.cardKey, r.chatId]);
        if (context !== key) {
            if (!r.chatId) close();
            input.value = ''; sending = null; drawn = ''; context = key;
            msg('dr-chat-status', ''); connection.reset();
        }
        $('dr-chat-open').disabled = !r.chatId;
        $('dr-chat-model-name').textContent = apiConfig('chat', r.cfg).model || '待选择聊天模型';
        connection.render();
        $('dr-chat-send').disabled = !isOn('coord', r.cfg) || !r.chatId || !!sending;
        if (!dialog.open) return;
        const turns = r.records.dingTurns || [], sig = JSON.stringify([turns, sending?.text]);
        $('dr-chat-empty').hidden = turns.length > 0 || !!sending;
        if (sig !== drawn) {
            const opening = drawn === '';
            const follow = opening || log.scrollHeight - log.clientHeight - log.scrollTop < 96;
            const previousTop = log.scrollTop;
            drawn = sig;
            const rows = [];
            for (const t of turns) rows.push(bubble('user', t.user), bubble('assistant', t.assistant, t.receipt));
            if (sending && turns.length === sending.priorCount) rows.push(bubble('user', sending.text));
            log.replaceChildren(...rows);
            if (follow && !opening && turns.length > shownTurns && log.lastElementChild?.dataset.speaker === 'assistant') {
                // A long new reply should open at its first line.
                const top = log.lastElementChild.getBoundingClientRect().top - log.getBoundingClientRect().top + log.scrollTop;
                log.scrollTop = Math.min(log.scrollHeight - log.clientHeight, top - 10);
            } else log.scrollTop = (follow || (sending && turns.length === sending.priorCount)) ? log.scrollHeight : previousTop;
            shownTurns = turns.length;
        }
        const paused = !isOn('coord', r.cfg);
        $('dr-chat-paused').hidden = !paused;
        if (paused) $('dr-chat-paused').textContent = (isOn(null, r.cfg) ? '弹幕叽已关闭' : '总开关已关闭') + '，可以回看聊天记录。';
    }

    on($('dr-chat-open'), 'click', () => {
        if (!getChat() || dialog.open) return;
        dialog.showModal(); fitDialog(); observer?.observe(panel); drawn = ''; resizeInput();
        render(app().snapshot());
        if (window.matchMedia?.('(pointer:fine)').matches) input.focus();
    });
    on($('dr-chat-close'), 'click', close);
    on($('dr-chat-form'), 'submit', async e => {
        e.preventDefault();
        if (sending || !input.value.trim() || !getChat() || !isOn('coord', app().snapshot().cfg)) return;
        const request = { chatId: getChat(), text: input.value.trim(), priorCount: app().snapshot().records.dingTurns?.length || 0 };
        sending = request; input.value = ''; resizeInput();
        render(app().snapshot()); msg('dr-chat-status', '弹幕叽正在回复…');
        try {
            await app().sendDingChat(request.text, request.chatId);
            if (sending === request) msg('dr-chat-status', '');
        } catch (error) {
            if (sending === request) {
                input.value = input.value ? request.text + '\n' + input.value : request.text;
                resizeInput(); msg('dr-chat-status', error.message || String(error), 'err');
            }
        } finally {
            if (sending === request) { sending = null; render(app().snapshot()); }
        }
    });
    on(input, 'keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault(); $('dr-chat-form').requestSubmit();
        }
    });
    return { render, close };
}
