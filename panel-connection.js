// Both dialogs offer independent OpenAI-compatible connections. Their fields,
// pending model lookups and saved credentials stay scoped to the chosen kind.
export function bindConnection(kind, { $, on, app, msg, saveFields, recordEdit }) {
    const prefix = 'dr-' + kind + '-';
    const el = name => $(prefix + name);
    const menu = el('model-list'), field = el('model');
    const label = kind === 'reply' ? '帮答模型' : '聊天模型';
    const status = prefix + 'config-msg';
    let request = 0;

    function reset() {
        request++; menu.replaceChildren(); menu.hidden = true;
        msg(status, '');
    }
    function render() { el('connection').hidden = el('reuse').checked; }
    on(el('reuse'), 'change', render);
    on(el('url'), 'input', () => {
        reset();
        if (el('key').value === app().snapshot().cfg[kind + 'ApiKey']) {
            el('key').value = ''; recordEdit(el('key'));
        }
    });
    on(el('key'), 'input', reset);
    on(el('settings-save'), 'click', async () => {
        try {
            await saveFields(app(), '#' + prefix + 'settings [data-config]');
            msg(status, label + '已保存', 'ok');
        } catch (e) { msg(status, e.message, 'err'); }
    });
    on(menu, 'change', () => {
        if (!menu.value) return;
        field.value = menu.value; recordEdit(field);
    });
    on(el('models'), 'click', async () => {
        const id = ++request, url = el('url').value.trim(), key = el('key').value.trim();
        msg(status, '正在读取可用模型…');
        try {
            const { models } = await app().listModels(kind, { relayDraft: { url, key } });
            if (id !== request) return;
            menu.replaceChildren(new window.Option('选择' + label, ''), ...models.map(model => new window.Option(model, model)));
            menu.value = models.includes(field.value) ? field.value : '';
            menu.hidden = false;
            msg(status, '已载入 ' + models.length + ' 个模型');
        } catch (e) { if (id === request) msg(status, e.message, 'err'); }
    });
    return { render, reset };
}
