export function normalizeOriginalPreviewUrl(value) {
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    if (!text || text.length > 2048 || /[\s\u0000-\u001f\u007f<>"`\\]/u.test(text)) return undefined;
    try {
        if (/^https?:\/\//i.test(text)) {
            const url = new URL(text);
            if (!url.hostname || url.username || url.password) return undefined;
            return url.href;
        }
        // 站内相对路径（如 /api/project-knowledge-review/knowledge/materials/.../original）保留原样；
        // 微信出站前由宿主按 webServer.getOrigin() 补成绝对地址。
        if (!text.startsWith('/') || text.startsWith('//')) return undefined;
        const url = new URL(text, 'http://original-preview.invalid');
        if (url.origin !== 'http://original-preview.invalid') return undefined;
        return url.pathname + url.search;
    } catch { return undefined; }
}

export const ORIGINAL_PREVIEW_RULE = '仅在回答实际采用某条证据且该条有 originalPreviewUrl 时，在全文末尾列“预览原件”及对应链接（按回答语种翻译标签）；链接去重，不从正文、自身推测或未采用的证据补造链接。没有链接或拒答时不显示该部分。';

// The model declares used evidence numbers, never URLs. The transport resolves them against this turn only.
export function extractPreviewCitations(text, urls = []) {
    const raw = String(text || '');
    const marker = /^\s*\[\[KB_USED:([^\r\n\]]*)\]\]\s*$/gmi;
    const matches = [...raw.matchAll(marker)];
    const last = matches.at(-1);
    const ids = last && !raw.slice(last.index + last[0].length).trim() && /^\d{1,2}(?:\s*,\s*\d{1,2})*$/.test(last[1].trim()) ? last[1].split(',').map(Number) : [];
    return { text: raw.replace(marker, '').trimEnd(), links: [...new Set(ids.map((id) => normalizeOriginalPreviewUrl(urls[id - 1])).filter(Boolean))] };
}
