// Render the formatting used in private replies without interpreting model text as HTML.
function inline(node, text) {
    let pos = 0;
    const marks = /\*\*([^*]+?)\*\*|__([^_]+?)__|`([^`\n]+)`|\*([^*\n]+?)\*/g;
    for (const m of text.matchAll(marks)) {
        node.append(document.createTextNode(text.slice(pos, m.index)));
        const el = document.createElement(m[3] ? 'code' : m[4] ? 'em' : 'strong');
        el.textContent = m[1] || m[2] || m[3] || m[4];
        node.append(el); pos = m.index + m[0].length;
    }
    node.append(document.createTextNode(text.slice(pos)));
}

export function formatReply(text) {
    const body = document.createElement('div');
    body.className = 'dr-chat-prose';
    let para = [], list = null, code = null;
    function flush() {
        if (!para.length) return;
        const p = document.createElement('p'); inline(p, para.join('\n')); body.append(p); para = [];
    }
    for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) {
        if (/^\s*```/.test(line)) {
            flush(); list = null;
            if (code) code = null;
            else { code = document.createElement('pre'); body.append(code); }
            continue;
        }
        if (code) { code.append(document.createTextNode((code.childNodes.length ? '\n' : '') + line)); continue; }
        const item = line.match(/^\s*(?:([-*+])|(\d+)[.)、])\s+(.+)/);
        if (item) {
            flush();
            const tag = item[1] ? 'ul' : 'ol';
            if (!list || list.localName !== tag) {
                list = document.createElement(tag);
                if (tag === 'ol') list.start = Number(item[2]);
                body.append(list);
            }
            const li = document.createElement('li'); inline(li, item[3]); list.append(li); continue;
        }
        list = null;
        const heading = line.match(/^#{1,6}\s+(.+)/), quote = line.match(/^>\s?(.*)/);
        if (heading || quote) {
            flush(); const block = document.createElement(heading ? 'h4' : 'blockquote');
            inline(block, (heading || quote)[1]); body.append(block);
        } else if (line.trim()) para.push(line);
        else flush();
    }
    flush(); return body;
}
