import type { RecipientReviewSignal } from '#/api/outreach-recipient-review';

// 仅保留正文排版与内嵌位图。不要改写或序列化原信的 CSS、链接和可执行内容。
const BODY_TAGS = new Set(
  'P BR DIV SPAN B STRONG I EM U S SMALL PRE CODE BLOCKQUOTE HR H1 H2 H3 H4 H5 H6 TABLE TBODY THEAD TFOOT TR TD TH UL OL LI IMG SUB SUP'.split(' '),
);

export function isolatedEmailDocument(html: string): string {
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const node of template.content.querySelectorAll(
    'style,script,iframe,object,embed,template,svg,math,textarea,title,noscript,xmp,plaintext,noembed,noframes',
  )) node.remove();

  // 从白名单重新创建节点，避免原始 HTML 的属性或注释进入二次解析。
  const clean = document.createElement('div');
  function copy(parent: HTMLElement, source: Node) {
    for (const node of source.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        parent.append(node.textContent ?? '');
      } else if (node instanceof Element && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
        if (!BODY_TAGS.has(node.tagName)) {
          copy(parent, node);
          continue;
        }
        const next = document.createElement(node.tagName);
        if (node.tagName === 'IMG') {
          const src = node.getAttribute('src') ?? '';
          if (!/^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/]+=*$/i.test(src)) continue;
          next.setAttribute('src', src);
        }
        parent.append(next);
        copy(next, node);
      }
    }
  }
  copy(clean, template.content);
  const csp =
    "default-src 'none'; form-action 'none'; base-uri 'none'; img-src data:";
  return (
    '<!doctype html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="' +
    csp +
    '"></head><body>' +
    clean.innerHTML +
    '</body></html>'
  );
}

export interface ExcerptSegment {
  highlighted: boolean;
  text: string;
}

/**
 * 按服务端给出的信号字符偏移（signal.at）切分纯文本摘录，便于在长回复里定位命中句子。
 * 全程返回纯文本分段，不拼接 HTML，避免 XSS。
 */
export function buildExcerptSegments(
  excerpt: string,
  signals: readonly RecipientReviewSignal[],
): ExcerptSegment[] {
  if (!excerpt) return [];
  const rawRanges: Array<[number, number]> = [];
  for (const signal of signals) {
    if (typeof signal.at !== 'number' || !Number.isFinite(signal.at)) continue;
    if (signal.at < 0 || signal.at >= excerpt.length) continue;
    // 扩展到所在句子/短语范围，便于管理员快速扫读上下文
    let start = Math.max(0, signal.at);
    let end = Math.min(excerpt.length, signal.at + 60);
    const nextBreak = excerpt.slice(start, Math.min(excerpt.length, start + 140)).search(/[\n。！？!?]/);
    if (nextBreak > 0) {
      end = Math.min(excerpt.length, start + nextBreak + 1);
    }
    rawRanges.push([start, end]);
  }
  if (rawRanges.length === 0) {
    return [{ highlighted: false, text: excerpt }];
  }

  rawRanges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of rawRanges) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }

  const segments: ExcerptSegment[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ highlighted: false, text: excerpt.slice(cursor, start) });
    }
    segments.push({ highlighted: true, text: excerpt.slice(start, end) });
    cursor = end;
  }
  if (cursor < excerpt.length) {
    segments.push({ highlighted: false, text: excerpt.slice(cursor) });
  }
  return segments;
}
