// 検索・置換の補助（正規表現オン・オフ、$1 などの展開）
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function buildRegex(query, { regex, cs }) {
  if (!query) return null;
  try {
    return new RegExp(regex ? query : escRe(query), 'gm' + (cs ? '' : 'i'));
  } catch {
    return 'invalid';
  }
}

export function findAll(text, re) {
  const out = [];
  if (!re || re === 'invalid') return out;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) && out.length < 5000) {
    if (m[0] === '') { re.lastIndex++; continue; }
    out.push({ s: m.index, e: m.index + m[0].length, m });
  }
  return out;
}

/** $1 $& $<name> $$ を展開（正規表現オンのときのみ） */
export function expand(repl, m, useRegex) {
  if (!useRegex) return repl;
  return repl.replace(/\$(\$|&|\d{1,2}|<[^>]+>)/g, (all, k) => {
    if (k === '$') return '$';
    if (k === '&') return m[0];
    if (k[0] === '<') return m.groups?.[k.slice(1, -1)] ?? '';
    const n = Number(k);
    return n < m.length ? m[n] ?? '' : all;
  });
}
