export function createChatUI({ $, on, app, msg, saveFields, getChat, recordEdit }) {
    const dialog = $('dr-chat-dialog'), input = $('dr-chat-input'), log = $('dr-chat-log');
    let sending = null, modelRequest = 0, drawn = '', context = null;

    function bubble(who, text, receipt) {
        const row = document.createElement('p'), label = document.createElement('small');
        label.textContent = who === 'user' ? '你' : '小叮当';
        row.dataset.speaker = who;
        row.append(label, document.createTextNode(text));
        if (receipt) { const result = document.createElement('small'); result.className = 'dr-chat-receipt'; result.textContent = receipt; row.append(result); }
        return row;
    }

    function close() { if (dialog.open) dialog.close(); }

    function render(r) {
        if (context !== r.chatId) {
            close(); input.value = ''; sending = null; drawn = ''; context = r.chatId;
            msg('dr-chat-status', ''); msg('dr-chat-config-msg', '');
            modelRequest++; $('dr-chat-model-list').replaceChildren(); $('dr-chat-model-list').hidden = true;
        }
        $('dr-chat-open').disabled = !r.chatId;
        $('dr-chat-model-name').textContent = (r.cfg.chatUseCoord ? (r.cfg.coordUseEye ? r.cfg.eyeModel : r.cfg.coordModel) : r.cfg.chatModel) || '待选择聊天模型';
        $('dr-chat-connection').hidden = $('dr-chat-reuse').checked;
        $('dr-chat-send').disabled = !r.cfg.coordEnabled || !r.chatId || !!sending;
        if (!dialog.open) return;
        const turns = r.state.dingTurns || [], sig = JSON.stringify([turns, sending?.text]);
        $('dr-chat-empty').hidden = turns.length > 0 || !!sending;
        if (sig !== drawn) {
            drawn = sig;
            const rows = [];
            for (const t of turns) rows.push(bubble('user', t.user), bubble('assistant', t.assistant, t.receipt));
            if (sending && turns.length === sending.priorCount) rows.push(bubble('user', sending.text));
            log.replaceChildren(...rows);
            log.scrollTop = log.scrollHeight;
        }
        if (!r.cfg.coordEnabled) msg('dr-chat-status', '请先启用场外小叮当', 'warn');
    }

    on($('dr-chat-open'), 'click', () => {
        if (!getChat() || dialog.open) return;
        dialog.showModal(); drawn = '';
        render(app().snapshot()); input.focus();
    });
    on($('dr-chat-close'), 'click', close);
    on($('dr-chat-reuse'), 'change', () => { $('dr-chat-connection').hidden = $('dr-chat-reuse').checked; });
    on($('dr-chat-url'), 'input', () => {
        modelRequest++; $('dr-chat-model-list').replaceChildren(); $('dr-chat-model-list').hidden = true;
        if ($('dr-chat-key').value === app().snapshot().cfg.chatApiKey) {
            $('dr-chat-key').value = ''; recordEdit($('dr-chat-key'));
        }
    });
    on($('dr-chat-key'), 'input', () => { modelRequest++; $('dr-chat-model-list').replaceChildren(); $('dr-chat-model-list').hidden = true; });
    on($('dr-chat-settings-save'), 'click', async () => {
        try {
            await saveFields(app(), '#dr-chat-settings [data-config]');
            msg('dr-chat-config-msg', '聊天模型已保存', 'ok');
        } catch (e) { msg('dr-chat-config-msg', e.message, 'err'); }
    });
    on($('dr-chat-model-list'), 'change', () => {
        if (!$('dr-chat-model-list').value) return;
        $('dr-chat-model').value = $('dr-chat-model-list').value; recordEdit($('dr-chat-model'));
    });
    on($('dr-chat-models'), 'click', async () => {
        const request = ++modelRequest, url = $('dr-chat-url').value.trim(), key = $('dr-chat-key').value.trim();
        msg('dr-chat-config-msg', '正在读取可用模型…');
        try {
            const { models } = await app().listModels('chat', { relayDraft: { url, key } });
            if (request !== modelRequest) return;
            const menu = $('dr-chat-model-list'), first = document.createElement('option');
            first.value = ''; first.textContent = '选择聊天模型';
            menu.replaceChildren(first, ...models.map(id => {
                const item = document.createElement('option'); item.value = item.textContent = id; return item;
            }));
            menu.value = models.includes($('dr-chat-model').value) ? $('dr-chat-model').value : '';
            menu.hidden = false;
            msg('dr-chat-config-msg', '已载入 ' + models.length + ' 个模型');
        } catch (e) { if (request === modelRequest) msg('dr-chat-config-msg', e.message, 'err'); }
    });
    on($('dr-chat-form'), 'submit', async e => {
        e.preventDefault();
        if (sending || !input.value.trim() || !getChat()) return;
        const request = { chatId: getChat(), text: input.value.trim(), priorCount: app().snapshot().state.dingTurns?.length || 0 };
        sending = request; input.value = '';
        render(app().snapshot()); msg('dr-chat-status', '小叮当正在回复…');
        try {
            await app().sendDingChat(request.text, request.chatId);
            if (sending === request) msg('dr-chat-status', '');
        } catch (error) {
            if (sending === request) {
                input.value = input.value ? request.text + '\n' + input.value : request.text;
                msg('dr-chat-status', error.message || String(error), 'err');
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
