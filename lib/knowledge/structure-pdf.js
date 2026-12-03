import { normalizeBlockText } from './structure.js';

function pageLines(items) {
    const lines = [];
    let text = '';
    let height = 0;
    let y;
    let fragments = [];
    const flush = () => {
        if (text.trim()) lines.push({ text: text.trim(), raw: text, height, y, fragments });
        text = '';
        height = 0;
        y = undefined;
        fragments = [];
    };
    for (const item of items) {
        if (typeof item.str !== 'string') continue;
        const [, rotation, c, d, x, currentY] = item.transform ?? [];
        const size = Math.hypot(c, d) || item.height || 0;
        // Some producers omit hasEOL, or report it between cells on the same baseline.
        if (text && Number.isFinite(y) && Number.isFinite(currentY) && Math.abs(currentY - y) > Math.max(3, size * 0.5)) flush();
        else if (item.hasEOL && !Number.isFinite(currentY)) flush();
        if (item.str.trim()) {
            const last = fragments.at(-1);
            if (last && Number.isFinite(x) && x < last.x - 1) flush(); // source moved to a new column or a rotated run
            y ??= currentY;
            height = Math.max(height, size);
            if (Number.isFinite(x) && Number.isFinite(item.width) && !rotation && item.dir !== 'rtl') fragments.push({ x, end: x + item.width, start: text.length });
            else fragments = [];
        }
        text += item.str;
    }
    flush();
    return lines;
}

// A table is claimed only for consecutive baselines with repeated left edges
// AND conspicuous inter-cell gaps. Body strings remain intact if this fails.
function alignedTableRows(lines, bodySize) {
    const rows = new Map();
    const candidate = (line) => {
        const { fragments, raw } = line;
        if (fragments.length < 2 || fragments[0].start !== raw.search(/\S/u) || !line.height) return;
        const starts = [fragments[0]];
        for (let i = 1; i < fragments.length; i++) {
            if (fragments[i].x - fragments[i - 1].end >= Math.max(15, line.height * 1.8)) starts.push(fragments[i]);
        }
        if (starts.length < 2 || starts.length > 12) return;
        const cells = starts.map(({ start }, i) => raw.slice(start, starts[i + 1]?.start).trim());
        if (cells.some((cell) => !cell || cell.length > 80)) return;
        return { starts, cells, y: line.y };
    };
    const matches = (prior, current, origin) => current && prior.starts.length === current.starts.length &&
        current.starts.every(({ x }, i) => Math.abs(x - origin.starts[i].x) <= 3) &&
        prior.y > current.y && prior.y - current.y <= Math.max(30, bodySize * 2.8);
    for (let i = 0; i < lines.length; i++) {
        const first = candidate(lines[i]);
        if (!first) continue;
        const set = [first];
        for (let j = i + 1; j < lines.length; j++) {
            const next = candidate(lines[j]);
            if (!matches(set.at(-1), next, first)) break;
            set.push(next);
        }
        // A two-column pattern may be body text or a form; require three rows
        // with at least one digit-bearing cell before calling it a table.
        if (set.length >= 3 && (first.starts.length >= 3 || set.some((row) => row.cells.some((cell) => /\d/.test(cell))))) {
            for (let j = 0; j < set.length; j++) rows.set(lines[i + j], set[j].cells);
            i += set.length - 1;
        }
    }
    return rows;
}

function outlineKey(text) {
    return text.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

async function outlineByPage(proxy) {
    const byPage = new Map();
    const walk = async (items, level) => {
        if (!Array.isArray(items) || level > 9) return;
        for (const entry of items) {
            if (entry.dest && typeof entry.title === 'string') {
                try {
                    const target = typeof entry.dest === 'string' ? await proxy.getDestination(entry.dest) : entry.dest;
                    const ref = target?.[0];
                    const index = Number.isSafeInteger(ref) ? ref : ref ? await proxy.getPageIndex(ref) : -1;
                    const page = index + 1;
                    if (page >= 1 && page <= proxy.numPages) {
                        if (!byPage.has(page)) byPage.set(page, new Map());
                        byPage.get(page).set(outlineKey(entry.title), level);
                    }
                } catch { /* A broken bookmark must not prevent page extraction. */ }
            }
            await walk(entry.items, level + 1);
        }
    };
    try { await walk(await proxy.getOutline(), 1); } catch { /* Bookmarks are optional. */ }
    return byPage;
}

function dominantHeight(lines) {
    const counts = new Map();
    for (const line of lines) {
        if (!line.height) continue;
        const size = Math.round(line.height * 2) / 2;
        counts.set(size, (counts.get(size) ?? 0) + Array.from(line.text).length);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0;
}

/** Collect local PDF text once with page metadata. Use real bookmarks where their
 * title matches the text layer; only otherwise allow a conservative typography fallback. */
export async function parsePdfStructure(proxy) {
    const outline = await outlineByPage(proxy);
    const pages = [];
    const text = [];
    for (let page = 1; page <= proxy.numPages; page++) {
        const content = await (await proxy.getPage(page)).getTextContent();
        const lines = pageLines(content.items);
        const pageOutline = outline.get(page);
        const bodySize = dominantHeight(lines);
        const alignedRows = alignedTableRows(lines, bodySize);
        const blocks = [];
        let paragraph = [];
        let previous;
        const flush = () => {
            if (paragraph.length) blocks.push({ kind: 'paragraph', page, text: paragraph.map((line) => line.text).join('\n') });
            paragraph = [];
        };
        for (const line of lines) {
            const bookmark = pageOutline?.get(outlineKey(line.text));
            const cells = alignedRows.get(line) ?? (line.text.includes('\t') ? line.text.split('\t').map(normalizeBlockText) : undefined);
            const candidate = !cells && !outline.size && lines.length >= 3 && bodySize > 0 && line.height >= bodySize * 1.35 && line.text.length <= 110 && !/[。！？.!?]$/.test(line.text) && /\p{L}/u.test(line.text);
            if (bookmark || candidate) {
                flush();
                blocks.push({ kind: 'heading', page, level: bookmark ?? (line.height >= bodySize * 1.65 ? 1 : 2), text: line.text });
            } else if (cells) {
                flush();
                blocks.push({ kind: 'table', page, text: cells.join('\t'), cells });
            } else {
                if (previous && bodySize > 0 && Math.abs(previous.y - line.y) > bodySize * 2) flush();
                paragraph.push(line);
            }
            previous = line;
        }
        flush();
        pages.push(blocks);
        text.push(lines.map((line) => alignedRows.get(line)?.join('\t') ?? line.text).join('\n'));
    }
    return { totalPages: proxy.numPages, text, pages };
}
