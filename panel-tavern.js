import { tavernChoices, tavernConnection } from './tavern-models.js';

export function createTavernUI({ panel, app, on, msg, refresh }) {
    const sections = [];
    for (const [kind, selector] of [
        ['chime', '[data-foldbody="eyeapi"]'], ['rain', '[data-foldbody="rainapi"]'],
        ['coord', '[data-foldbody="coordapi"]'], ['chat', '#dr-chat-settings'],
    ]) {
        const host = panel.querySelector(selector);
        const manual = document.createElement('div');
        manual.append(...host.childNodes);
        const label = document.createElement('label'), title = document.createElement('span');
        label.className = 'dr-field dr-model-source'; title.textContent = '模型来源';
        const select = document.createElement('select'); select.id = 'dr-' + kind + '-source';
        label.append(title, select);
        const status = document.createElement('div'); status.id = select.id + '-status'; status.className = 'dr-msg'; status.setAttribute('role', 'status');
        host.append(label, status, manual);
        let saved = '', signature = '', saving = false, expanded = false;
        function update(choices, key) {
            const sig = JSON.stringify([choices, key]);
            if (sig === signature) return;
            signature = sig; saved = key;
            const local = new window.Option('使用插件连接设置', '');
            const groups = new Map();
            for (const choice of choices) {
                if (!groups.has(choice.group)) {
                    const group = document.createElement('optgroup'); group.label = choice.group; groups.set(choice.group, group);
                }
                groups.get(choice.group).append(new window.Option(choice.name, choice.key));
            }
            select.replaceChildren(local, ...groups.values());
            if (key && !choices.some(c => c.key === key)) select.append(new window.Option('已选酒馆连接不可用 · 请重新选择', key));
            select.value = key; manual.hidden = !!key;
        }
        const openList = () => {
            if (saving) return;
            expanded = true;
            update(tavernChoices(), saved);
        };
        on(select, 'focus', openList);
        on(select, 'pointerdown', openList);
        on(select, 'blur', () => { expanded = false; });
        on(select, 'change', async () => {
            if (saving) return;
            const key = select.value;
            saving = true; select.disabled = true; msg(status.id, '');
            try {
                await app().bindTavern(kind, key);
                saved = key; msg(status.id, '模型来源已保存', 'ok');
            } catch (e) { msg(status.id, e.message, 'err'); }
            finally {
                saving = false; select.disabled = false; signature = '';
                if (expanded) update(tavernChoices(), saved);
                await refresh();
            }
        });
        sections.push((choices, c) => {
            if (saving || expanded) return;
            const key = c.tavernBindings?.[kind] || '';
            const selected = choices.filter(choice => choice.key === key);
            if (!selected.length && key.startsWith('model:')) {
                const conn = tavernConnection(key);
                if (conn.available) selected.push({ key, name: conn.model, group: '当前连接的模型' });
            }
            update(selected, key);
        });
    }
    return { render(c) {
        // A provider can publish thousands of IDs. Only the opened picker needs the full list.
        const choices = tavernChoices(false);
        sections.forEach(update => update(choices, c));
    } };
}
