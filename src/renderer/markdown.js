'use strict';

/*
 * Small Markdown renderer for agent output, with bundled KaTeX for mathematics.
 * Supports: fenced code, headings, paragraphs, ordered/unordered/task lists (nested by
 * indentation), blockquotes, tables, horizontal rules, inline code, bold, italic,
 * strikethrough and links. All text is HTML-escaped; only http(s)/mailto links survive.
 */
(function () {
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(url) {
    const u = url.trim();
    return /^(https?:|mailto:)/i.test(u) ? u : null;
  }

  // Models often write a bare local path instead of a file URL. Only a path
  // that names a picture is promoted; any other local path stays plain text.
  const LOCAL_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif)$/i;
  function localImageFileUrl(u) {
    if (!LOCAL_IMAGE_EXT.test(u) || /[\r\n"'<>]/.test(u)) return null;
    let p = null;
    if (/^\/(?!\/)/.test(u)) p = u;
    else if (/^[a-z]:[\\/]/i.test(u)) p = '/' + u.replace(/\\/g, '/');
    if (!p) return null;
    return ('file://' + encodeURI(p)).replace(/#/g, '%23').replace(/\?/g, '%3F');
  }

  /**
   * Image sources may be data: URLs — image models return
   * `![image](data:image/jpeg;base64,…)` in the message content — or plain http(s).
   * SVG is deliberately excluded: it can carry script, and the inline-SVG
   * sanitizer used elsewhere does not apply to <img src>.
   */
  function safeImageSrc(url) {
    const u = url.trim();
    if (/^data:image\/(png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i.test(u)) return u;
    // Generated images are written to disk and linked as file URLs once they
    // are complete (a 4K data URL is 15–30 MB of base64 to carry through IPC).
    if (/^file:\/\/[^\s()]+\.(?:png|jpe?g|gif|webp|avif)(?:[?#]\S*)?$/i.test(u)) return u;
    if (/^https?:\/\//i.test(u)) return u;
    return localImageFileUrl(u);
  }

  // A picture large enough to exceed this is not a real inline image; the
  // cap only guards against a runaway payload, not 4K output (a 4K PNG is
  // around 30 MB in base64).
  const MAX_INLINE_IMAGE_CHARS = 96 * 1024 * 1024;
  const mathCache = new Map();
  const MAX_MATH_CHARS = 16000;

  function renderMath(source, display = false) {
    const key = `${display ? 'block' : 'inline'}:${source}`;
    if (mathCache.has(key)) return mathCache.get(key);
    if (!window.katex || source.length > MAX_MATH_CHARS) return `<code class="md-math-error">${escapeHtml(source)}</code>`;
    let html;
    try {
      html = `<span class="md-math${display ? ' md-math-display' : ''}">${window.katex.renderToString(source, {
        output: 'mathml', displayMode: display, throwOnError: true,
        trust: false, strict: 'ignore', maxExpand: 1000, maxSize: 20
      })}</span>`;
    } catch (_) {
      html = `<code class="md-math-error">${escapeHtml(source)}</code>`;
    }
    if (mathCache.size >= 100) mathCache.delete(mathCache.keys().next().value);
    mathCache.set(key, html);
    return html;
  }

  /**
   * Agents write file names in backticks far more often than as markdown links —
   * `index.html`, `src/app.js:42`. Treating those as plain code leaves most file
   * references dead while the few real links work, which reads as a bug.
   *
   * Deliberately conservative: no web URLs, must look like a path or carry a
   * known extension. `pnpm install` or `useEffect` must stay plain code.
   */
  const FILE_EXT_RE = /\.(html?|css|scss|js|mjs|cjs|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|jsonc?|ya?ml|toml|ini|conf|env|md|mdx|markdown|txt|csv|tsv|xml|svg|png|jpe?g|gif|webp|avif|bmp|heic|ico|pdf|docx?|xlsx?|pptx?|wps|et|dps|zip|tar|gz|mp[34]|wav|mov|rtf|log|tex)$/i;
  const LOCATION = /(?:#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?|:\d+(?::\d+)?)$/i;
  const localTarget = (url) => /^(?:file:\/\/(?:localhost\/|\/)|[a-z]:[\\/])/i.test(url) ||
    !/^(?:[a-z][\w.+-]*:|\/\/|\\\\|#|\?)/i.test(url.replace(LOCATION, ''));
  const fileLink = (url, label) => `<a href="#" class="md-path" data-file="${escapeHtml(url)}">${label}</a>`;

  function looksLikeFile(text) {
    const s = text.trim();
    if (!s || s.length > 2048 || !localTarget(s) || /^-|[<>"|?*\u0000-\u001f]/.test(s)) return false;
    const bare = s.replace(LOCATION, '');
    if (FILE_EXT_RE.test(bare) && !/[\s][/-]/.test(bare)) return true;
    // Extensionless names are only paths when they say so. A bare `a/b` used to
    // qualify, which turned RPC method names in backticks — `session/set_config_option`,
    // `turn/start`, `item/completed` — into "files": right-clicking one offered
    // 用内置查看器打开 and the panel then reported 文件已被移动或删除 for a path
    // that never existed. Explicit prefixes keep the useful cases working
    // (`./scripts/run`, `/usr/local/bin`, `~/notes`), and a real file almost
    // always carries an extension or a directory above it.
    return /^(?:\.[\\/]|~[\\/]|\/|[a-z]:[\\/]|file:\/\/)/i.test(bare) || /^[\w.~-]+\/[\w.~-]+\/[\w./~-]+$/.test(bare);
  }

  function renderInline(text) {
    // Protect code spans first so their content is not formatted.
    const codes = [];
    let s = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks, code) => {
      const body = code.trim();
      // A code span that names a file becomes clickable, so every path in the
      // transcript behaves the same way whether or not the agent linked it.
      codes.push({ body, html: `<code>${escapeHtml(body)}</code>` });
      return `\u0000${codes.length - 1}\u0000`;
    });

    // Keep TeX operators, underscores and braces out of Markdown formatting.
    const maths = [];
    s = s.replace(/(?<!\\)\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\$)((?:\\.|[^$\\\n])+?)(?<!\\)\$(?![\d$])/g, (all, block, brackets, parens, inline) => {
      if (inline !== undefined && (!inline.trim() || inline.trim() !== inline)) return all;
      maths.push(renderMath(block ?? brackets ?? parens ?? inline, block !== undefined || brackets !== undefined));
      return `\u0003${maths.length - 1}\u0003`;
    });
    s = s.replace(/\\\$/g, '\u0004');

    // Gemini writes table line breaks as HTML `<br>`; a Markdown table cell has
    // no newline, so the tag used to show up literally. Honour it before the
    // HTML escape below, together with the inline emphasis tags models emit.
    // Anything else (script/iframe…) still goes through escapeHtml untouched.
    const breaks = [];
    s = s.replace(/<br\s*\/?>/gi, () => `\u0005${breaks.push('<br>') - 1}\u0005`);
    s = s.replace(/<\/?(?:b|strong)>/gi, '**');

    // Images must run before links: `![alt](src)` contains `[alt](src)` and the
    // link rule would otherwise claim it and leave a stray `!`.
    const images = [];
    s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (m, alt, url) => {
      const src = safeImageSrc(url);
      if (!src) return alt || '';
      if (src.length > MAX_INLINE_IMAGE_CHARS) {
        images.push(`<span class="md-image-omitted">[${escapeHtml(alt || 'image')} — too large to display]</span>`);
      } else if (/^data:/i.test(src)) {
        // safeImageSrc already limited this to base64 characters, so it can go
        // into the attribute verbatim. escapeHtml on a 30 MB 4K payload ran five
        // full-string regex passes and froze the thread.
        images.push(`<img src="${src.replace(/\s+/g, '')}" alt="${escapeHtml(alt)}" class="md-image" loading="lazy">`);
      } else {
        images.push(`<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" class="md-image" loading="lazy">`);
      }
      return `\u0002${images.length - 1}\u0002`;
    });

    const links = [];
    s = s.replace(/\[([^\]]+)\]\((<[^<>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, (m, label, target) => {
      const url = target.replace(/^<|>$/g, '');
      const href = safeUrl(url);
      if (!href && !localTarget(url)) return m;
      const content = renderInlineNoLinks(label).replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]?.html || '');
      const html = href
        ? `<a href="${escapeHtml(href)}" data-external="1">${content}</a>`
        : fileLink(url, content);
      links.push(html);
      return `\u0001${links.length - 1}\u0001`;
    });

    s = renderInlineNoLinks(s);
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, (m, pre, url) => `${pre}<a href="${url}" data-external="1">${url}</a>`);
    s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => links[Number(i)]);
    s = s.replace(/\u0002(\d+)\u0002/g, (_, i) => images[Number(i)]);
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => {
      const code = codes[Number(i)];
      return code ? looksLikeFile(code.body) ? fileLink(code.body, code.html) : code.html : '';
    });
    s = s.replace(/\u0003(\d+)\u0003/g, (_, i) => maths[Number(i)]);
    s = s.replace(/\u0004/g, '$');
    s = s.replace(/\u0005(\d+)\u0005/g, (_, i) => breaks[Number(i)]);
    return s;
  }

  function renderListItem(text) {
    const bold = /^(?:\*\*([^*\n]+)\*\*|__([^_\n]+)__)/.exec(text);
    const title = bold && (bold[1] || bold[2]);
    if (title && FILE_EXT_RE.test(title.replace(LOCATION, '')) && looksLikeFile(title)) {
      return fileLink(title, `<strong>${escapeHtml(title)}</strong>`) + renderInline(text.slice(bold[0].length));
    }
    const name = /^([^\s`[\]<>：，、]+?)(?=$|[：，、]|\s|:(?!\d))/u.exec(text)?.[1];
    return name && FILE_EXT_RE.test(name.replace(LOCATION, '')) && looksLikeFile(name)
      ? fileLink(name, escapeHtml(name)) + renderInline(text.slice(name.length))
      : renderInline(text);
  }

  function renderInlineNoLinks(text) {
    let s = escapeHtml(text);
    s = s.replace(/\u0000(\d+)\u0000/g, '\u0000$1\u0000');
    s = s.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_]+?)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^\w])_([^_\s][^_]*?)_(?!\w)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+?)~~/g, '<del>$1</del>');
    return s;
  }

  const FENCE = /^(\s*)(```+|~~~+)\s*([^\s`]*)[^`]*$/;
  const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
  const HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
  const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const QUOTE = /^\s*>\s?(.*)$/;
  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

  function splitRow(line) {
    let l = line.trim();
    if (l.startsWith('|')) l = l.slice(1);
    if (l.endsWith('|')) l = l.slice(0, -1);
    return l.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  }

  // Only the live frame holds reusable table rows or completed list items.
  // Oversized blocks still render normally, without a second cached copy.
  const STREAM_MAX_ROWS = 4000;
  const STREAM_MAX_HTML = 512 * 1024;

  function renderBlocks(lines, checkpoint, tableState, baseOffset) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i++;
        continue;
      }

      // A table separator or indented list continuation can change the
      // preceding block. Only seal it once both lookahead lines are complete.
      // Always leave the last visible block in the tail for the typing effect.
      if (checkpoint && out.length && i + 2 < lines.length) {
        checkpoint.line = i;
        checkpoint.blocks = out.length;
      }

      const fence = line.match(FENCE);
      if (fence) {
        const marker = fence[2];
        const lang = fence[3] || '';
        const body = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(marker)) {
          body.push(lines[i]);
          i++;
        }
        i++; // closing fence (or EOF while streaming)
        out.push({ type: 'code', lang, code: body.join('\n') });
        continue;
      }

      const mathStart = line.match(/^\s*(\$\$|\\\[)(.*)$/);
      if (mathStart) {
        const closing = mathStart[1] === '$$' ? '$$' : '\\]';
        const body = [mathStart[2]];
        i++;
        let end = body[0].lastIndexOf(closing);
        while (end < 0 && i < lines.length) {
          body.push(lines[i++]);
          end = body[body.length - 1].lastIndexOf(closing);
        }
        if (end >= 0) {
          const tail = body.pop();
          body.push(tail.slice(0, end));
          out.push(renderMath(body.join('\n'), true));
          if (tail.slice(end + closing.length).trim()) out.push(`<p>${renderInline(tail.slice(end + closing.length))}</p>`);
        } else {
          out.push(`<code class="md-math-error">${escapeHtml(mathStart[1] + body.join('\n'))}</code>`);
        }
        continue;
      }

      const heading = line.match(HEADING);
      if (heading) {
        const level = heading[1].length;
        out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
        i++;
        continue;
      }

      if (HR.test(line)) {
        out.push('<hr>');
        i++;
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
        const sepLine = lines[i + 1];
        const canCache = Boolean(tableState) && typeof baseOffset === 'number';
        const tableStart = canCache ? baseOffset + (i ? lines.slice(0, i).join('\n').length + 1 : 0) : -1;
        let tc = canCache && tableState.cache && tableState.cache.start === tableStart &&
          tableState.cache.headLine === line && tableState.cache.sepLine === sepLine
          ? tableState.cache : null;
        const makeCell = (aligns) => (tag, c, idx) => `<${tag}${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${renderInline(c || '')}</${tag}>`;
        if (!tc) {
          const head = splitRow(line);
          const aligns = splitRow(sepLine).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
          const cell = makeCell(aligns);
          const headCells = head.map((c, idx) => cell('th', c, idx));
          if (canCache) {
            tc = { start: tableStart, headLine: line, sepLine, head, cell, headCells, rows: [] };
            tableState.cache = tc;
          } else {
            tc = { head, cell, headCells, rows: [] };
          }
        }
        const head = tc.head;
        const cell = tc.cell;
        const cachedRows = tc.rows;
        i += 2;
        const rowHtml = [];
        const kept = [];
        let rowIndex = 0;
        let reuseRows = canCache;
        let stableCount = 0;
        let keptChars = 0;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          const rowLine = lines[i];
          const terminated = i < lines.length - 1;
          const cached = reuseRows ? cachedRows[rowIndex] : null;
          let html;
          if (cached && cached.line === rowLine) {
            html = cached.html;
            stableCount = rowIndex + 1;
          } else {
            reuseRows = false;
            const r = splitRow(rowLine);
            html = `<tr>${head.map((_, idx) => cell('td', r[idx], idx)).join('')}</tr>`;
          }
          rowHtml.push(html);
          if (terminated) {
            kept.push({ line: rowLine, html });
            keptChars += html.length;
          }
          rowIndex++;
          i++;
        }
        if (canCache) {
          if (kept.length > STREAM_MAX_ROWS || keptChars > STREAM_MAX_HTML) tableState.cache = null;
          else tc.rows = kept;
        }
        const headHtml = tc.headCells.join('');
        const rowsHtml = rowHtml.join('');
        const block = {
          type: 'table',
          html: `<div class="md-table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${rowsHtml}</tbody></table></div>`,
          headHtml
        };
        if (canCache && stableCount > 0) {
          // Stable rows already exist in the live DOM. The light variant lets
          // morph reuse their <tr> nodes instead of parsing the whole table
          // into a throwaway element on every streaming frame.
          block.light = {
            count: stableCount,
            stableHtml: rowHtml.slice(0, stableCount).join(''),
            tailHtml: rowHtml.slice(stableCount).join('')
          };
        }
        out.push(block);
        continue;
      }

      if (QUOTE.test(line)) {
        const body = [];
        while (i < lines.length && QUOTE.test(lines[i])) {
          body.push(lines[i].match(QUOTE)[1]);
          i++;
        }
        out.push(`<blockquote>${toHtml(renderBlocks(body))}</blockquote>`);
        continue;
      }

      const list = line.match(LIST);
      if (list) {
        // Only resume a list at the start of the unsealed, append-only tail.
        // A new sibling seals the previous item, including its nested blocks.
        // The last item can still acquire indented continuations or blank lines.
        const leading = i === 0 && !!checkpoint;
        const prior = leading && checkpoint.reuseList;
        if (prior) i = prior.line;
        let lastLine = i;
        const baseIndent = list[1].length;
        const ordered = /\d/.test(list[2]);
        const start = ordered ? parseInt(list[2], 10) : 1;
        const items = [];
        while (i < lines.length) {
          const l = lines[i];
          const m = l.match(LIST);
          if (m && m[1].length === baseIndent) {
            lastLine = i;
            items.push([m[3]]);
            i++;
          } else if (l.trim() && (l.match(/^\s*/)[0].length > baseIndent)) {
            items[items.length - 1].push(l.slice(Math.min(baseIndent + 2, l.match(/^\s*/)[0].length)));
            i++;
          } else if (!l.trim() && i + 1 < lines.length && (lines[i + 1].match(/^\s*/)[0].length > baseIndent || (lines[i + 1].match(LIST) && lines[i + 1].match(LIST)[1].length === baseIndent))) {
            i++;
          } else {
            break;
          }
        }
        const tag = ordered ? 'ol' : 'ul';
        const startAttr = ordered && start !== 1 ? ` start="${start}"` : '';
        const rows = items.map((it) => {
          let first = it[0];
          let check = '';
          const task = first.match(/^\[([ xX])\]\s+(.*)$/);
          if (task) {
            check = `<input type="checkbox" disabled${task[1] !== ' ' ? ' checked' : ''}> `;
            first = task[2];
          }
          const rest = it.slice(1);
          const nested = rest.length ? toHtml(renderBlocks(rest)) : '';
          return `<li${task ? ' class="task"' : ''}>${check}${renderListItem(first)}${nested}</li>`;
        });
        const head = `<${tag}${startAttr}>`;
        const end = `</${tag}>`;
        if (leading && lastLine && (i === lines.length || (i === lines.length - 1 && !lines[i].trim()))) {
          const last = rows.pop();
          const added = rows.join('');
          const count = (prior?.count || 0) + rows.length;
          const html = (prior?.html || '') + added;
          out.push(head + html + last + end);
          if (count <= STREAM_MAX_ROWS && html.length <= STREAM_MAX_HTML) {
            checkpoint.list = prior?.count === count ? prior : { line: lastLine, count, html };
            if (prior) checkpoint.listTail = head + added + last + end;
          }
        } else out.push(head + (prior?.html || '') + rows.join('') + end);
        continue;
      }

      const para = [];
      while (
        i < lines.length && lines[i].trim() &&
        !FENCE.test(lines[i]) && !/^\s*(\$\$|\\\[)/.test(lines[i]) && !HEADING.test(lines[i]) && !HR.test(lines[i]) &&
        !QUOTE.test(lines[i]) && !LIST.test(lines[i])
      ) {
        para.push(lines[i]);
        i++;
      }
      out.push(`<p>${para.map(renderInline).join('<br>')}</p>`);
    }
    return out;
  }

  /*
   * Inline diagrams. A fenced ```svg block is rendered as a figure instead of a
   * code block, so the agent can answer with a diagram without producing a file.
   * The SVG comes from model output, so it is sanitised first: no scripts, no
   * event handlers, no external references, no <foreignObject> (which would let
   * HTML back in). Anything that fails to parse or sanitise falls back to a
   * normal code block.
   */
  const SVG_DROP = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'style', 'handler', 'set', 'animate', 'animatetransform', 'animatemotion']);

  function scrubAttributes(node) {
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value || '';
      if (name.startsWith('on')) {
        node.removeAttribute(attr.name);
      } else if (name === 'href' || name === 'xlink:href') {
        // Internal references only; external ones can beacon out or pull in HTML.
        if (!value.trim().startsWith('#')) node.removeAttribute(attr.name);
      } else if (/^\s*(javascript:|data:text\/html|vbscript:)/i.test(value)) {
        node.removeAttribute(attr.name);
      }
    }
  }

  function sanitizeSvg(source) {
    let doc;
    try {
      doc = new DOMParser().parseFromString(source, 'image/svg+xml');
    } catch (_) {
      return null;
    }
    if (!doc || doc.querySelector('parsererror')) return null;
    const root = doc.documentElement;
    if (!root || root.nodeName.toLowerCase() !== 'svg') return null;

    const walk = (node) => {
      for (const child of [...node.children]) {
        if (SVG_DROP.has(child.nodeName.toLowerCase())) {
          child.remove();
          continue;
        }
        scrubAttributes(child);
        walk(child);
      }
    };
    scrubAttributes(root);
    walk(root);

    // A diagram without a viewBox does not scale; derive one from the fixed size.
    if (!root.getAttribute('viewBox')) {
      const w = root.getAttribute('width') || '';
      const hgt = root.getAttribute('height') || '';
      if (/^\d+(\.\d+)?$/.test(w) && /^\d+(\.\d+)?$/.test(hgt)) {
        root.setAttribute('viewBox', `0 0 ${w} ${hgt}`);
      }
    }
    try {
      return new XMLSerializer().serializeToString(root);
    } catch (_) {
      return null;
    }
  }

  function diagramHtml(code) {
    // While the answer streams, the closing tag has not arrived yet; showing the
    // raw source and then swapping it for a picture is worse than waiting.
    if (!/<\/svg\s*>\s*$/i.test(code)) {
      return `<figure class="md-diagram pending"><span>${window.I18N.t('绘制中…')}</span></figure>`;
    }
    // A pathological payload would stall the renderer for no benefit.
    if (code.length > 200000) return codeBlockHtml('svg', code);
    const svg = sanitizeSvg(code);
    if (!svg) return codeBlockHtml('svg', code);
    return `<figure class="md-diagram">${svg}</figure>`;
  }

  function codeBlockHtml(lang, code) {
    return `<div class="code-block"><div class="code-head"><span>${escapeHtml(lang || 'text')}</span><button class="code-copy" type="button">${window.I18N.t("复制")}</button></div><pre><code>${escapeHtml(code)}</code></pre></div>`;
  }

  function toHtml(blocks) {
    return blocks.map((b) => {
      if (typeof b === 'string') return b;
      if (b.type === 'table') return b.html;
      return b.lang === 'svg' ? diagramHtml(b.code) : codeBlockHtml(b.lang, b.code);
    }).join('');
  }

  function toHtmlLight(blocks) {
    let html = '';
    const metas = [];
    for (const b of blocks) {
      if (typeof b === 'string') { html += b; continue; }
      if (b.type === 'table') {
        if (b.light) {
          const index = metas.length;
          metas.push(b.light);
          html += `<div class="md-table-wrap"><table><thead><tr>${b.headHtml}</tr></thead><tbody data-md-light-table="${index}">${b.light.tailHtml}</tbody></table></div>`;
        } else {
          html += b.html;
        }
        continue;
      }
      html += b.lang === 'svg' ? diagramHtml(b.code) : codeBlockHtml(b.lang, b.code);
    }
    return { html, metas };
  }

  function render(markdown, progress) {
    const source = String(markdown || '').replace(/\r\n?/g, '\n');
    if (!progress) return toHtml(renderBlocks(source.split('\n')));
    const base = progress.reuse;
    const offset = base?.offset || 0;
    const incoming = progress.table && progress.table.start >= offset ? progress.table : null;
    const tableState = { cache: incoming };
    const lines = source.slice(offset).split('\n');
    const checkpoint = { reuseList: progress.reuseList };
    const blocks = renderBlocks(lines, checkpoint, tableState, offset);
    progress.list = checkpoint.list;
    progress.listTail = checkpoint.listTail;
    progress.table = tableState.cache && tableState.cache.start >= offset ? tableState.cache : null;
    progress.prefix = base;
    if (checkpoint.line) {
      progress.prefix = {
        offset: offset + lines.slice(0, checkpoint.line).join('\n').length + 1,
        count: (base?.count || 0) + checkpoint.blocks,
        html: (base?.html || '') + toHtml(blocks.slice(0, checkpoint.blocks))
      };
    }
    const light = blocks.some(block => block.light) ? toHtmlLight(blocks) : null;
    progress.light = light?.html || null;
    progress.lightMetas = light?.metas || null;
    return (progress.prefix?.html || '') + toHtml(checkpoint.blocks ? blocks.slice(checkpoint.blocks) : blocks);
  }

  // Charge both source and HTML in UTF-16 units (at most 8 MiB of string
  // payload in history). A long streaming answer replaces its last frame,
  // rather than filling history with hundreds of prefixes nobody revisits.
  function createTranscriptCache(parse, maxUnits = 4 * 1024 * 1024, maxEntries = 400) {
    const history = new Map();
    let units = 0, frame = null, oversized = null, threadId;
    function select(id) {
      if (threadId === id) return;
      threadId = id;
      history.clear();
      units = 0;
      frame = oversized = null;
    }
    function get(src, streaming = false, itemId, progress) {
      const last = frame;
      if (!streaming && last?.itemId === itemId) frame = null;
      if (streaming && last?.src === src) {
        if (progress) {
          progress.prefix = progress.reuse = last.prefix;
          progress.table = last.table;
          if (last.itemId === itemId) progress.list = last.list;
        }
        return last.html;
      }
      if (oversized?.src === src) return oversized.html;
      const hit = history.get(src);
      if (hit !== undefined) return hit;
      if (progress && last?.itemId === itemId && src.startsWith(last.src)) {
        if (last.prefix) progress.reuse = last.prefix;
        if (last.table) progress.table = last.table;
        if (last.list) progress.reuseList = last.list;
      }
      const html = last?.src === src ? last.html : parse(src, progress);
      const size = src.length + html.length;
      if (streaming) frame = { src, html, itemId, prefix: progress?.prefix, table: progress?.table, list: progress?.list };
      else {
        // Keep one oversized finished reply so unchanged inline images do not
        // reparse each frame. Like the live frame, it is scoped to this thread.
        if (size > maxUnits) oversized = { src, html };
        else {
          while (history.size >= maxEntries || units + size > maxUnits) {
            const oldest = history.keys().next().value;
            units -= oldest.length + history.get(oldest).length;
            history.delete(oldest);
          }
          history.set(src, html);
          units += size;
        }
      }
      return html;
    }
    return { get, select };
  }

  window.Markdown = { render, escapeHtml, transcript: createTranscriptCache(render), createTranscriptCache };
})();
