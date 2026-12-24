// Obsidian 風 Markdown の軽量レンダラー（ライブラリ不使用）
// 生の HTML はすべてエスケープして表示する（トークンを守るため）
// 対応: プロパティ / 見出し / 段落（改行=改行）/ 強調・斜体・取り消し・==ハイライト== / ルビ《》・傍点《《》》 /
//       コード / 引用 / コールアウト（折りたたみ可）/ リスト / タスク（表示上でタップ切替）/
//       表 / 区切り線 / [[リンク|別名]] / ![[埋め込み]] / 画像 / #タグ / %%コメント%% /
//       脚注 / 数式（そのまま表示）

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const FM_RE = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;

/** 冒頭のプロパティ（YAML フロントマター）を分ける。表示専用で、元の文字列は変えない */
export function splitFrontmatter(text) {
  const m = FM_RE.exec(text);
  if (!m) return { fm: null, body: text, offset: 0 };
  const offset = (m[0].match(/\n/g) || []).length + (m[0].endsWith('\n') ? 0 : 1);
  return { fm: m[1] || '', body: text.slice(m[0].length), offset };
}

const unq = (s) => s.replace(/^(['"])(.*)\1$/, '$2');
export function parseProps(fm) {
  const props = [];
  let cur = null;
  for (const line of fm.split('\n')) {
    let m;
    if ((m = /^([^\s:#-][^:]*):(?:\s+(.*))?\s*$/.exec(line))) {
      cur = { key: m[1].trim(), values: [] };
      props.push(cur);
      const v = (m[2] || '').trim();
      if (/^\[.*\]$/.test(v) && !/^\[\[/.test(v)) cur.values.push(...v.slice(1, -1).split(',').map((s) => unq(s.trim())).filter(Boolean));
      else if (v) cur.values.push(unq(v));
    } else if ((m = /^\s*-\s+(.*)$/.exec(line)) && cur) {
      cur.values.push(unq(m[1].trim()));
    } else if (line.trim() && cur) {
      cur.values.push(line.trim());
    }
  }
  return props;
}

const CALLOUT_ICON = {
  note: 'pencil', abstract: 'list', summary: 'list', tldr: 'list', info: 'info', todo: 'check-circle',
  tip: 'flame', hint: 'flame', important: 'flame', success: 'check', check: 'check', done: 'check',
  question: 'help', help: 'help', faq: 'help', warning: 'alert', caution: 'alert', attention: 'alert',
  failure: 'x', fail: 'x', missing: 'x', danger: 'zap', error: 'zap', bug: 'bug', example: 'list',
  quote: 'quote', cite: 'quote',
};
const CALLOUT_TONE = {
  info: 'blue', note: 'blue', todo: 'blue', abstract: 'teal', summary: 'teal', tldr: 'teal', tip: 'teal', hint: 'teal',
  important: 'teal', success: 'green', check: 'green', done: 'green', question: 'amber', help: 'amber', faq: 'amber',
  warning: 'amber', caution: 'amber', attention: 'amber', failure: 'red', fail: 'red', missing: 'red', danger: 'red',
  error: 'red', bug: 'red', example: 'violet', quote: 'gray', cite: 'gray',
};

const indentW = (s) => s.replace(/\t/g, '    ').length;
const leading = (l) => /^[ \t]*/.exec(l)[0];
const isBlank = (l) => /^\s*$/.test(l);
const LI = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const HR = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEAD = /^[ \t]{0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const TABLE_SEP = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function dedent(line, n) {
  let w = 0;
  let i = 0;
  while (i < line.length && w < n) {
    if (line[i] === ' ') w += 1;
    else if (line[i] === '\t') w += 4;
    else break;
    i++;
  }
  return line.slice(i);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inLink = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') { cur += '\\|'; i++; continue; }
    if (c === '[' && s[i + 1] === '[') inLink++;
    if (c === ']' && s[i + 1] === ']') inLink = Math.max(0, inLink - 1);
    if (c === '|' && !inLink) { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

export function slug(s) { return 'h-' + String(s).trim().toLowerCase().replace(/\s+/g, '-'); }

export class Renderer {
  /**
   * ctx: {
   *   resolve(target) -> 解決できれば真
   *   isImage(target) -> 画像かどうか
   * }
   */
  constructor(ctx) { this.ctx = ctx; }

  render(text) {
    this.footnotes = [];
    const { fm, body, offset } = splitFrontmatter(text);
    let html = '';
    if (fm !== null) html += this.props(fm);
    const lines = body.split('\n');
    html += this.blocks(lines, lines.map((_, i) => i + offset));
    if (this.footnotes.length) {
      html += '<section class="footnotes"><ol>' + this.footnotes.map((f) =>
        `<li id="fn-${esc(f.id)}">${this.inline(f.text)}</li>`).join('') + '</ol></section>';
    }
    return html;
  }

  props(fm) {
    const props = parseProps(fm);
    if (!props.length) return '';
    return '<div class="props">' + props.map((p) => {
      const vals = p.values.map((v) => {
        if (/^(tags?|aliases?|cssclasses)$/i.test(p.key) && p.key.toLowerCase().startsWith('tag')) {
          const t = v.replace(/^#/, '');
          return `<a class="tag" data-tag="${esc(t)}">#${esc(t)}</a>`;
        }
        return `<span class="pv">${this.inline(v)}</span>`;
      }).join('');
      return `<div class="prop"><span class="pk">${esc(p.key)}</span><span class="pvs">${vals || '<span class="pv empty">—</span>'}</span></div>`;
    }).join('') + '</div>';
  }

  blocks(lines, nos) {
    let out = '';
    let i = 0;
    const n = lines.length;
    while (i < n) {
      const line = lines[i];
      if (isBlank(line)) { i++; continue; }
      let m;

      // %% コメント %%（複数行）
      if (/^\s*%%/.test(line)) {
        const rest = line.replace(/^\s*%%/, '');
        if (rest.includes('%%')) {
          if (/%%\s*$/.test(rest) || !rest.replace(/^[^%]*%%/, '').trim()) { i++; continue; }
        } else {
          i++;
          while (i < n && !lines[i].includes('%%')) i++;
          i++;
          continue;
        }
      }

      // コードブロック
      if ((m = FENCE.exec(line)) && !(m[1][0] === '`' && m[2].includes('`'))) {
        const fence = m[1];
        const lang = m[2].trim().split(/\s+/)[0] || '';
        const body = [];
        i++;
        while (i < n && !new RegExp('^[ \\t]{0,3}' + fence[0] + '{' + fence.length + ',}[ \\t]*$').test(lines[i])) body.push(lines[i++]);
        i++;
        out += `<pre class="code"${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(body.join('\n'))}</code></pre>`;
        continue;
      }

      // 数式ブロック
      if (/^\s*\$\$/.test(line)) {
        const body = [line.replace(/^\s*\$\$/, '')];
        if (/\$\$\s*$/.test(body[0]) && body[0].trim() !== '') {
          body[0] = body[0].replace(/\$\$\s*$/, '');
          i++;
        } else {
          i++;
          while (i < n && !/\$\$\s*$/.test(lines[i])) body.push(lines[i++]);
          if (i < n) body.push(lines[i++].replace(/\$\$\s*$/, ''));
        }
        out += `<div class="math block">${esc(body.join('\n').trim())}</div>`;
        continue;
      }

      if ((m = HEAD.exec(line))) {
        const lv = m[1].length;
        out += `<h${lv} data-heading="${esc(m[2])}">${this.inline(m[2])}</h${lv}>`;
        i++;
        continue;
      }

      if (HR.test(line)) { out += '<hr>'; i++; continue; }

      // 引用・コールアウト
      if (/^[ \t]{0,3}>/.test(line)) {
        const inner = [];
        const innerNos = [];
        while (i < n && /^[ \t]{0,3}>/.test(lines[i])) {
          inner.push(lines[i].replace(/^[ \t]{0,3}> ?/, ''));
          innerNos.push(nos[i]);
          i++;
        }
        const c = /^\[!([\w-]+)\]([+-]?)[ \t]*(.*)$/.exec(inner[0]);
        if (c) {
          const type = c[1].toLowerCase();
          const title = c[3] || (type[0].toUpperCase() + type.slice(1));
          const bodyHtml = this.blocks(inner.slice(1), innerNos.slice(1));
          const tone = CALLOUT_TONE[type] || 'blue';
          const icon = `<svg class="ic"><use href="#i-${CALLOUT_ICON[type] || 'pencil'}"/></svg>`;
          if (c[2]) {
            out += `<details class="callout tone-${tone}"${c[2] === '+' ? ' open' : ''}><summary class="callout-title">${icon}<span>${this.inline(title)}</span><svg class="ic fold"><use href="#i-chevron-down"/></svg></summary><div class="callout-body">${bodyHtml}</div></details>`;
          } else {
            out += `<div class="callout tone-${tone}"><div class="callout-title">${icon}<span>${this.inline(title)}</span></div>${bodyHtml ? `<div class="callout-body">${bodyHtml}</div>` : ''}</div>`;
          }
        } else {
          out += `<blockquote>${this.blocks(inner, innerNos)}</blockquote>`;
        }
        continue;
      }

      // 表
      if (line.includes('|') && i + 1 < n && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
        const head = splitRow(line);
        const align = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : /^:-/.test(c) ? 'left' : ''));
        i += 2;
        const rows = [];
        while (i < n && lines[i].includes('|') && !isBlank(lines[i])) rows.push(splitRow(lines[i++]));
        // 列ごとに一番長いセルの見た目の幅（em）を見積もる。短い列は折り返さず、
        // 長い列は最低限の幅を持たせて細長くならないようにする（収まらなければ表ごと横にスクロール）
        const ems = (c) => Math.max(...c.split(/<br\s*\/?>/i).map(emsLine));
        const emsLine = (c) => {
          const t = c.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~=]/g, '');
          let w = 0;
          for (const ch of t) w += /[\u0000-\u00ff\uff61-\uff9f]/.test(ch) ? 0.55 : 1;
          return w;
        };
        const colW = head.map((h, k) => Math.max(ems(h), ...rows.map((r) => ems(r[k] ?? ''))));
        const colStyle = (k) => {
          const st = [];
          if (align[k]) st.push(`text-align:${align[k]}`);
          if (colW[k] <= 8) st.push('white-space:nowrap');
          else st.push(`min-width:${Math.min(colW[k], 12).toFixed(1)}em`);
          return ` style="${st.join(';')}"`;
        };
        const cell = (tag, c, k) => `<${tag}${colStyle(k)}>${this.inline(c)}</${tag}>`;
        out += `<div class="table-wrap"><table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, k) => cell('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`;
        continue;
      }

      // 脚注の定義
      if ((m = /^\[\^([^\]\s]+)\]:\s?(.*)$/.exec(line))) {
        const text = [m[2]];
        i++;
        while (i < n && /^( {2,}|\t)\S/.test(lines[i])) text.push(lines[i++].trim());
        this.footnotes.push({ id: m[1], text: text.join(' ') });
        continue;
      }

      if (LI.test(line)) {
        const r = this.list(lines, nos, i);
        out += r.html;
        i = r.i;
        continue;
      }

      // 段落
      const para = [];
      while (i < n && !isBlank(lines[i])) {
        const l = lines[i];
        if (para.length && (HEAD.test(l) || FENCE.test(l) || HR.test(l) || /^[ \t]{0,3}>/.test(l) || LI.test(l) || /^\s*\$\$/.test(l))) break;
        para.push(l);
        i++;
      }
      // 行末のブロック参照 ^id は表示しない
      out += `<p>${para.map((l) => this.inline(l.replace(/\s\^[\w-]+\s*$/, ''))).join('<br>')}</p>`;
    }
    return out;
  }

  list(lines, nos, i) {
    const first = LI.exec(lines[i]);
    const base = indentW(first[1]);
    const ordered = /\d/.test(first[2]);
    let html = ordered ? `<ol${parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : ''}>` : '<ul>';
    const n = lines.length;
    while (i < n) {
      const m = LI.exec(lines[i]);
      if (!m || indentW(m[1]) !== base || /\d/.test(m[2]) !== ordered) break;
      const lineNo = nos[i];
      let content = m[4];
      i++;
      const child = [];
      const childNos = [];
      while (i < n) {
        const l = lines[i];
        if (isBlank(l)) {
          let j = i + 1;
          while (j < n && isBlank(lines[j])) j++;
          if (j < n && indentW(leading(lines[j])) > base) { child.push(''); childNos.push(nos[i]); i++; continue; }
          break;
        }
        if (indentW(leading(l)) > base) { child.push(l); childNos.push(nos[i]); i++; continue; }
        break;
      }
      // 子要素のうち、リスト記号で始まらない先頭の行は本文の続き
      while (child.length && child[0] !== '' && !LI.test(child[0])) {
        content += '\n' + child.shift().trim();
        childNos.shift();
      }
      const minInd = Math.min(...child.filter((l) => !isBlank(l)).map((l) => indentW(leading(l))));
      const childHtml = child.length ? this.blocks(child.map((l) => dedent(l, minInd)), childNos) : '';
      const t = /^\[(.)\][ \t]+([\s\S]*)$|^\[(.)\]$/.exec(content);
      const textHtml = (s) => s.split('\n').map((x) => this.inline(x.replace(/\s\^[\w-]+\s*$/, ''))).join('<br>');
      if (t) {
        const mark = t[1] ?? t[3];
        const done = mark !== ' ';
        html += `<li class="task${done ? ' done' : ''}" data-task="${mark === ' ' ? ' ' : esc(mark)}"><button class="cb" data-line="${lineNo}" aria-label="チェック">${done ? '<svg class="ic"><use href="#i-check"/></svg>' : ''}</button><span class="tt">${textHtml(t[2] || '')}</span>${childHtml}</li>`;
      } else {
        html += `<li>${textHtml(content)}${childHtml}</li>`;
      }
    }
    html += ordered ? '</ol>' : '</ul>';
    return { html, i };
  }

  inline(src) {
    const ph = [];
    const keep = (h) => '\u0000' + (ph.push(h) - 1) + '\u0000';
    let s = String(src).replace(/\u0000/g, '');
    // コード
    s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, b, c) => keep(`<code>${esc(c.replace(/^ ([\s\S]*) $/, '$1'))}</code>`));
    // エスケープ
    s = s.replace(/\\([\\`*_{}\[\]()#+\-.!|~=<>$%^])/g, (_, c) => keep(esc(c)));
    // <br> は改行として表示する（コードの中の <br> は上で退避済みなので文字のまま）
    s = s.replace(/<br\s*\/?>/gi, () => keep('<br>'));
    // コメント
    s = s.replace(/%%[\s\S]*?(%%|$)/g, '').replace(/<!--[\s\S]*?(-->|$)/g, '');
    // 数式
    s = s.replace(/\$([^\s$](?:[^$]*?[^\s$])?)\$(?!\d)/g, (_, m) => keep(`<span class="math">${esc(m)}</span>`));
    // 埋め込み ![[...]]
    s = s.replace(/!\[\[([^\]\n]+?)\]\]/g, (_, inner) => keep(this.embed(inner)));
    // [[リンク]]
    s = s.replace(/\[\[([^\]\n]+?)\]\]/g, (_, inner) => keep(this.wikilink(inner)));
    // 画像 ![alt](url)
    s = s.replace(/!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+["'][^"'\n]*["'])?\s*\)/g, (_, alt, url) =>
      keep(this.image(alt, url.replace(/^<|>$/g, ''))));
    // リンク [text](url)
    s = s.replace(/\[([^\]\n]+)\]\(\s*(<[^>\n]+>|[^)\s]*)(?:\s+["'][^"'\n]*["'])?\s*\)/g, (_, text, url) =>
      keep(this.link(text, url.replace(/^<|>$/g, ''))));
    // 自動リンク
    s = s.replace(/<((?:https?|mailto):[^\s>]+)>/g, (_, u) => keep(this.extLink(u, esc(u))));
    s = s.replace(/\bhttps?:\/\/[^\s<>\u0000]*[^\s<>\u0000.,;:!?'")\]」』）。、]/g, (u) => keep(this.extLink(u, esc(u))));
    // 脚注参照
    s = s.replace(/\[\^([^\]\s]+)\]/g, (_, id) => keep(`<sup class="fnref">${esc(id)}</sup>`));

    s = esc(s);
    // 傍点《《…》》と青空文庫形式のルビ（｜親文字《るび》 / 漢字《かんじ》）
    s = s.replace(/《《([^《》\n]+?)》》/g, '<em class="bouten">$1</em>');
    s = s.replace(/[｜|]([^｜|《》\n<>]+?)《([^《》\n]+?)》/g, '<ruby>$1<rt>$2</rt></ruby>');
    s = s.replace(/([\p{sc=Han}々〆ヶ〇]+)《([^《》\n]+?)》/gu, '<ruby>$1<rt>$2</rt></ruby>');
    s = s.replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>');
    s = s.replace(/\*(?=[^\s*])([\s\S]*?[^\s*])\*/g, '<em>$1</em>');
    s = s.replace(/(^|[^\w])_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>');
    s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
    s = s.replace(/==(?=\S)([\s\S]*?\S)==/g, '<mark>$1</mark>');
    // #タグ（数字だけのものは除く）
    s = s.replace(/(^|[\s(（「、。])#([\p{L}\p{N}_\-/]+)/gu, (all, pre, tag) =>
      /^[\d/]+$/.test(tag) ? all : `${pre}<a class="tag" data-tag="${tag}">#${tag}</a>`);

    for (let k = 0; k < 3 && s.includes('\u0000'); k++) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => ph[i]);
    return s;
  }

  wikilink(inner) {
    const [target, alias] = splitAlias(inner);
    const label = alias ?? target.replace(/#\^?/, ' › ').replace(/^ › /, '');
    const ok = this.ctx.resolve(target);
    return `<a class="wl${ok ? '' : ' unresolved'}" data-wl="${esc(target)}">${esc(label)}</a>`;
  }

  embed(inner) {
    const [target, size] = splitAlias(inner);
    if (this.ctx.isImage(target)) {
      return `<span class="img-embed" data-src="${esc(target)}"${size && /^\d+(x\d+)?$/.test(size) ? ` data-size="${esc(size)}"` : ''}><span class="img-ph"></span></span>`;
    }
    const ok = this.ctx.resolve(target);
    return `<a class="wl embed-link${ok ? '' : ' unresolved'}" data-wl="${esc(target)}"><svg class="ic"><use href="#i-link"/></svg>${esc(size || target)}</a>`;
  }

  image(alt, url) {
    if (/^https?:\/\//i.test(url)) {
      return `<img class="ext" src="${esc(url)}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer">`;
    }
    const size = /^\d+(x\d+)?$/.test(alt) ? alt : '';
    return `<span class="img-embed" data-src="${esc(url)}"${size ? ` data-size="${size}"` : ''}><span class="img-ph"></span></span>`;
  }

  extLink(url, html) {
    return `<a class="ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${html}</a>`;
  }

  link(text, url) {
    const label = this.inline(text);
    if (/^(https?|mailto|tel):/i.test(url)) return this.extLink(url, label);
    if (/^[a-z][\w+.-]*:/i.test(url)) return `<span class="badlink">${label}</span>`; // javascript: などは無効
    if (url.startsWith('#')) return `<a class="wl" data-wl="${esc(url)}">${label}</a>`;
    const ok = this.ctx.resolve(url);
    return `<a class="wl${ok ? '' : ' unresolved'}" data-wl="${esc(url)}">${label}</a>`;
  }
}

function splitAlias(inner) {
  const i = inner.search(/\\?\|/);
  if (i < 0) return [inner.trim(), undefined];
  const sep = inner[i] === '\\' ? 2 : 1;
  return [inner.slice(0, i).trim(), inner.slice(i + sep).trim()];
}

/** プレビューのチェックボックスをタップしたとき、該当行の [ ] / [x] だけを書き換える */
export function toggleTaskLine(text, lineNo) {
  const lines = text.split('\n');
  const l = lines[lineNo];
  if (l === undefined) return text;
  const m = /^([ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)(.)(\])/.exec(l);
  if (!m) return text;
  lines[lineNo] = m[1] + (m[2] === ' ' ? 'x' : ' ') + m[3] + l.slice(m[0].length);
  return lines.join('\n');
}
