// Obsidian 風のライブプレビュー編集（CodeMirror 6 の core だけを使用）
// ・カーソルのある行（選択範囲にかかる行）は Markdown をそのまま表示
// ・それ以外の行は記号を隠して装飾（チェックボックス、箇条書き、見出し、リンク、画像…）
// ・表・コールアウト・プロパティは、カーソルが外にあるとき丸ごと描画する
// 文字列そのものは一切変えない（見た目の装飾だけ）。
import { EditorState, StateField, StateEffect, Compartment, Annotation } from '../vendor/codemirror/state.js';
import { EditorView, Decoration, WidgetType, keymap } from '../vendor/codemirror/view.js';

const setFocus = StateEffect.define();
const setRaw = StateEffect.define();
const setFind = StateEffect.define();
const refresh = StateEffect.define();
const fromHistory = Annotation.define();

const LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)(\[(.)\](?:[ \t]+|$))?/;
const QUOTE = /^(?:[ \t]{0,3}>[ \t]?)+/;
const HEAD = /^(#{1,6})([ \t]+|$)/;
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const HRL = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const TSEP = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const CALLOUT = /^[ \t]{0,3}>[ \t]*\[!([\w-]+)\]/;
const ic = (n) => `<svg class="ic"><use href="#i-${n}"/></svg>`;

// ---- タップ（スクロールと区別し、エディタにフォーカスを奪わせない） ----
// pass(e) が true の場所（表のセルなど）は、ブラウザ本来の動き（文字入力）に任せる
function tappable(el, fn, pass = () => false) {
  let sx = 0, sy = 0, moved = false, touched = 0;
  el.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; moved = false; }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (Math.abs(e.touches[0].clientX - sx) + Math.abs(e.touches[0].clientY - sy) > 10) moved = true;
  }, { passive: true });
  el.addEventListener('touchend', (e) => { touched = Date.now(); if (moved || pass(e)) return; e.preventDefault(); fn(e); }, { passive: false });
  el.addEventListener('mousedown', (e) => { if (pass(e)) return; if (Date.now() - touched > 800) e.preventDefault(); });
  el.addEventListener('click', (e) => { if (pass(e)) return; e.preventDefault(); e.stopPropagation(); if (Date.now() - touched > 800) fn(e); });
}

/** 表の 1 行をセルに分ける。戻り値は行内の位置（s,e = 前後の空白を除いた中身、rs,re = 区切りの間全体） */
function cellRanges(line) {
  const segs = [];
  const n = line.length;
  let i = 0;
  while (i < n && (line[i] === ' ' || line[i] === '\t')) i++;
  if (line[i] === '|') i++;
  let start = i;
  let link = 0;
  for (; i <= n; i++) {
    const c = line[i];
    if (i < n && c === '\\' && line[i + 1] === '|') { i++; continue; }
    if (i < n && c === '[' && line[i + 1] === '[') { link++; i++; continue; }
    if (i < n && c === ']' && line[i + 1] === ']') { link = Math.max(0, link - 1); i++; continue; }
    if (i === n || (c === '|' && !link)) { segs.push([start, i]); start = i + 1; }
  }
  if (segs.length > 1 && !line.slice(segs[segs.length - 1][0]).trim()) segs.pop();
  return segs.map(([rs, re]) => {
    let s = rs;
    let e = re;
    while (s < e && (line[s] === ' ' || line[s] === '\t')) s++;
    while (e > s && (line[e - 1] === ' ' || line[e - 1] === '\t')) e--;
    return { s, e, rs, re };
  });
}
const isCell = (e) => {
  const t = e.target instanceof Element ? e.target : e.target?.parentElement;
  return !!t?.closest('td[contenteditable], th[contenteditable]');
};

function toggleTaskAt(view, lineNo) {
  const line = view.state.doc.line(lineNo);
  const m = /^([ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)(.)\]/.exec(line.text);
  if (!m) return;
  const at = line.from + m[1].length;
  view.dispatch({ changes: { from: at, to: at + 1, insert: m[2] === ' ' ? 'x' : ' ' }, userEvent: 'input.toggle' });
}

function placeCursor(view, pos) {
  view.dispatch({ selection: { anchor: pos } });
  view.focus();
}

// ---- ウィジェット ----
class CheckboxW extends WidgetType {
  constructor(on) { super(); this.on = on; }
  eq(o) { return o.on === this.on; }
  toDOM(view) {
    const el = document.createElement('span');
    el.className = 'cm-cb' + (this.on ? ' on' : '');
    el.innerHTML = ic('check'); // 空でも同じ中身にして、チェックの前後で行の高さ・位置を変えない
    tappable(el, () => toggleTaskAt(view, view.state.doc.lineAt(view.posAtDOM(el)).number));
    return el;
  }
  ignoreEvent() { return true; }
}

class BulletW extends WidgetType {
  eq() { return true; }
  toDOM() { const el = document.createElement('span'); el.className = 'cm-bullet'; el.textContent = '•'; return el; }
}

class HrW extends WidgetType {
  eq() { return true; }
  toDOM() { const el = document.createElement('span'); el.className = 'cm-hrw'; return el; }
}

class LinkW extends WidgetType {
  constructor(label, target, kind, ctx) { super(); this.label = label; this.target = target; this.kind = kind; this.ctx = ctx; }
  eq(o) { return o.label === this.label && o.target === this.target && o.kind === this.kind; }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-link ' + this.kind;
    if (this.kind === 'embed') el.innerHTML = ic('link');
    el.append(this.label);
    tappable(el, () => {
      if (this.kind === 'ext') window.open(this.target, '_blank', 'noopener');
      else this.ctx.onLink(this.target);
    });
    return el;
  }
  ignoreEvent() { return true; }
}

class TagW extends WidgetType {
  constructor(tag, ctx) { super(); this.tag = tag; this.ctx = ctx; }
  eq(o) { return o.tag === this.tag; }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-tagw';
    el.textContent = '#' + this.tag;
    tappable(el, () => this.ctx.onTag(this.tag));
    return el;
  }
  ignoreEvent() { return true; }
}

class ImageW extends WidgetType {
  constructor(target, size, ctx) { super(); this.target = target; this.size = size; this.ctx = ctx; }
  eq(o) { return o.target === this.target && o.size === this.size; }
  toDOM(view) {
    const el = document.createElement('span');
    el.className = 'cm-imgw';
    el.innerHTML = '<span class="img-ph"></span>';
    Promise.resolve(this.ctx.imageUrl(this.target)).then((url) => {
      if (!url) throw new Error('missing');
      const img = new Image();
      img.src = url;
      img.alt = '';
      if (this.size) {
        const [w, h] = this.size.split('x');
        img.style.width = w + 'px';
        if (h) img.style.height = h + 'px';
      }
      img.onload = () => view.requestMeasure();
      el.replaceChildren(img);
    }).catch(() => {
      el.innerHTML = `<span class="img-missing">${ic('image')}<span></span></span>`;
      el.querySelector('span span').textContent = this.target;
      view.requestMeasure();
    });
    tappable(el, () => placeCursor(view, view.posAtDOM(el)));
    return el;
  }
  ignoreEvent() { return true; }
}

/** 青空文庫形式のルビ（｜親文字《るび》 / 漢字《かんじ》） */
class RubyW extends WidgetType {
  constructor(base, rt) { super(); this.base = base; this.rt = rt; }
  eq(o) { return o.base === this.base && o.rt === this.rt; }
  toDOM() {
    const el = document.createElement('ruby');
    el.className = 'cm-ruby';
    el.append(this.base);
    const rt = document.createElement('rt');
    rt.textContent = this.rt;
    el.append(rt);
    return el;
  }
}

/** 表・コールアウト・プロパティを丸ごと描画したもの */
class BlockW extends WidgetType {
  constructor(src, kind, ctx) { super(); this.src = src; this.kind = kind; this.ctx = ctx; }
  eq(o) { return o.src === this.src && o.kind === this.kind; }
  toDOM(view) {
    const el = document.createElement('div');
    el.className = 'cm-block md cm-block-' + this.kind;
    el.innerHTML = this.ctx.render(this.src);
    this.ctx.hydrate(el);
    if (this.kind === 'table') this.editableCells(el, view);
    tappable(el, (e) => {
      const t = e.target instanceof Element ? e.target : e.target.parentElement;
      const start = view.posAtDOM(el);
      if (t.closest('.tbl-add-row')) return el._tableActions?.addRow();
      if (t.closest('.tbl-add-col')) return el._tableActions?.addColumn();
      const wl = t.closest('a.wl');
      if (wl) return this.ctx.onLink(wl.dataset.wl);
      const ext = t.closest('a.ext');
      if (ext) return window.open(ext.href, '_blank', 'noopener');
      const tag = t.closest('.tag');
      if (tag) return this.ctx.onTag(tag.dataset.tag);
      const cb = t.closest('.cb');
      if (cb) return toggleTaskAt(view, view.state.doc.lineAt(start).number + Number(cb.dataset.line));
      const sum = t.closest('summary');
      if (sum) { sum.parentElement.open = !sum.parentElement.open; view.requestMeasure(); return; }
      placeCursor(view, start);
    }, isCell);
    return el;
  }
  ignoreEvent() { return true; }

  /**
   * 表のセルをその場で編集できるようにする。
   * タップしたセルだけ Markdown の中身を見せ、確定（離れる・改行キー）したらそのセルの範囲だけを書き換える。
   * 表の右と下の「＋」で列・行を足す。
   */
  editableCells(el, view) {
    if (view.state.readOnly) return;
    const cellsOf = () => [...el.querySelectorAll('td, th')];
    for (const c of cellsOf()) {
      c.contentEditable = 'plaintext-only';
      if (c.contentEditable !== 'plaintext-only') c.contentEditable = 'true';
      c.setAttribute('autocorrect', 'off');
      c.setAttribute('autocapitalize', 'off');
      c.spellcheck = false;
    }
    // ＋ボタン（右 = 列、下 = 行）
    const wrap = el.querySelector('.table-wrap');
    if (wrap) {
      const grid = document.createElement('div');
      grid.className = 'tbl-grid';
      wrap.replaceWith(grid);
      const addCol = document.createElement('button');
      addCol.className = 'tbl-add tbl-add-col';
      addCol.setAttribute('aria-label', '列を追加');
      addCol.innerHTML = ic('plus');
      const addRow = document.createElement('button');
      addRow.className = 'tbl-add tbl-add-row';
      addRow.setAttribute('aria-label', '行を追加');
      addRow.innerHTML = ic('plus');
      grid.append(wrap, addCol);
      el.append(addRow);
    }

    const tableLines = () => {
      const doc = view.state.doc;
      const first = doc.lineAt(view.posAtDOM(el)).number;
      let last = first + 1;
      while (last + 1 <= doc.lines && doc.line(last + 1).text.includes('|') && doc.line(last + 1).text.trim()) last++;
      return { doc, first, last };
    };
    const locate = (cell) => {
      const tr = cell.parentElement;
      const r = [...tr.closest('table').rows].indexOf(tr);
      const { doc, first } = tableLines();
      const line = doc.line(first + (r === 0 ? 0 : r + 1)); // 2 行目は区切り行
      return { line, cells: cellRanges(line.text), row: r, col: cell.cellIndex };
    };

    let editing = null;
    /** 編集中のセルを確定し、書き換え内容を返す（変わっていなければ null） */
    const finish = () => {
      if (!editing) return null;
      const { cell, raw, shown, html } = editing;
      editing = null;
      const text = editedCell(raw, shown, cell.textContent);
      if (text === raw) { cell.innerHTML = html; this.ctx.hydrate(cell); return null; }
      const { line, cells, col } = locate(cell);
      if (col < cells.length) {
        const c = cells[col];
        return c.e > c.s || !text
          ? { from: line.from + c.s, to: line.from + c.e, insert: text }
          : { from: line.from + c.rs, to: line.from + c.re, insert: ' ' + text + ' ' };
      }
      const t = line.text.replace(/[ \t]+$/, '');
      const pipe = t.endsWith('|');
      return { from: line.from + t.length, insert: (pipe ? '' : ' |') + '  |'.repeat(col - cells.length) + ' ' + text + ' |' };
    };
    const addRow = () => {
      const pending = finish();
      document.activeElement?.blur?.();
      const { doc, first, last } = tableLines();
      const cols = Math.max(1, cellRanges(doc.line(first).text).length);
      const lastLine = doc.line(last);
      const rows = last - first; // 見出し行を除いた行数（区切り行を含む）
      const start = doc.line(first).from;
      view.dispatch({
        changes: [pending, { from: lastLine.to, insert: '\n|' + '  |'.repeat(cols) }].filter(Boolean),
        userEvent: 'input.table',
      });
      this.refocus(view, start, rows, 0);
    };
    const addColumn = () => {
      const pending = finish();
      document.activeElement?.blur?.();
      const { doc, first, last } = tableLines();
      const changes = [pending];
      for (let n = first; n <= last; n++) {
        const line = doc.line(n);
        const t = line.text.replace(/[ \t]+$/, '');
        const cell = n === first + 1 ? ' --- ' : '  ';
        changes.push({ from: line.from + t.length, insert: (t.endsWith('|') ? '' : ' |') + cell + '|' });
      }
      const cols = cellRanges(doc.line(first).text).length;
      const start = doc.line(first).from;
      view.dispatch({ changes: changes.filter(Boolean), userEvent: 'input.table' });
      this.refocus(view, start, 0, cols);
    };

    el.addEventListener('focusin', (e) => {
      const cell = e.target.closest?.('td, th');
      if (!cell) return;
      if (view.state.readOnly) { cell.blur(); return; }
      const { line, cells, col } = locate(cell);
      const raw = col < cells.length ? line.text.slice(cells[col].s, cells[col].e) : '';
      const shown = cellTokens(raw).map((t) => (t.length > 1 ? '\n' : t)).join('');
      editing = { cell, raw, shown, html: cell.innerHTML };
      if (cell.textContent !== shown || cell.childElementCount) {
        cell.textContent = shown;
        const sel = getSelection();
        const r = document.createRange();
        r.selectNodeContents(cell);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }
      this.ctx.onCellFocus?.(cell);
    });
    el.addEventListener('focusout', (e) => {
      if (!editing || e.target !== editing.cell) return;
      const change = finish();
      // 別のセルへ移った場合はフォーカスが移り終わってから書き換える（表を作り直さずに済む）
      if (change) setTimeout(() => view.dispatch({ changes: change, userEvent: 'input.table' }));
    });
    el.addEventListener('keydown', (e) => {
      if (!editing || e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); editing.cell.blur(); }
      if (e.key === 'Escape') { e.preventDefault(); editing.cell.textContent = editing.shown; editing.cell.blur(); }
    });
    el._tableActions = { addRow, addColumn };
  }

  /** 表を書き換えたあと、作り直された表の (row, col) のセルにカーソルを置く */
  refocus(view, start, row, col) {
    for (const b of view.contentDOM.querySelectorAll('.cm-block-table')) {
      let p;
      try { p = view.posAtDOM(b); } catch { continue; }
      if (p !== start) continue;
      const cell = [...b.querySelector('table').rows][row]?.cells[col];
      if (cell) cell.focus();
      return;
    }
  }

  // 表を編集中（どこかのセルにカーソルがある）なら作り直さず、ほかのセルの表示だけ更新する
  updateDOM(dom, view) {
    if (this.kind !== 'table' || !dom.contains(document.activeElement)) return false;
    const tmp = document.createElement('div');
    tmp.innerHTML = this.ctx.render(this.src);
    const a = [...dom.querySelectorAll('td, th')];
    const b = [...tmp.querySelectorAll('td, th')];
    if (a.length !== b.length) return false;
    a.forEach((c, i) => { if (c !== document.activeElement) { c.innerHTML = b[i].innerHTML; this.ctx.hydrate(c); } });
    return true;
  }
}

// ---- 表のセルの <br> ----
// 表の中の改行は Markdown では <br> と書く。編集中は本物の改行として見せ、保存時に <br> へ戻す。
const cellTokens = (raw) => raw.match(/<br\s*\/?>|[\s\S]/gi) || [];
/** 編集後の文字列を Markdown に戻す。触っていない前後は元の書き方（<br/> など）のまま残す */
function editedCell(raw, shown, now) {
  if (now === shown) return raw;
  const tok = cellTokens(raw);
  const max = Math.min(shown.length, now.length);
  let p = 0;
  while (p < max && shown[p] === now[p]) p++;
  let q = 0;
  while (q < max - p && shown[shown.length - 1 - q] === now[now.length - 1 - q]) q++;
  const br = tok.find((t) => t.length > 1) || '<br>';
  const mid = now.slice(p, now.length - q).replace(/\u00a0/g, ' ').replace(/\r?\n/g, br);
  return (tok.slice(0, p).join('') + mid + tok.slice(tok.length - q).join('')).replace(/(?<!\\)\|/g, '\\|');
}

// ---- 装飾の組み立て ----
const isImg = (t) => /\.(png|jpe?g|gif|webp|svg|avif|bmp|heic)$/i.test(t.split('#')[0].trim());
function splitAlias(inner) {
  const i = inner.search(/\\?\|/);
  if (i < 0) return [inner.trim(), ''];
  return [inner.slice(0, i).trim(), inner.slice(i + (inner[i] === '\\' ? 2 : 1)).trim()];
}

function inline(text, base, active, out, ctx) {
  const occ = [];
  const free = (s, e) => !occ.some(([a, b]) => s < b && e > a);
  const take = (s, e) => occ.push([s, e]);
  const mark = (s, e, cls) => { if (e > s) out.push(Decoration.mark({ class: cls }).range(base + s, base + e)); };
  const hide = (s, e) => { if (e > s) out.push(Decoration.replace({}).range(base + s, base + e)); };
  const widget = (s, e, w) => out.push(Decoration.replace({ widget: w }).range(base + s, base + e));
  const delim = (s, e) => (active ? mark(s, e, 'cm-md') : hide(s, e));
  const each = (re, fn) => { for (const m of text.matchAll(re)) fn(m, m.index, m.index + m[0].length); };

  each(/(`+)([^`]|[^`].*?[^`])\1(?!`)/g, (m, s, e) => {
    take(s, e);
    const b = m[1].length;
    mark(s + b, e - b, 'cm-icode');
    delim(s, s + b);
    delim(e - b, e);
  });
  each(/%%.*?%%/g, (m, s, e) => { if (free(s, e)) { take(s, e); mark(s, e, 'cm-comment'); } });
  each(/!\[\[([^\]\n]+?)\]\]/g, (m, s, e) => {
    if (!free(s, e)) return;
    take(s, e);
    const [t, size] = splitAlias(m[1]);
    if (active) return mark(s, e, 'cm-rawlink');
    if (isImg(t)) widget(s, e, new ImageW(t, /^\d+(x\d+)?$/.test(size) ? size : '', ctx));
    else widget(s, e, new LinkW(size || t, t, 'embed', ctx));
  });
  each(/!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+["'][^"'\n]*["'])?\s*\)/g, (m, s, e) => {
    if (!free(s, e)) return;
    take(s, e);
    const url = m[2].replace(/^<|>$/g, '');
    if (active || /^https?:/i.test(url)) return mark(s, e, 'cm-rawlink');
    widget(s, e, new ImageW(url, /^\d+(x\d+)?$/.test(m[1]) ? m[1] : '', ctx));
  });
  each(/\[\[([^\]\n]+?)\]\]/g, (m, s, e) => {
    if (!free(s, e)) return;
    take(s, e);
    if (active) return mark(s, e, 'cm-rawlink');
    const [t, alias] = splitAlias(m[1]);
    const label = alias || t.replace(/#\^?/, ' › ').replace(/^ › /, '');
    widget(s, e, new LinkW(label, t, ctx.exists(t) ? 'wl' : 'wl unresolved', ctx));
  });
  each(/\[([^\]\n]+)\]\(\s*(<[^>\n]+>|[^)\s]*)(?:\s+["'][^"'\n]*["'])?\s*\)/g, (m, s, e) => {
    if (!free(s, e)) return;
    take(s, e);
    if (active) return mark(s, e, 'cm-rawlink');
    const url = m[2].replace(/^<|>$/g, '');
    if (/^(https?|mailto|tel):/i.test(url)) widget(s, e, new LinkW(m[1], url, 'ext', ctx));
    else widget(s, e, new LinkW(m[1], url, ctx.exists(url) ? 'wl' : 'wl unresolved', ctx));
  });
  each(/\bhttps?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]」』）。、]/g, (m, s, e) => { if (free(s, e)) { take(s, e); mark(s, e, 'cm-url'); } });
  each(/(^|[\s(（「、。])#([\p{L}\p{N}_\-/]+)/gu, (m, s0) => {
    const s = s0 + m[1].length;
    const e = s + 1 + m[2].length;
    if (/^[\d/]+$/.test(m[2]) || !free(s, e)) return;
    take(s, e);
    if (active) mark(s, e, 'cm-tag');
    else widget(s, e, new TagW(m[2], ctx));
  });
  // 傍点《《…》》とルビ
  each(/《《([^《》\n]+)》》/g, (m, s, e) => {
    if (!free(s, e)) return;
    take(s, e);
    mark(s + 2, e - 2, 'cm-bouten');
    delim(s, s + 2);
    delim(e - 2, e);
  });
  each(/([｜|])([^｜|《》\n]+?)《([^《》\n]+)》|([\p{sc=Han}々〆ヶ〇]+)《([^《》\n]+)》/gu, (m, s, e) => {
    if (!free(s, e)) return;
    take(s, e);
    const base = m[2] ?? m[4];
    const rt = m[3] ?? m[5];
    if (!active) return widget(s, e, new RubyW(base, rt));
    if (m[1]) mark(s, s + 1, 'cm-md');
    mark(e - rt.length - 2, e, 'cm-md');
  });
  each(/\s\^[\w-]+\s*$/g, (m, s, e) => { if (free(s, e)) { take(s, e); mark(s, e, 'cm-faded'); } });

  // 強調（記号の位置が他の要素と重ならないものだけ）
  const emph = (re, len, cls) => each(re, (m, s0, e) => {
    const s = s0 + (m[1] || '').length;
    if (!free(s, s + len) || !free(e - len, e)) return;
    take(s, s + len);
    take(e - len, e);
    mark(s + len, e - len, cls);
    delim(s, s + len);
    delim(e - len, e);
  });
  emph(/()\*\*(?=\S)(.+?\S)\*\*/g, 2, 'cm-strong');
  emph(/(^|[^\w])__(?=\S)(.+?\S)__(?!\w)/g, 2, 'cm-strong');
  emph(/()~~(?=\S)(.+?\S)~~/g, 2, 'cm-del');
  emph(/()==(?=\S)(.+?\S)==/g, 2, 'cm-hl');
  emph(/()\*(?=[^\s*])(.+?[^\s*]|[^\s*])\*/g, 1, 'cm-em');
  emph(/(^|[^\w])_(?=[^\s_])(.+?[^\s_]|[^\s_])_(?!\w)/g, 1, 'cm-em');
}

function decorateLine(line, active, out, ctx) {
  const t = line.text;
  const cls = [];
  let off = 0;
  let m;
  const mark = (s, e, c) => { if (e > s) out.push(Decoration.mark({ class: c }).range(line.from + s, line.from + e)); };
  const hide = (s, e) => { if (e > s) out.push(Decoration.replace({}).range(line.from + s, line.from + e)); };
  const widget = (s, e, w) => out.push(Decoration.replace({ widget: w }).range(line.from + s, line.from + e));

  if ((m = QUOTE.exec(t))) {
    cls.push('cm-quote');
    off = m[0].length;
    active ? mark(0, off, 'cm-md') : hide(0, off);
  }
  const rest = t.slice(off);
  if (!off && HRL.test(rest)) {
    out.push(Decoration.line({ class: 'cm-hrline' }).range(line.from));
    if (active) mark(0, t.length, 'cm-md');
    else widget(0, t.length, new HrW());
    return;
  }
  if ((m = HEAD.exec(rest))) {
    cls.push('cm-h', 'cm-h' + m[1].length);
    const e = off + m[0].length;
    active ? mark(off, e, 'cm-md') : hide(off, e);
    off = e;
  } else if ((m = LIST.exec(rest))) {
    const ms = off + m[1].length;
    const me = off + m[1].length + m[2].length + m[3].length;
    cls.push('cm-li');
    if (m[4]) {
      const te = off + m[0].length;
      if (m[5] !== ' ') cls.push('cm-done');
      active ? mark(ms, te, 'cm-md') : widget(ms, te, new CheckboxW(m[5] !== ' '));
      off = te;
    } else {
      if (active) mark(ms, me, 'cm-md');
      else if (/\d/.test(m[2])) mark(ms, me, 'cm-olnum');
      else widget(ms, me, new BulletW());
      off = me;
    }
  }
  if (cls.length) out.push(Decoration.line({ class: cls.join(' ') }).range(line.from));
  inline(t.slice(off), line.from + off, active, out, ctx);
}

const flags = StateField.define({
  create: () => ({ focus: false, raw: false }),
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setFocus)) v = { ...v, focus: e.value };
      if (e.is(setRaw)) v = { ...v, raw: e.value };
    }
    return v;
  },
});

function activeKey(state) {
  const f = state.field(flags);
  if (f.raw) return 'all';
  if (!f.focus) return '';
  return state.selection.ranges.map((r) => state.doc.lineAt(r.from).number + '-' + state.doc.lineAt(r.to).number).join(',');
}

function build(state, ctx, key) {
  const doc = state.doc;
  const out = [];
  const act = new Set();
  if (key && key !== 'all') for (const part of key.split(',')) { const [a, b] = part.split('-').map(Number); for (let i = a; i <= b; i++) act.add(i); }
  const isAct = (a, b) => { if (key === 'all') return true; for (let i = a; i <= b; i++) if (act.has(i)) return true; return false; };
  const lineCls = (n, c) => out.push(Decoration.line({ class: c }).range(doc.line(n).from));
  const block = (a, b, kind) => {
    const la = doc.line(a);
    const lb = doc.line(b);
    out.push(Decoration.replace({ widget: new BlockW(doc.sliceString(la.from, lb.to), kind, ctx), block: true }).range(la.from, lb.to));
  };
  const n = doc.lines;
  let i = 1;
  if (n >= 2 && /^---[ \t]*$/.test(doc.line(1).text)) {
    let j = 2;
    while (j <= n && !/^(---|\.\.\.)[ \t]*$/.test(doc.line(j).text)) j++;
    if (j <= n) {
      if (!isAct(1, j)) block(1, j, 'props');
      else for (let k = 1; k <= j; k++) lineCls(k, 'cm-fm');
      i = j + 1;
    }
  }
  while (i <= n) {
    const line = doc.line(i);
    const t = line.text;
    let m;
    if ((m = FENCE.exec(t))) {
      const f = m[1];
      const close = new RegExp('^[ \\t]{0,3}' + (f[0] === '`' ? '`' : '~') + '{' + f.length + ',}[ \\t]*$');
      let j = i + 1;
      while (j <= n && !close.test(doc.line(j).text)) j++;
      const end = Math.min(j, n);
      for (let k = i; k <= end; k++) lineCls(k, k === i || k === j ? 'cm-codeline cm-fence' : 'cm-codeline');
      i = end + 1;
      continue;
    }
    if (/^\s*\$\$/.test(t)) {
      let j = i;
      if (!(/\$\$\s*$/.test(t.replace(/^\s*\$\$/, '')) && t.trim().length > 2)) {
        j = i + 1;
        while (j <= n && !/\$\$\s*$/.test(doc.line(j).text)) j++;
      }
      const end = Math.min(j, n);
      for (let k = i; k <= end; k++) lineCls(k, 'cm-codeline cm-math');
      i = end + 1;
      continue;
    }
    if (/^\s*%%/.test(t) && !t.replace(/^\s*%%/, '').includes('%%')) {
      let j = i + 1;
      while (j <= n && !doc.line(j).text.includes('%%')) j++;
      const end = Math.min(j, n);
      for (let k = i; k <= end; k++) lineCls(k, 'cm-commentline');
      i = end + 1;
      continue;
    }
    if (CALLOUT.test(t)) {
      let j = i;
      while (j + 1 <= n && /^[ \t]{0,3}>/.test(doc.line(j + 1).text)) j++;
      if (!isAct(i, j)) block(i, j, 'callout');
      else for (let k = i; k <= j; k++) decorateLine(doc.line(k), true, out, ctx);
      i = j + 1;
      continue;
    }
    if (t.includes('|') && i < n && doc.line(i + 1).text.includes('-') && TSEP.test(doc.line(i + 1).text)) {
      let j = i + 1;
      while (j + 1 <= n && doc.line(j + 1).text.includes('|') && doc.line(j + 1).text.trim()) j++;
      if (!isAct(i, j)) block(i, j, 'table');
      else for (let k = i; k <= j; k++) lineCls(k, 'cm-tableline');
      i = j + 1;
      continue;
    }
    decorateLine(line, isAct(i, i), out, ctx);
    i++;
  }
  return Decoration.set(out, true);
}

function liveField(ctx) {
  return StateField.define({
    create(state) { const key = activeKey(state); return { key, deco: build(state, ctx, key) }; },
    update(v, tr) {
      let key = activeKey(tr.state);
      // 範囲選択の間は、記号表示にする行を変えない。選択が行をまたぐたびに表示が組み変わると、
      // 指の下で文字がずれて、iOS の選択ハンドルが外れてしまう
      if (!tr.docChanged && key && key !== 'all' && v.key !== 'all' && !tr.state.selection.main.empty) key = v.key;
      if (!tr.docChanged && key === v.key && !tr.effects.some((e) => e.is(refresh))) return v;
      return { key, deco: build(tr.state, ctx, key) };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });
}

const findField = StateField.define({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setFind)) {
        v = Decoration.set(e.value.map((m) => Decoration.mark({ class: m.cur ? 'cm-find cur' : 'cm-find' }).range(m.s, m.e)), true);
      }
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ---- 編集部品 ----
export class LiveEditor {
  /**
   * ctx: render(src) / hydrate(el) / exists(target) / imageUrl(target) / onLink(target) / onTag(tag)
   *      onChange() / onSelection() / margins() -> {top, bottom}
   */
  constructor(parent, ctx) {
    this.ctx = ctx;
    this.done = [];
    this.undone = [];
    this.ro = new Compartment();
    this.view = new EditorView({ parent, state: this.makeState('') });
    // フォーカスで装飾が変わる前にタップ位置を記録。冒頭に誤着地した場合だけ補正。
    const view = this.view, dom = view.contentDOM;
    let tap;
    dom.addEventListener('touchstart', e => {
      tap = null;
      if (e.touches.length !== 1 || !e.target.closest('.cm-line') ||
          e.target.closest('a,button,input,[contenteditable=false],.cm-block')) return;
      const { clientX: x, clientY: y } = e.touches[0];
      const pos = view.posAtCoords({ x, y });
      if (pos > 0 && view.state.doc.lineAt(pos).number > 1)
        tap = { pos, doc: view.state.doc, time: e.timeStamp };
    }, { passive: true });
    for (const type of ['touchmove', 'touchcancel'])
      dom.addEventListener(type, () => { tap = null; }, { passive: true });
    dom.addEventListener('touchend', e => {
      const hit = tap;
      if (!hit || e.defaultPrevented || e.timeStamp - hit.time > 350) return;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const sel = view.state.selection.main;
        if (tap === hit && view.hasFocus && !view.composing && view.state.doc === hit.doc &&
            sel.empty && sel.head === 0 && window.getSelection()?.isCollapsed)
          this.select(hit.pos, hit.pos);
      }));
    }, { passive: true });
  }

  makeState(doc) {
    const ctx = this.ctx;
    return EditorState.create({
      doc,
      extensions: [
        flags,
        liveField(ctx),
        findField,
        this.ro.of([]),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': '本文' }),
        keymap.of([
          { key: 'Mod-z', run: () => { this.undo(); return true; }, preventDefault: true },
          { key: 'Mod-Shift-z', run: () => { this.redo(); return true; }, preventDefault: true },
          { key: 'Mod-y', run: () => { this.redo(); return true; }, preventDefault: true },
          { key: 'Enter', run: (v) => this.enter(v) },
          { key: 'Tab', run: (v) => this.indent(v, 1) },
          { key: 'Shift-Tab', run: (v) => this.indent(v, -1) },
        ]),
        EditorView.updateListener.of((u) => this.onUpdate(u)),
        EditorView.domEventHandlers({
          focus: (e, v) => { setTimeout(() => v.dispatch({ effects: setFocus.of(true) })); },
          blur: (e, v) => { setTimeout(() => { if (!v.hasFocus) v.dispatch({ effects: setFocus.of(false) }); }); },
          beforeinput: (e) => {
            if (e.inputType === 'historyUndo') { e.preventDefault(); this.undo(); return true; }
            if (e.inputType === 'historyRedo') { e.preventDefault(); this.redo(); return true; }
            return false;
          },
        }),
        EditorView.scrollMargins.of(() => ctx.margins()),
      ],
    });
  }

  onUpdate(u) {
    for (const tr of u.transactions) {
      if (tr.docChanged && this.ctx.onWrite) {
        // 書いた字数（空白・改行を除く。消した分は差し引く）
        const n = (x) => x.replace(/\s/g, '').length - (x.match(/[\uD800-\uDBFF]/g) || []).length;
        let d = 0;
        tr.changes.iterChanges((fa, ta, fb, tb, ins) => { d += n(ins.toString()) - n(tr.startState.doc.sliceString(fa, ta)); });
        if (d) this.ctx.onWrite(d);
      }
      if (!tr.docChanged || tr.annotation(fromHistory)) continue;
      const kind = tr.isUserEvent('input.type') ? 'ins' : tr.isUserEvent('delete') ? 'del' : tr.isUserEvent('input.table') ? 'table' : 'other';
      const now = Date.now();
      const last = this.done[this.done.length - 1];
      const inverse = tr.changes.invert(tr.startState.doc);
      if (last && kind !== 'other' && last.kind === kind && now - last.time < 1200) {
        last.changes = last.changes.compose(tr.changes);
        last.inverse = inverse.compose(last.inverse);
        last.selAfter = tr.state.selection;
        last.time = now;
      } else {
        this.done.push({ changes: tr.changes, inverse, selBefore: tr.startState.selection, selAfter: tr.state.selection, kind, time: now });
        if (this.done.length > 300) this.done.shift();
      }
      this.undone = [];
    }
    if (u.docChanged) this.ctx.onChange();
    if (u.docChanged || u.selectionSet || u.focusChanged) this.ctx.onSelection(u);
  }

  get value() { return this.view.state.doc.toString(); }
  get composing() { return this.view.composing; }
  get hasFocus() { return this.view.hasFocus; }
  get selection() { const r = this.view.state.selection.main; return { from: r.from, to: r.to }; }
  get canUndo() { return this.done.length > 0; }
  get canRedo() { return this.undone.length > 0; }

  setValue(text) {
    this.done = [];
    this.undone = [];
    const ro = this.readOnly;
    this.view.setState(this.makeState(text));
    if (ro) this.setReadOnly(true);
  }
  setReadOnly(on) {
    this.readOnly = on;
    this.view.dispatch({ effects: this.ro.reconfigure(on ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []) });
  }
  focus() { this.view.focus(); }
  blur() { this.view.contentDOM.blur(); }
  refresh() { this.view.dispatch({ effects: refresh.of(null) }); }
  setRaw(on) { this.view.dispatch({ effects: setRaw.of(on) }); }
  setFind(matches, cur) { this.view.dispatch({ effects: setFind.of(matches.map((m, i) => ({ s: m.s, e: m.e, cur: i === cur }))) }); }
  select(from, to) { this.view.dispatch({ selection: { anchor: from, head: to } }); }
  scrollTo(pos, y = 'center') { this.view.dispatch({ effects: EditorView.scrollIntoView(pos, { y, yMargin: 90 }) }); }

  /**
   * 定型文の挿入。{} = 選択中の文字（なければカーソル位置）、{|} = 挿入後のカーソル位置
   */
  snippet(tpl) {
    const st = this.view.state;
    const { from, to } = st.selection.main;
    const sel = st.sliceDoc(from, to);
    let out = '';
    let slot = -1;
    let caret = -1;
    for (let i = 0; i < tpl.length;) {
      if (tpl.startsWith('{|}', i)) { caret = out.length; i += 3; }
      else if (slot < 0 && tpl.startsWith('{}', i)) { slot = out.length; out += sel; i += 2; }
      else out += tpl[i++];
    }
    const at = caret >= 0 ? caret : slot >= 0 && !sel ? slot : out.length;
    this.view.dispatch({ changes: { from, to, insert: out }, selection: { anchor: from + at }, scrollIntoView: true, userEvent: 'input.snippet' });
  }

  // 元に戻す・やり直すときは、変更した場所が見えるようにスクロールする
  // （表のセルの編集はエディタのカーソルを動かしていないので、カーソルは動かさない）
  undo() {
    const e = this.done.pop();
    if (!e) return;
    this.applyHistory(e.inverse, e.kind === 'table' ? null : e.selBefore);
    this.undone.push(e);
  }
  redo() {
    const e = this.undone.pop();
    if (!e) return;
    this.applyHistory(e.changes, e.kind === 'table' ? null : e.selAfter);
    this.done.push(e);
  }
  applyHistory(changes, selection) {
    let at = null;
    changes.iterChangedRanges((fa, ta, fb) => { if (at === null) at = fb; });
    const spec = { changes, annotations: fromHistory.of(true) };
    if (selection) spec.selection = selection;
    if (at !== null) spec.effects = EditorView.scrollIntoView(at, { y: 'center' });
    this.view.dispatch(spec);
  }

  /** プログラムからの書き換え（置換など）。履歴は 1 回分 */
  replace(from, to, text, select = true) {
    const end = from + text.length;
    this.view.dispatch({ changes: { from, to, insert: text }, selection: select ? { anchor: from, head: end } : { anchor: end }, userEvent: 'input.replace' });
  }
  /** 全体を置き換える（実際には変わった範囲だけを差し替える） */
  setAll(text) {
    const old = this.value;
    if (old === text) return;
    let p = 0;
    const max = Math.min(old.length, text.length);
    while (p < max && old.charCodeAt(p) === text.charCodeAt(p)) p++;
    let s = 0;
    while (s < max - p && old.charCodeAt(old.length - 1 - s) === text.charCodeAt(text.length - 1 - s)) s++;
    this.view.dispatch({ changes: { from: p, to: old.length - s, insert: text.slice(p, text.length - s) }, userEvent: 'input.replace' });
  }
  insertAround(before, after = '') {
    const { from, to } = this.selection;
    const sel = this.view.state.sliceDoc(from, to);
    this.view.dispatch({
      changes: { from, to, insert: before + sel + after },
      selection: { anchor: from + before.length, head: from + before.length + sel.length },
      userEvent: 'input.replace',
    });
  }
  toggleTask() {
    const st = this.view.state;
    const line = st.doc.lineAt(st.selection.main.head);
    let m;
    let next;
    if ((m = /^(\s*[-*+] )\[.\] ?/.exec(line.text))) next = m[1] + line.text.slice(m[0].length);
    else if ((m = /^(\s*[-*+] )/.exec(line.text))) next = m[1] + '[ ] ' + line.text.slice(m[0].length);
    else { m = /^\s*/.exec(line.text); next = m[0] + '- [ ] ' + line.text.slice(m[0].length); }
    this.view.dispatch({ changes: { from: line.from, to: line.to, insert: next }, selection: { anchor: line.from + next.length }, userEvent: 'input.replace' });
  }

  /** 改行。リストの中ならリスト記号を続ける（空の項目ならリストを終える） */
  enter(view) {
    const st = view.state;
    const r = st.selection.main;
    const line = st.doc.lineAt(r.head);
    const m = /^([ \t]*(?:>[ \t]?)*[ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+)(\[.\][ \t]+)?/.exec(line.text);
    if (r.empty && m && r.head >= line.from + m[0].length) {
      if (r.head === line.to && !line.text.slice(m[0].length).trim()) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: '' }, userEvent: 'delete' });
        return true;
      }
      const marker = m[3] ? String(Number(m[3]) + 1) + m[4] : m[2];
      const insert = '\n' + m[1] + marker + m[5] + (m[6] ? '[ ] ' : '');
      view.dispatch({ changes: { from: r.from, to: r.to, insert }, selection: { anchor: r.from + insert.length }, scrollIntoView: true, userEvent: 'input' });
      return true;
    }
    view.dispatch({ ...st.replaceSelection('\n'), scrollIntoView: true, userEvent: 'input' });
    return true;
  }
  indent(view, dir) {
    const st = view.state;
    const line = st.doc.lineAt(st.selection.main.head);
    if (dir > 0) {
      if (!LIST.test(line.text)) { view.dispatch({ ...st.replaceSelection('\t'), userEvent: 'input' }); return true; }
      view.dispatch({ changes: { from: line.from, insert: '\t' }, userEvent: 'input.indent' });
    } else {
      const m = /^(\t| {1,4})/.exec(line.text);
      if (m) view.dispatch({ changes: { from: line.from, to: line.from + m[0].length }, userEvent: 'delete.indent' });
    }
    return true;
  }
}
