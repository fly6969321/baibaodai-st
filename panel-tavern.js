import { bindingParts, bindModel, hostModelOptions, siteIdentity, tavernConnection, tavernSites } from './tavern-models.js';
import { listModels } from './relay.js';

export function createTavernUI({ panel, app, on, msg, refresh }) {
    const sections = [];
    for (const [kind, selector] of [
        ['chime', '[data-foldbody="eyeapi"]'], ['rain', '[data-foldbody="rainapi"]'],
        ['coord', '[data-foldbody="coordapi"]'], ['chat', '#dr-chat-settings'], ['reply', '#dr-reply-settings'],
    ]) {
        const host = panel.querySelector(selector), local = document.createElement('div');
        local.append(...host.childNodes);
        const box = document.createElement('div');
        box.className = 'dr-model-source';
        box.innerHTML = `<label class="dr-field"><span>API 站点</span><select></select></label>
            <div class="dr-tavern-model" hidden>
                <input type="search" aria-label="筛选模型" placeholder="筛选模型" hidden>
                <label class="dr-field"><span>此处使用的模型</span><select></select></label>
                <div class="dr-row"><button type="button" class="dr-btn sm">拉取模型</button><button type="button" class="dr-btn sm">手填模型 ID</button></div>
                <div class="dr-row" hidden><input type="text" aria-label="模型 ID" placeholder="模型 ID" maxlength="256" autocomplete="off"><button type="button" class="dr-btn sm">保存模型</button></div>
            </div><div class="dr-msg" role="status"></div>`;
        host.append(box, local);
        const [site, model] = box.querySelectorAll('select');
        const [fetchButton, editButton, saveButton] = box.querySelectorAll('button');
        const controls = box.querySelector('.dr-tavern-model'), [filter, input] = box.querySelectorAll('input'), editor = input.parentElement;
        const prefix = 'dr-' + kind + '-';
        site.id = prefix + 'source'; model.id = prefix + 'tavern-model'; fetchButton.id = prefix + 'tavern-fetch';
        const status = site.id + '-status'; box.querySelector('[role=status]').id = status;

        let saved = '', identity = '', models = [], request = null, saving = false, loadedOptions = false;
        let sitesSig = '', modelSig = '';
        function render(choices, key) {
            if (saving) return;
            const selection = bindingParts(key);
            const nextId = selection.site ? siteIdentity(selection.site) : '';
            if (identity !== nextId) {
                request?.abort(); request = null; models = []; loadedOptions = false; filter.value = ''; editor.hidden = true;
                modelSig = ''; identity = nextId; msg(status, '');
            }
            saved = key;
            const sig = JSON.stringify([choices, selection.site]);
            if (sig !== sitesSig) {
                sitesSig = sig;
                const opts = choices.map(c => new window.Option(c.name, c.key));
                if (selection.site && !choices.some(c => c.key === selection.site)) opts.push(new window.Option('已选酒馆站点不可用', selection.site));
                site.replaceChildren(new window.Option('使用插件连接设置', ''), ...opts);
            }
            site.value = selection.site; local.hidden = !!selection.site; controls.hidden = !selection.site;
            if (!selection.site) return;
            const connection = tavernConnection(selection.site);
            const defaultModel = connection.defaultModel;
            filter.hidden = models.length < 15;
            const query = filter.hidden ? '' : filter.value.trim().toLowerCase();
            const nextSig = JSON.stringify([selection.model, defaultModel, query]);
            if (nextSig !== modelSig) {
                modelSig = nextSig;
                const matches = query ? models.filter(id => id.toLowerCase().includes(query)) : models;
                const ids = new Set([selection.model, defaultModel, ...matches].filter(Boolean));
                model.replaceChildren(new window.Option('使用站点默认模型' + (defaultModel ? ' · ' + defaultModel : ''), ''),
                    ...Array.from(ids, id => new window.Option(id, id)));
            }
            model.value = selection.model;
            model.disabled = editButton.disabled = !connection.available;
            fetchButton.disabled = !connection.available || !!request;
        }

        async function save(key) {
            if (saving) return;
            saving = true; site.disabled = model.disabled = saveButton.disabled = editButton.disabled = fetchButton.disabled = true;
            let error;
            try { await app().bindTavern(kind, key); editor.hidden = true; }
            catch (e) { error = e; }
            finally {
                saving = false; site.disabled = saveButton.disabled = false;
                await refresh();
                msg(status, error ? error.message : '已保存', error ? 'err' : 'ok');
            }
        }
        function saveModel(value) {
            try {
                if (identity !== siteIdentity(site.value)) throw Error('酒馆站点已变化，请重新拉取模型');
                return save(bindModel(site.value, value));
            } catch (e) { msg(status, e.message, 'err'); }
        }
        on(site, 'focus', () => render(tavernSites(), saved));
        on(site, 'change', () => { request?.abort(); request = null; return save(site.value); });
        on(filter, 'input', () => render(tavernSites(), saved));
        on(model, 'focus', () => {
            if (loadedOptions) return;
            models = hostModelOptions(site.value); loadedOptions = true; modelSig = '';
            render(tavernSites(), saved);
        });
        on(model, 'change', () => saveModel(model.value));
        on(editButton, 'click', () => {
            editor.hidden = !editor.hidden;
            if (!editor.hidden) { input.value = bindingParts(saved).model; input.focus(); }
        });
        on(saveButton, 'click', () => {
            if (!input.value.trim()) { msg(status, '请填写模型 ID', 'err'); return; }
            return saveModel(input.value);
        });
        on(input, 'keydown', event => { if (event.key === 'Enter') { event.preventDefault(); saveButton.click(); } });
        on(fetchButton, 'click', async () => {
            const origin = site.value, expected = siteIdentity(origin);
            request?.abort();
            const controller = new AbortController(); request = controller;
            fetchButton.disabled = true; msg(status, '正在拉取模型…');
            try {
                const { models: result } = await listModels({ tavern: origin }, controller.signal);
                if (request !== controller || siteIdentity(origin) !== expected) return;
                models = result; loadedOptions = true; filter.value = ''; modelSig = ''; msg(status, '已拉取 ' + result.length + ' 个模型', 'ok');
            } catch (e) {
                if (request === controller) msg(status, e.message, 'err');
            } finally {
                if (request === controller) { request = null; render(tavernSites(), saved); }
            }
        });
        sections.push({ kind, render, dispose() { request?.abort(); request = null; } });
    }
    return {
        render(c) {
            const choices = tavernSites();
            for (const section of sections) section.render(choices, c.tavernBindings?.[section.kind] || '');
        },
        dispose() { sections.forEach(section => section.dispose()); },
    };
}
