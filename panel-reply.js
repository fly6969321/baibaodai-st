import { apiConfig, config, configured, isOn } from './config.js';
import { streamStatus, toast } from './host.js';
import { bindConnection } from './panel-connection.js';
import { replyIsCurrent, replyModelIssue, replyOwner } from './reply.js';

export function createReplyUI({ $, on, app, msg, saveFields, recordEdit, dirty, prefs, remember }) {
    const connection = bindConnection('reply', { $, on, app, msg, saveFields, recordEdit });
    const dialog = $('dr-reply-dialog'), intent = $('dr-reply-intent'), list = $('dr-reply-list');
    const native = $('dr-reply-native');
    const toggle = $('dr-reply-settings-toggle'), settings = $('dr-reply-settings');
    const generate = $('dr-reply-generate'), promptBox = $('dr-reply-prompt-box');
    const status = (text, kind) => msg('dr-reply-status', text, kind);
    let owner = '', pending = null, batch = null;
    let count = [1, 2, 3, 4, 5].includes(prefs.replyCount) ? prefs.replyCount : 3;

    const counts = [1, 2, 3, 4, 5].map(n => {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = n;
        button.setAttribute('aria-label', n + ' 条');
        on(button, 'click', () => {
            count = prefs.replyCount = n; remember(); controls();
        });
        $('dr-reply-count').append(button);
        return button;
    });
    function controls() {
        counts.forEach((b, i) => {
            b.disabled = !!pending;
            b.setAttribute('aria-pressed', String(i + 1 === count));
        });
        intent.disabled = toggle.disabled = !!pending;
        promptBox.hidden = !!pending;
        generate.textContent = pending ? '停止生成' : batch ? '换一批' : '生成回复';
        for (const button of list.children) button.disabled = !!pending;
    }

    function showSettings(show) {
        settings.hidden = !show;
        toggle.setAttribute('aria-expanded', String(show));
        $('dr-reply-scroll').scrollTop = 0;
    }
    function abort() {
        const request = pending;
        pending = null;
        request?.abort();
    }
    function close() {
        abort();
        owner = ''; batch = null; intent.value = '';
        list.replaceChildren(); status(''); showSettings(false);
        promptBox.open = false; connection.reset();
        if (dialog.open) dialog.close();
    }
    function render(r) {
        $('dr-reply-open').disabled = !r.chatId;
        native.setAttribute('aria-checked', String(r.cfg.replyNative));
        connection.render();
        if (!dialog.open) return;
        if (owner !== replyOwner()) { close(); return; }
        const conn = apiConfig('reply', r.cfg);
        const source = r.cfg.tavernBindings?.reply ? '酒馆站点' : r.cfg.replyUseChat ? '沿用聊天' : '独立接口';
        const label = configured(conn) ? source + ' · ' + conn.model : '选择帮答模型';
        $('dr-reply-model-name').textContent = toggle.title = label;
        const issue = !isOn('coord', r.cfg) ? '请先开启咕叽扭蛋和弹幕叽。' : replyModelIssue(conn);
        msg('dr-reply-issue', issue, 'warn');
        generate.disabled = !!issue && !pending;
        if (batch && !replyIsCurrent(batch)) {
            batch = null; list.replaceChildren();
            status('剧情已变化，请重新生成。', 'warn');
        }
        controls();
    }

    function fit() {
        const v = window.visualViewport;
        if (!v || !dialog.open) return;
        dialog.style.setProperty('--reply-y', v.offsetTop + v.height / 2 + 'px');
        dialog.style.setProperty('--reply-height', Math.max(100, v.height - 24) + 'px');
    }
    if (window.visualViewport) {
        on(window.visualViewport, 'resize', fit);
        on(window.visualViewport, 'scroll', fit);
    }
    function open() {
        if (dialog.open) return;
        owner = replyOwner();
        if (!owner) { toast('info', '请先打开角色聊天。'); return; }
        dialog.showModal(); fit();
        const r = app().snapshot();
        render(r);
        showSettings(isOn('coord', r.cfg) && !!replyModelIssue(apiConfig('reply', r.cfg)));
    }
    function fillDraft(index) {
        if (!batch || !batch.replies[index] || pending) return;
        if (!replyIsCurrent(batch)) { render(app().snapshot()); return; }
        const field = $('send_textarea');
        if (!field || field.disabled || field.readOnly || streamStatus()?.finished === false) {
            status('酒馆输入框暂时不可用，请稍后再点选。', 'warn'); return;
        }
        const draft = field.value;
        const value = draft + (draft && !draft.endsWith('\n') ? '\n' : '') + batch.replies[index];
        if (field.maxLength >= 0 && value.length > field.maxLength) {
            status('超出输入框字数限制，已保留原草稿。', 'warn'); return;
        }
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        close(); $('dr-panel').classList.remove('show');
        field.focus(); field.setSelectionRange(value.length, value.length);
    }
    function showReplies(result, requested) {
        batch = result;
        list.replaceChildren(...result.replies.map((text, i) => {
            const row = document.createElement('button'), number = document.createElement('span');
            const body = document.createElement('span');
            row.type = 'button'; row.dataset.index = i;
            number.textContent = i + 1; body.textContent = text;
            row.append(number, body); return row;
        }));
        const prefix = result.replies.length < requested ? '收到 ' + result.replies.length + ' 条。' : '';
        status(prefix + ($('send_textarea')?.value ? '点选后追加到原草稿，不会自动发送。' : '点选填入酒馆输入框，不会自动发送。'));
    }

    on(native, 'click', async () => {
        native.disabled = true;
        try {
            await app().saveCfg({ replyNative: !config.replyNative });
            msg('dr-msg3', '');
        } catch (e) { msg('dr-msg3', e.message, 'err'); }
        finally { native.disabled = false; }
    });
    // Catch the two native UI clicks before the host calls Generate. Leave
    // slash commands, other generation types and the host's settings intact.
    on(document, 'click', e => {
        const button = e.target.closest?.('#option_impersonate, #mes_impersonate');
        if (!button || !config.replyNative || !isOn('coord') || e.defaultPrevented) return;
        e.preventDefault(); e.stopImmediatePropagation();
        if (button.id === 'option_impersonate' && $('options')?.getClientRects().length) $('options_button')?.click();
        open();
    }, true);
    on($('dr-reply-open'), 'click', open);
    on($('dr-reply-close'), 'click', close);
    on(dialog, 'cancel', e => { e.preventDefault(); close(); });
    on(dialog, 'close', () => { if (!dialog.open && owner) close(); });
    on(toggle, 'click', () => showSettings(settings.hidden));
    on(list, 'click', e => {
        const button = e.target.closest('button[data-index]');
        if (button && list.contains(button)) fillDraft(Number(button.dataset.index));
    });
    on(generate, 'click', async () => {
        if (pending) { abort(); controls(); status('已停止生成。'); return; }
        if (owner !== replyOwner()) { close(); return; }
        if (dirty.has('replyPrompt')) {
            promptBox.open = true; status('请先保存帮答提示词。', 'warn'); return;
        }
        if (!app().snapshot().cfg.tavernBindings?.reply &&
            Array.from(settings.querySelectorAll('[data-config]')).some(el => dirty.has(el.dataset.config))) {
            showSettings(true); status('请先保存帮答模型。', 'warn'); return;
        }
        const request = new AbortController();
        pending = request;
        showSettings(false); promptBox.open = false; controls(); status('弹幕叽正在想怎么接话…');
        try {
            const result = await app().suggestReplies({ count, intent: intent.value, previous: batch, signal: request.signal }, owner);
            if (pending === request && dialog.open && replyIsCurrent(result)) showReplies(result, count);
        } catch (e) {
            if (pending === request) status(e.message || String(e), 'err');
        } finally {
            if (pending === request) { pending = null; render(app().snapshot()); }
        }
    });
    return { open, close, render };
}
