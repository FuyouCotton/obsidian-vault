// ローカル確認用のデモ。Google にはつながず、メモリ上の架空の vault で動く。
// 本番の drive.js と同じ形の関数を持つ。
import { FOLDER } from './drive.js';
import { AuthError } from './auth.js';

const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 100;
let expired = false;
let changeLog = [];
let tick = 1;

const svg = (hue, label) => `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},45%,88%)"/><stop offset="1" stop-color="hsl(${hue + 30},35%,70%)"/></linearGradient></defs>
<rect width="800" height="500" fill="url(#g)"/>
<path d="M0 380 L180 240 L320 330 L470 190 L800 400 L800 500 L0 500Z" fill="hsl(${hue},25%,45%)" opacity=".55"/>
<circle cx="620" cy="120" r="54" fill="#fff" opacity=".8"/>
<text x="40" y="70" font-family="sans-serif" font-size="34" fill="#1b2332" opacity=".7">${label}</text></svg>`;

const WELCOME = `---
title: ようこそ
概要: デモ vault の使い方。編集・リンク・チェックリスト・画像・表を試せる
活性度: 5
tags:
  - デモ
  - obsidian
created: 2026-12-18
aliases: [はじめに]
---

# ようこそ 👋

これは**ローカル確認用のデモ vault** です。Google には接続していません。

> [!tip] 試してみること
> - 右上の ✏️ で編集、👁 で表示に戻る
> - [[日記/2026-12-18|今日の日記]] や [[アイデア]] をタップ
> - 存在しない [[まだないノート]] をタップすると作成できる

## チェックリスト
- [x] ファイル一覧を開く
- [ ] ==ハイライト== や ~~取り消し線~~ を見る
- [ ] #タグ をタップして全文検索
	- [ ] 入れ子のタスク

## ルビ

｜吾輩《わがはい》は猫である。名前はまだ無い。
漢字《かんじ》だけなら｜も不要。《《傍点》》も使える。

## 画像
![[風景.svg|360]]

## 表
| 機能 | 状態 |
| :-- | :-: |
| 自動保存 | ✅ |
| 競合チェック | ✅ |
| 長い説明 | 表のセルに長い文章が入っている場合は、画面の幅に合わせてセルの中で折り返して表示します。 |

> [!warning]- 折りたたみコールアウト
> 中身はタップで開く。

\`インラインコード\` と脚注[^1]。%%このコメントは表示されない%%

\`\`\`js
console.log('コードブロック');
\`\`\`

[^1]: 脚注の本文。
`;

const DIARY = `---
date: 2026-12-18
概要: 晴れ。午後に川沿いを散歩した
活性度: 4
mood: ☀️
---
# 2026-12-18

朝、[[ようこそ]] を読んだ。
午後は #散歩 に出た。

![[添付/散歩道.svg]]
`;

// 改行が CRLF のファイル（保存しても CRLF のまま残るかの確認用）
const IDEA = '---\r\n概要: 改行コードが CRLF のファイル（保存しても CRLF のまま）\r\n活性度: 2\r\n---\r\n# アイデア\r\n\r\n- 改行コード CRLF のファイル\r\n- 保存しても CRLF のまま\r\n\r\n関連: [[ようこそ]]\r\n';

function build() {
  const files = new Map();
  const add = (name, parent, content, mimeType) => {
    const id = 'f' + seq++;
    const f = { id, name, parents: [parent], mimeType: mimeType || (content == null ? FOLDER : 'text/markdown'), modifiedTime: new Date().toISOString() };
    if (content != null) { f.bytes = typeof content === 'string' ? enc.encode(content) : content; f.md5Checksum = 'h' + Math.random().toString(36).slice(2); f.size = String(f.bytes.length); }
    files.set(id, f);
    return id;
  };
  const root = 'root-vault';
  files.set(root, { id: root, name: 'obsidian vault', mimeType: FOLDER, parents: ['root'] });
  const diary = add('日記', root);
  const proj = add('プロジェクト', root);
  const att = add('添付', root);
  const hidden = add('.obsidian', root);
  add('app.json', hidden, '{}', 'application/json');
  add('ようこそ.md', root, '\uFEFF' + WELCOME); // BOM 付き
  add('2026-12-18.md', diary, DIARY);
  add('2026-12-17.md', diary, '# 2026-12-17\n\n雨。読書。\n');
  add('アイデア.md', proj, IDEA);
  add('買い物リスト.md', proj, '---\n概要: 週末に買うもの\n---\n- [ ] 牛乳\n- [ ] パン\n- [x] コーヒー豆\n');
  const sub = add('アーカイブ', proj);
  add('古いメモ.md', sub, '昔のメモ。\n');
  add('風景.svg', att, svg(205, 'landscape'), 'image/svg+xml');
  add('散歩道.svg', att, svg(140, 'walk'), 'image/svg+xml');
  return files;
}

let files = build();
const pub = (f) => { const { bytes, ...m } = f; return { ...m }; };
const log = (f, removed = false) => changeLog.push({ t: tick++, fileId: f.id, removed, file: removed ? undefined : pub(f) });
const guard = async (ms = 120) => { await sleep(ms + Math.random() * 120); if (expired) throw new AuthError(); };
const touch = (f) => { f.modifiedTime = new Date().toISOString(); f.md5Checksum = 'h' + Math.random().toString(36).slice(2); };

export const demoDrive = {
  async about() { await guard(); return { user: { emailAddress: 'demo@example.com', displayName: 'デモ' } }; },
  async findFolder(name) { await guard(); return [...files.values()].filter((f) => f.name === name && f.mimeType === FOLDER).map(pub); },
  async listTree(rootId) {
    await guard(300);
    const out = [];
    const walk = (pid) => {
      for (const f of files.values()) {
        if (f.parents?.[0] !== pid || f.trashed || f.name.startsWith('.')) continue;
        out.push(pub(f));
        if (f.mimeType === FOLDER) walk(f.id);
      }
    };
    walk(rootId);
    return out;
  },
  async startPageToken() { await guard(); return String(tick); },
  async changes(token) {
    await guard();
    const t = Number(token);
    return { changes: changeLog.filter((c) => c.t >= t), newStartPageToken: String(tick) };
  },
  async meta(id) { await guard(); const f = files.get(id); if (!f) throw new Error('404'); return pub(f); },
  async download(id) { await guard(200); const b = files.get(id).bytes; return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
  async downloadBlob(id) { await guard(200); const f = files.get(id); return new Blob([f.bytes], { type: f.mimeType }); },
  async upload(id, bytes) { await guard(400); const f = files.get(id); f.bytes = new Uint8Array(bytes); f.size = String(bytes.length); touch(f); log(f); return pub(f); },
  async create(name, parentId, bytes) {
    await guard(300);
    const id = 'f' + seq++;
    const f = { id, name, parents: [parentId], mimeType: 'text/markdown', bytes: new Uint8Array(bytes), size: String(bytes.length) };
    touch(f);
    files.set(id, f);
    log(f);
    return pub(f);
  },
  async patch(id, body, params = {}) {
    await guard();
    const f = files.get(id);
    if (body.name) f.name = body.name;
    if ('trashed' in body) f.trashed = body.trashed;
    if (params.addParents) f.parents = [params.addParents];
    log(f, !!f.trashed);
    return pub(f);
  },
  trash(id) { return this.patch(id, { trashed: true }); },
  untrash(id) { return this.patch(id, { trashed: false }); },
  rename(id, name) { return this.patch(id, { name }); },
  move(id, from, to) { return this.patch(id, {}, { addParents: to, removeParents: from }); },
  async fullText(text) {
    await guard(300);
    const dec = new TextDecoder();
    return [...files.values()].filter((f) => f.bytes && !f.trashed && dec.decode(f.bytes).toLowerCase().includes(text.toLowerCase())).map((f) => f.id);
  },

  // ---- デモ専用：状況の再現 ----
  simulateRemoteEdit(id) {
    const f = files.get(id);
    if (!f) return;
    const text = new TextDecoder().decode(f.bytes);
    f.bytes = enc.encode(text + '\n（PC の Obsidian で追記された行）\n');
    touch(f);
    log(f);
  },
  simulateExpire() { expired = true; },
  relogin() { expired = false; },
  bytesOf(id) { return files.get(id)?.bytes; },
};
