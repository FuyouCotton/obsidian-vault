// ファイル内容を「一切変換しない」ための処理。
// ・UTF-8 は fatal で厳密にデコード（不正なバイト列なら編集不可にする）
// ・BOM は保持して保存時に付け直す
// ・textarea は改行を LF に正規化してしまうため、保存時は
//   「元の生文字列のうち、ユーザが変えた範囲だけ」を差し替える。
//   変えていない部分の改行コード（CRLF / LF / 混在）はバイト単位でそのまま残る。

const BOM = '\uFEFF';

/** ArrayBuffer → 文書。UTF-8 として不正なら null を返す */
export function decode(buf) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
  const bom = text.startsWith(BOM);
  const raw = bom ? text.slice(1) : text;
  return { raw, bom, eol: detectEol(raw) };
}

/** 文書 → 保存用バイト列 */
export function encode(raw, bom) {
  return new TextEncoder().encode((bom ? BOM : '') + raw);
}

/** textarea と同じ規則で改行を LF にそろえる（表示・編集用） */
export function normalize(raw) {
  return raw.replace(/\r\n?/g, '\n');
}

/** 新しく入力された改行に使う改行コード（多い方） */
export function detectEol(raw) {
  const crlf = (raw.match(/\r\n/g) || []).length;
  const lf = (raw.match(/\n/g) || []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

/** 正規化後の位置 n を、生文字列上の位置に変換する */
function mapIndex(raw, n) {
  let i = 0;
  let j = 0;
  while (j < n && i < raw.length) {
    if (raw.charCodeAt(i) === 13 && raw.charCodeAt(i + 1) === 10) i += 2;
    else i += 1;
    j += 1;
  }
  return i;
}

/**
 * 編集結果を生文字列に反映する。
 * raw: 元の生文字列 / newNorm: textarea の現在値
 * 変更がなければ raw をそのまま返す（===）。
 */
export function applyEdit(raw, newNorm, eol) {
  const oldNorm = normalize(raw);
  if (oldNorm === newNorm) return raw;
  const max = Math.min(oldNorm.length, newNorm.length);
  let p = 0;
  while (p < max && oldNorm.charCodeAt(p) === newNorm.charCodeAt(p)) p++;
  let s = 0;
  while (
    s < max - p &&
    oldNorm.charCodeAt(oldNorm.length - 1 - s) === newNorm.charCodeAt(newNorm.length - 1 - s)
  ) s++;
  const rawStart = mapIndex(raw, p);
  const rawEnd = mapIndex(raw, oldNorm.length - s);
  let mid = newNorm.slice(p, newNorm.length - s);
  if (eol === '\r\n') mid = mid.replace(/\n/g, '\r\n');
  let left = raw.slice(0, rawStart);
  const right = raw.slice(rawEnd);
  // 単独の CR の直後に LF が来ると 1 つの改行（CRLF）に化けるため、その CR だけ改行コードに置き換える
  while (left.endsWith('\r') && (mid + right).startsWith('\n')) {
    left = left.slice(0, -1);
    mid = eol + mid;
  }
  return left + mid + right;
}

/** 文字数（書記素単位）。改行・空白の扱いを選べる */
const seg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('ja', { granularity: 'grapheme' }) : null;
export function countChars(text, { noSpace = false } = {}) {
  const t = noSpace ? text.replace(/\s+/g, '') : text.replace(/\n/g, '');
  if (!seg) return [...t].length;
  let n = 0;
  for (const _ of seg.segment(t)) n++;
  return n;
}
