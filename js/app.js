import * as auth from './auth.js';
import { drive as realDrive } from './drive.js';
import * as db from './db.js';
import { Vault, isFolder, isMd, IMG_RE, baseName } from './vault.js';
import { Renderer, esc, toggleTaskLine, splitFrontmatter, parseProps } from './md.js';
import { buildRegex, findAll, expand } from './find.js';
import { decode, encode, normalize, applyEdit, countChars } from './text.js';

// ===== 準備 =====
const DEMO = new URLSearchParams(location.search).has('demo');
// この PC や同じ Wi-Fi 内（開発中の確認）かどうか
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(location.hostname);
let drive = realDrive;
if (DEMO) {
  drive = (await import('./demo.js')).demoDrive;
  // デモの vault は読み込むたびに作り直されるので、キャッシュも毎回まっさらにする
  await new Promise((r) => { const q = indexedDB.deleteDatabase('obsidian-drive-demo'); q.onsuccess = q.onerror = q.onblocked = r; });
  db.useDatabase('obsidian-drive-demo');
}
const session = DEMO
  ? { signedIn: () => true, everSignedIn: () => true, preload: async () => {}, login: async () => drive.relogin(), signOut: () => { location.href = location.pathname; } }
  : { signedIn: auth.isSignedIn, everSignedIn: auth.hasEverSignedIn, preload: auth.preload, login: auth.login, signOut: auth.signOut };

const AUTOSAVE_MS = 3000;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const ic = (name, cls = '') => `<svg class="ic ${cls}"><use href="#i-${name}"/></svg>`;
const ls = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem('od.' + k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem('od.' + k, JSON.stringify(v)),
};
const vaultName = () => ls.get('vaultName', null) || window.APP_CONFIG?.vaultFolderName || 'obsidian vault';
const isAuthErr = (e) => e?.name === 'AuthError';
const isOffline = (e) => e?.name === 'NetError' && e.message === 'offline';
const sameVersion = (doc, meta) => (doc.md5 && meta.md5Checksum ? doc.md5 === meta.md5Checksum : doc.modifiedTime === meta.modifiedTime);

const vault = new Vault();
const S = {
  pageToken: null,
  syncing: false,
  lastSync: 0,
  email: '',
  tab: 'files',
  expanded: new Set(ls.get('expanded', [])),
  newParent: ls.get('newParent', null),
  needLogin: false,
  drafts: new Set(),
  countMode: ls.get('countMode', 'body'),
  info: new Map(), // id -> { sum: 概要, img: 最初の画像, act: 活性度 }
  stars: new Set(ls.get('stars', [])),
};
const sumKey = () => ls.get('sumKey', '概要');
const actKey = () => ls.get('actKey', '活性度');
const infoKey = () => `${sumKey()}|${actKey()}|2`;
const FONT_SIZES = [14, 15, 16, 17, 18];
const fontSize = () => ls.get('fontSize', 15);
function applyFontSize() {
  document.documentElement.style.setProperty('--fs', fontSize() + 'px');
  if (typeof ed !== 'undefined' && ed) ed.view.requestMeasure();
}
const THEMES = { auto: '端末に合わせる', light: 'ライト', dark: 'ダーク' };
const theme = () => ls.get('theme', 'auto');
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = theme() === 'dark' || (theme() === 'auto' && darkMQ.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]').content = dark ? '#151b25' : '#dfe7ee';
}
darkMQ.addEventListener?.('change', applyTheme);
const DEFAULT_SNIPS = [
  { label: 'ルビ', icon: '', text: '｜{}《{|}》' },
  { label: '「」', icon: '', text: '「{}」' },
  { label: '『』', icon: '', text: '『{}』' },
  { label: '……', icon: '', text: '……' },
  { label: '――', icon: '', text: '――' },
];
const snips = () => ls.get('snips', DEFAULT_SNIPS);
const prefetchOn = () => ls.get('prefetch', true);
/** 開いているノート */
let cur = null;

const renderer = new Renderer({
  resolve: (t) => (t.startsWith('#') ? true : !!vault.resolve(t, cur?.id)),
  isImage: (t) => IMG_RE.test(t.split('#')[0].split('|')[0].trim()),
});

// 編集部品（CodeMirror）は一覧の表示を待たせないよう、あとから読み込む
let ed = null;
const edReady = import('./live.js').then(({ LiveEditor }) => {
  ed = new LiveEditor($('#edit-wrap'), {
    render: (src) => renderer.render(src),
    hydrate: (el) => hydrateImages(el),
    exists: (t) => t.startsWith('#') || !!vault.resolve(t, cur?.id),
    imageUrl: async (t) => { const f = vault.resolve(t, cur?.id); return f ? imageUrl(f) : null; },
    onLink: (t) => followLink(t),
    onTag: (t) => openTag(t),
    onChange: () => onEdit(),
    onWrite: (n) => { if (cur && !cur.readOnly && cur.base) addWritten(n); },
    onSelection: (u) => {
      if (cur && ed?.hasFocus) {
        cur.touched = true;
        // 入力中のスクロールは CodeMirror に任せる（ここでも動かすと二重にスクロールして上下にガクガクする）。
        // フォーカスが入った瞬間は、まだタップした位置が反映されていない（前のカーソル位置のまま）ので動かさない
        if (u.selectionSet && !u.docChanged && !u.focusChanged) revealSoon();
      }
      updateCount();
      updateUndo();
    },
    onCellFocus: () => { revealSoon(); },
    // CodeMirror がカーソルを見える位置へスクロールするときの余白。
    // 上は見出しバー、下は「キーボードの上に浮いている下のバー」の上端までを見える範囲として渡す
    // （CodeMirror は下の余白を innerHeight から測るので、その差に直す）。
    margins: () => {
      const vv = window.visualViewport;
      const visTop = vv ? vv.offsetTop : 0;
      const head = ($('#findbar').hidden ? $('.note-top') : $('#findbar')).getBoundingClientRect().bottom;
      const barTop = $('#note-bar').getBoundingClientRect().top;
      return { top: Math.max(visTop, head) + 12, bottom: Math.max(0, innerHeight - barTop + 16) };
    },
  });
  return ed;
});

// ===== 画面切り替え =====
function show(name) {
  $$('.screen').forEach((s) => s.classList.toggle('on', s.id === 's-' + name));
}
function setTab(tab) {
  S.tab = tab;
  $$('.panel').forEach((p) => (p.hidden = p.dataset.tab !== tab));
  $$('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.go === tab));
  if (tab === 'recent') renderRecent();
  if (tab === 'settings') renderSettings();
  if (tab === 'search') { updateCacheCount(); setTimeout(() => $('#q').focus(), 50); }
  window.scrollTo(0, 0);
}

// ===== トースト・シート =====
let toastTimer;
function toast(text, icon = 'info', action) {
  const t = $('#toast');
  t.innerHTML = `${ic(icon)}<span>${esc(text)}</span>${action ? `<button>${action.icon ? ic(action.icon) : ''}${esc(action.label)}</button>` : ''}`;
  if (action) t.querySelector('button').onclick = () => { hide(); action.run(); };
  t.hidden = false;
  requestAnimationFrame(() => t.classList.add('in'));
  clearTimeout(toastTimer);
  const hide = () => { t.classList.remove('in'); setTimeout(() => (t.hidden = true), 200); };
  toastTimer = setTimeout(hide, action ? 5000 : 2200);
}

function sheet({ title, icon, html = '', actions = [], onMount }) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'sheet-back';
    back.innerHTML = `<div class="sheet" role="dialog" aria-label="${esc(title || '')}"><div class="grab"></div>${title ? `<div class="sheet-title">${icon ? ic(icon) : ''}<span>${esc(title)}</span></div>` : ''}<div class="sheet-body">${html}</div>${actions.length ? `<div class="sheet-actions">${actions.map((a, i) => `<button class="btn ${a.tone || ''}" data-i="${i}">${a.icon ? ic(a.icon) : ''}<span>${esc(a.label)}</span></button>`).join('')}</div>` : ''}</div>`;
    let done = false;
    const close = (v) => {
      if (done) return;
      done = true;
      back.classList.remove('in');
      setTimeout(() => back.remove(), 220);
      resolve(v);
    };
    back.addEventListener('click', (e) => {
      if (e.target === back) return close(null);
      const b = e.target.closest('[data-i]');
      if (b) { actions[b.dataset.i].tap?.(); close(actions[b.dataset.i].value); }
    });
    document.body.appendChild(back);
    requestAnimationFrame(() => back.classList.add('in'));
    onMount?.(back, close);
  });
}

function promptSheet({ title, icon, value = '', placeholder = '', okLabel = '保存', okIcon = 'check' }) {
  let input;
  return sheet({
    title, icon,
    html: `<form class="field"><input value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="done"></form>`,
    actions: [{ label: okLabel, icon: okIcon, tone: 'primary', value: 'ok' }],
    onMount: (el, close) => {
      input = $('input', el);
      input.focus();
      input.select();
      $('form', el).onsubmit = (e) => { e.preventDefault(); close('ok'); };
    },
  }).then((v) => (v === 'ok' ? input.value : null));
}

// ===== ログイン切れ =====
function needLogin() {
  S.needLogin = true;
  $('#banner').hidden = false;
  setSyncState('auth');
  if (cur?.dirty) setStatus('auth');
}
// 期限切れなら自動でログインし直す。できないときだけ「再ログイン」を出す
let renewing = false;
async function renewLogin() {
  if (DEMO) { needLogin(); return; }
  if (renewing) return;
  renewing = true;
  setSyncState('syncing');
  const idle = () => !cur && !document.hidden && !session.signedIn() && !$('.sheet')
    && !document.activeElement?.matches('input, textarea, [contenteditable="true"]');
  const left = idle() && await auth.silentLogin(idle);
  renewing = false;
  if (!left && !session.signedIn()) needLogin();
}
async function doLogin() {
  // standalone ではページ遷移するので、先に編集中の内容を確実に退避する
  if (!DEMO && (auth.isStandalone() || !window.google?.accounts)) {
    await flushDraft();
    sessionStorage.setItem('od.resume', JSON.stringify({ noteId: cur?.id, mode: cur?.mode }));
  }
  try {
    await session.login();
  } catch (e) {
    toast('ログインできませんでした', 'alert');
    return;
  }
  afterLogin();
}
function afterLogin() {
  S.needLogin = false;
  $('#banner').hidden = true;
  if ($('#s-login').classList.contains('on')) { show('home'); renderTree(); }
  fetchAbout();
  sync();
  if (cur?.dirty) { cur.conflict ? setStatus('conflict') : save(); }
}
async function fetchAbout() {
  try {
    const a = await drive.about();
    S.email = a.user?.emailAddress || '';
    auth.setHint(S.email);
  } catch {}
}

// ===== 同期 =====
function setSyncState(s) {
  const b = $('#sync-btn');
  b.dataset.state = s;
  const icon = { ok: 'cloud-check', syncing: 'sync', error: 'cloud-off', offline: 'cloud-off', auth: 'key' }[s];
  b.innerHTML = ic(icon);
}

async function saveIndex() {
  await db.put('kv', 'index', {
    vaultName: vaultName(), rootId: vault.rootId, rootName: vault.rootName, files: vault.list(),
    pageToken: S.pageToken, syncedAt: S.lastSync, email: S.email,
  });
}

async function sync({ full = false } = {}) {
  if (S.syncing || !session.signedIn()) { if (!session.signedIn()) needLogin(); return; }
  S.syncing = true;
  setSyncState('syncing');
  try {
    if (full || !vault.rootId || !S.pageToken) {
      const folders = await drive.findFolder(vaultName());
      if (!folders.length) {
        vault.load(null, []);
        renderTree();
        setSyncState('error');
        return;
      }
      const root = folders[0];
      const token = await drive.startPageToken(); // 取得前に控えておけば取りこぼさない
      const files = await drive.listTree(root.id);
      vault.load(root.id, files, root.name);
      S.pageToken = token;
    } else {
      const { changes, newStartPageToken } = await drive.changes(S.pageToken);
      if (changes.length) {
        const { newFolders, touched } = vault.applyChanges(changes);
        for (const id of newFolders) {
          const sub = await drive.listTree(id);
          sub.forEach((f) => vault.upsert(f));
        }
        if (newFolders.length) vault.reindex();
        if (cur && touched.has(cur.id)) checkOpenNote();
      }
      S.pageToken = newStartPageToken || S.pageToken;
    }
    S.lastSync = Date.now();
    await saveIndex();
    renderTree();
    if (prefetchOn()) setTimeout(() => cacheAll({ quiet: true }), 300);
    if (S.tab === 'search') updateCacheCount();
    setSyncState('ok');
  } catch (e) {
    if (isAuthErr(e)) needLogin();
    else setSyncState(isOffline(e) ? 'offline' : 'error');
    if (!isAuthErr(e) && !isOffline(e)) console.error(e);
  } finally {
    S.syncing = false;
  }
}

/** 開いているノートが他の端末で変わったとき */
async function checkOpenNote() {
  const c = cur;
  if (!c?.base || c.saving) return;
  const f = vault.get(c.id);
  if (!f) { toast('このノートは移動または削除されました', 'alert'); return; }
  if (sameVersion(c.base, f)) return;
  if (c.dirty) {
    toast('他の端末で更新されています', 'alert');
    return;
  }
  try {
    const doc = await fetchDoc(c.id, f);
    if (cur !== c || c.dirty) return;
    loadDoc(doc, null, true);
    toast('最新の内容に更新', 'sync');
  } catch {}
}

// ===== ツリー =====
function renderTree() {
  $('#vault-name').textContent = vault.rootName || vaultName();
  const el = $('#tree');
  const q = $('#filter').value.trim().toLowerCase();
  if (!vault.rootId) {
    el.innerHTML = S.syncing || !S.lastSync
      ? `<div class="skeleton" style="padding:10px"><i></i><i></i><i></i><i></i><i></i></div>`
      : `<div class="empty">${ic('folder')}<span>${esc(vaultName())}</span><button class="btn sm" data-go-settings>${ic('settings')}<span>設定</span></button></div>`;
    return;
  }
  if (q) {
    const hits = vault.mdFiles()
      .filter((f) => vault.path(f.id).toLowerCase().includes(q))
      .sort((a, b) => {
        const an = a.name.toLowerCase().includes(q) ? 0 : 1;
        const bn = b.name.toLowerCase().includes(q) ? 0 : 1;
        return an - bn || a.name.length - b.name.length;
      })
      .slice(0, 300);
    el.innerHTML = hits.map((f) => fileRow(f, 0, true)).join('') || `<div class="empty">${ic('search')}</div>`;
    observeThumbs(el);
    return;
  }
  const html = branch(vault.rootId, 0);
  el.innerHTML = html || `<div class="empty">${ic('file-plus')}</div>`;
  observeThumbs(el);
  $('#new-folder-name').textContent = folderLabel(S.newParent);
}
function branch(pid, d) {
  return vault.childrenOf(pid).filter((f) => isFolder(f) || isMd(f))
    .map((f) => (isFolder(f) ? folderRow(f, d) : fileRow(f, d))).join('');
}
function folderRow(f, d) {
  const open = S.expanded.has(f.id);
  const n = vault.mdCount.get(f.id) || 0;
  return `<div class="node"><button class="row folder${open ? ' open' : ''}" data-folder="${f.id}" style="--d:${d}">${ic('chevron-right', 'chev')}${ic('folder', 'lead')}<span class="name">${esc(f.name)}</span><span class="count${n ? '' : ' zero'}">${n}</span></button>${open ? `<div class="kids">${branch(f.id, d + 1)}</div>` : ''}</div>`;
}
function fileRow(f, d, withPath = false, extra = '') {
  const dir = vault.dirOf(f.id);
  const info = S.info.get(f.id);
  const img = info?.img && vault.resolve(info.img, f.id);
  const thumb = img && IMG_RE.test(img.name) ? `<span class="thumb" data-thumb="${img.id}">${ic('image')}</span>` : '';
  const star = S.stars.has(f.id) ? ic('star-fill', 'star') : '';
  // ツリーでは開閉の矢印ぶんの空きを入れて、フォルダと名前の始まりを揃える
  return `<div class="row file${cur?.id === f.id ? ' active' : ''}${info?.sum ? ' rich' : ''}" style="--d:${d}" data-file="${f.id}">${withPath ? '' : '<span class="chev-sp"></span>'}${ic('file', 'lead')}<span class="name"><span class="nm">${esc(baseName(f.name))}${star}</span>${withPath && dir ? `<small>${esc(dir)}</small>` : ''}${info?.sum ? `<small class="sum">${esc(info.sum)}</small>` : ''}</span>${thumb}${extra}${S.drafts.has(f.id) ? '<span class="dot" title="未保存"></span>' : ''}<button class="more" data-more="${f.id}" aria-label="操作">${ic('more')}</button></div>`;
}
function folderLabel(id) {
  if (!id || id === vault.rootId || !vault.get(id)) return '/';
  return vault.get(id).name;
}

// ===== ファイル操作 =====
function sanitizeName(name) {
  return name.replace(/\.md$/i, '').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim();
}
function uniqueName(parentId, name) {
  const taken = new Set(vault.childrenOf(parentId).map((f) => f.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  const stem = name.replace(/\.md$/i, '');
  for (let i = 1; ; i++) if (!taken.has(`${stem} ${i}.md`.toLowerCase())) return `${stem} ${i}.md`;
}

async function createNote(rawName, parentId, content = '') {
  const name = sanitizeName(rawName);
  if (!name) return null;
  const parent = parentId && vault.get(parentId) ? parentId : vault.rootId;
  const file = uniqueName(parent, name + '.md');
  try {
    const res = await drive.create(file, parent, encode(content, false));
    vault.upsert(res);
    vault.reindex();
    await db.put('content', res.id, { raw: content, bom: false, eol: '\n', md5: res.md5Checksum, modifiedTime: res.modifiedTime, mimeType: res.mimeType });
    setInfo(res.id, content);
    saveIndex();
    renderTree();
    return res;
  } catch (e) {
    handleErr(e);
    return null;
  }
}

// vault の一番上からのパス（PC の Obsidian の「パスをコピー」と同じ形）
const copyPathAction = (id) => ({ label: 'パスをコピー', icon: 'link', value: 'copied', tap: () => copyText(vault.path(id)) });

async function fileMenu(id) {
  const f = vault.get(id);
  if (!f) return;
  const v = await sheet({
    title: baseName(f.name), icon: 'file',
    actions: [
      starAction(id),
      copyPathAction(id),
      { label: '名前を変更', icon: 'type', value: 'rename' },
      { label: '移動', icon: 'folder-move', value: 'move' },
      { label: '削除', icon: 'trash', value: 'delete' },
    ],
  });
  if (v === 'star') toggleStar(id);
  if (v === 'rename') renameFile(id);
  if (v === 'move') moveFile(id);
  if (v === 'delete') deleteFile(id);
}

function starAction(id) {
  return S.stars.has(id)
    ? { label: 'お気に入りから外す', icon: 'star', value: 'star' }
    : { label: 'お気に入りに追加', icon: 'star-fill', value: 'star' };
}
function toggleStar(id) {
  S.stars.has(id) ? S.stars.delete(id) : S.stars.add(id);
  ls.set('stars', [...S.stars]);
  toast(S.stars.has(id) ? 'お気に入りに追加' : 'お気に入りから外しました', S.stars.has(id) ? 'star-fill' : 'star');
  renderTree();
  if (S.tab === 'recent') renderRecent();
}

async function renameFile(id) {
  const f = vault.get(id);
  const v = await promptSheet({ title: '名前を変更', icon: 'type', value: baseName(f.name) });
  const name = v && sanitizeName(v);
  if (!name || name + '.md' === f.name) return;
  try {
    const res = await drive.rename(id, uniqueName(vault.parentOf(id), name + '.md'));
    vault.upsert(res);
    vault.reindex();
    saveIndex();
    renderTree();
    if (cur?.id === id) setNoteHeader();
    toast('名前を変更しました', 'check');
  } catch (e) { handleErr(e); }
}

function pickFolder({ title, icon, current, exclude }) {
  const rows = [];
  const walk = (pid, d) => {
    for (const f of vault.childrenOf(pid)) {
      if (!isFolder(f) || f.id === exclude) continue;
      rows.push(`<button class="row folder${f.id === current ? ' sel' : ''}" data-pick="${f.id}" style="--d:${d}">${ic('folder')}<span class="name">${esc(f.name)}</span></button>`);
      walk(f.id, d + 1);
    }
  };
  walk(vault.rootId, 1);
  const html = `<div class="pick"><button class="row folder${current === vault.rootId ? ' sel' : ''}" data-pick="${vault.rootId}" style="--d:0">${ic('notebook')}<span class="name">${esc(vault.rootName || '/')}</span></button>${rows.join('')}</div>`;
  return sheet({
    title, icon, html,
    onMount: (el, close) => {
      el.addEventListener('click', (e) => {
        const b = e.target.closest('[data-pick]');
        if (b) close(b.dataset.pick);
      });
    },
  });
}

async function moveFile(id) {
  const f = vault.get(id);
  const from = vault.parentOf(id);
  const to = await pickFolder({ title: baseName(f.name), icon: 'folder-move', current: from });
  if (!to || to === from) return;
  try {
    const res = await drive.move(id, from, to);
    vault.upsert(res);
    vault.reindex();
    saveIndex();
    S.expanded.add(to);
    ls.set('expanded', [...S.expanded]);
    renderTree();
    if (cur?.id === id) setNoteHeader();
    toast(`${folderLabel(to)} へ移動`, 'folder-move');
  } catch (e) { handleErr(e); }
}

async function deleteFile(id) {
  const f = vault.get(id);
  const v = await sheet({
    title: baseName(f.name), icon: 'trash',
    html: `<p class="note">${ic('info')}<span>Google ドライブのゴミ箱へ（30日間は復元可）</span></p>`,
    actions: [{ label: '削除', icon: 'trash', tone: 'danger', value: 'ok' }],
  });
  if (v !== 'ok') return;
  try {
    await drive.trash(id);
    vault.remove(id);
    vault.reindex();
    await Promise.all([db.del('content', id), db.del('drafts', id)]);
    S.drafts.delete(id);
    contentMem?.delete(id);
    S.info.delete(id);
    saveInfoSoon();
    saveIndex();
    if (cur?.id === id) { cur.dirty = false; closeNote(); }
    renderTree();
    toast('削除しました', 'trash', {
      label: '元に戻す', icon: 'undo',
      run: async () => {
        try {
          const res = await drive.untrash(id);
          vault.upsert(res);
          vault.reindex();
          saveIndex();
          renderTree();
        } catch (e) { handleErr(e); }
      },
    });
  } catch (e) { handleErr(e); }
}

function handleErr(e) {
  if (isAuthErr(e)) { needLogin(); return; }
  if (isOffline(e)) { toast('オフラインです', 'cloud-off'); return; }
  console.error(e);
  toast('エラー: ' + (e?.message || e), 'alert');
}

// ===== ノートを開く =====
let openSeq = 0;

function setNoteHeader() {
  const f = vault.get(cur.id);
  if (!f) return;
  cur.name = f.name;
  $('#note-title').textContent = baseName(f.name);
  $('#note-path').textContent = vault.dirOf(f.id) || vault.rootName || '/';
}

async function openNote(id, { push = true, mode, heading, focus = false } = {}) {
  const f = vault.get(id);
  if (!f) { toast('見つかりません', 'alert'); return; }
  if (cur && cur.id !== id) leaveNote();
  const my = ++openSeq;
  await edReady;
  if (my !== openSeq) return;
  cur = { id, name: f.name, base: null, dirty: false, saving: false, conflict: null, readOnly: false, mode: 'view' };
  addRecent(id);
  show('note');
  if (push) history.pushState({ note: id }, '');
  setNoteHeader();
  closeFind();
  ed.setReadOnly(true); // 読み込みが終わるまで入力させない
  ed.setValue('');
  setStatus('saved');
  setMode(mode || 'edit', { focus: false });
  $('#preview').innerHTML = '<div class="skeleton"><i></i><i></i><i></i><i></i><i></i></div>';
  window.scrollTo(0, 0);

  const [cached, draft] = await Promise.all([db.get('content', id), db.get('drafts', id)]);
  if (my !== openSeq) return;
  if (cached) loadDoc(cached, draft);

  try {
    const meta = await drive.meta(id);
    if (my !== openSeq) return;
    if (!cached || !sameVersion(cached, meta)) {
      const doc = await fetchDoc(id, meta);
      if (my !== openSeq) return;
      if (!cur.dirty) {
        const y = window.scrollY;
        loadDoc(doc, cached ? null : draft, !!cached);
        window.scrollTo(0, y);
      }
    }
    vault.upsert({ ...f, ...meta });
  } catch (e) {
    if (my !== openSeq) return;
    if (!cached) {
      $('#preview').innerHTML = `<div class="empty">${ic(isOffline(e) ? 'cloud-off' : isAuthErr(e) ? 'key' : 'alert')}</div>`;
      setStatus('readonly');
    }
    if (isAuthErr(e)) needLogin();
  }
  if (heading) scrollToHeading(heading);
  if (focus && cur?.id === id && !cur.readOnly) ed.focus();
}

async function fetchDoc(id, meta) {
  const buf = await drive.download(id);
  const d = decode(buf);
  const doc = d
    ? { raw: d.raw, bom: d.bom, eol: d.eol, md5: meta.md5Checksum, modifiedTime: meta.modifiedTime, mimeType: meta.mimeType }
    : { binary: true, md5: meta.md5Checksum, modifiedTime: meta.modifiedTime, mimeType: meta.mimeType };
  await db.put('content', id, doc);
  if (contentMem && !doc.binary) contentMem.set(id, normalize(doc.raw));
  if (!doc.binary) setInfo(id, normalize(doc.raw));
  return doc;
}

function loadDoc(doc, draft, refreshing = false) {
  cur.base = doc;
  cur.readOnly = !!doc.binary;
  if (doc.binary) {
    $('#preview').innerHTML = `<div class="empty">${ic('alert')}<span>UTF-8 ではないため編集できません</span></div>`;
    setStatus('readonly');
    setMode('view', { focus: false });
    return;
  }
  ed.setReadOnly(false);
  cur.baseNorm = normalize(doc.raw);
  let text = cur.baseNorm;
  cur.dirty = false;
  if (draft && draft.text !== text) {
    // 前回保存できなかった編集を復元（基準にした版も復元して、競合を正しく判定する）
    cur.base = draft.base;
    cur.baseNorm = normalize(draft.base.raw);
    text = draft.text;
    cur.dirty = true;
  }
  // 同じノートの再取得時だけ選択範囲を維持する。
  const sel = refreshing && ed.view.state.selection.main;
  if (!refreshing || ed.value !== text) {
    ed.setValue(text);
    if (sel) ed.select(Math.min(sel.anchor, text.length), Math.min(sel.head, text.length));
  }
  refreshView();
  updateCount();
  updateUndo();
  setStatus(cur.dirty ? 'dirty' : 'saved');
  if (cur.dirty) scheduleSave(800);
}

function leaveNote() {
  if (!cur) return;
  clearTimeout(saveTimer);
  if (cur.dirty && !cur.conflict) save();
  flushDraft();
}

function closeNote(fromPop = false) {
  leaveNote();
  cur = null;
  openSeq++;
  closeFind();
  show('home');
  renderTree();
  if (S.tab === 'recent') renderRecent();
  if (!fromPop && history.state?.note) history.back();
}

// ===== 表示・編集の切り替え =====
function setMode(mode, { focus = false } = {}) {
  if (!cur) return;
  if (cur.readOnly) mode = 'view';
  const prev = cur.mode;
  const h = document.documentElement.scrollHeight - innerHeight;
  const ratio = h > 0 ? window.scrollY / h : 0;
  cur.mode = mode;
  const edit = mode === 'edit';
  $('#preview').hidden = edit;
  $('#edit-wrap').hidden = !edit;
  $('#note-bar').classList.toggle('view', !edit);
  const b = $('#mode');
  b.innerHTML = ic(edit ? 'eye' : 'pencil');
  b.setAttribute('aria-label', edit ? '表示' : '編集');
  if (!edit) { ed.blur(); refreshView(); }
  else ed.view.requestMeasure();
  if (prev !== mode) {
    const h2 = document.documentElement.scrollHeight - innerHeight;
    window.scrollTo(0, ratio * h2);
  }
  if (edit && focus) ed.focus();
}

function refreshView() {
  if (!cur || cur.readOnly || cur.mode !== 'view') return;
  const el = $('#preview');
  const text = ed.value;
  el.innerHTML = text.trim() ? renderer.render(text) : `<div class="empty">${ic('pencil')}</div>`;
  hydrateImages(el);
}

function scrollToHeading(h, nth = 0) {
  const want = h.replace(/^#/, '').trim().toLowerCase();
  if (cur?.mode === 'edit') {
    const hit = headingsOf(ed.value).filter((x) => x.text.trim().toLowerCase() === want)[nth];
    if (hit) { ed.select(hit.pos, hit.pos); ed.scrollTo(hit.pos, 'start'); }
    return;
  }
  const el = $$('#preview [data-heading]').filter((x) => x.dataset.heading.trim().toLowerCase() === want)[nth];
  if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 90);
}

/** 見出しの一覧（プロパティとコードブロックの中は除く） */
function headingsOf(text) {
  const out = [];
  const lines = text.split('\n');
  let pos = 0;
  let i = 0;
  if (/^---[ \t]*$/.test(lines[0] || '')) {
    const j = lines.findIndex((l, k) => k > 0 && /^(---|\.\.\.)[ \t]*$/.test(l));
    if (j > 0) { for (; i <= j; i++) pos += lines[i].length + 1; }
  }
  let fence = null;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const f = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(l);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; }
    else if (f) fence = f[1];
    else {
      const m = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/.exec(l);
      if (m) out.push({ level: m[1].length, text: m[2], pos });
    }
    pos += l.length + 1;
  }
  return out;
}
const plainHeading = (t) => t.replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, a, b) => b || a).replace(/[｜|]([^《\n]+)《[^》]*》/g, '$1').replace(/([\p{sc=Han}々〆ヶ〇]+)《[^》]*》/gu, '$1').replace(/(\*\*|__|==|~~|`)/g, '');

async function outlineSheet() {
  if (!cur || !ed) return;
  const hs = headingsOf(ed.value);
  if (!hs.length) { toast('見出しがありません', 'toc'); return; }
  const min = Math.min(...hs.map((h) => h.level));
  const k = await sheet({
    title: baseName(cur.name), icon: 'toc',
    html: `<div class="toc">${hs.map((h, i) => `<button class="toc-row l${h.level - min}" data-k="${i}" style="--l:${h.level - min}"><span class="lv">H${h.level}</span><span>${esc(plainHeading(h.text))}</span></button>`).join('')}</div>`,
    onMount: (el, close) => el.addEventListener('click', (e) => { const b = e.target.closest('[data-k]'); if (b) close(Number(b.dataset.k)); }),
  });
  if (k == null || !cur) return;
  const h = hs[k];
  const nth = hs.slice(0, k).filter((x) => x.text.trim().toLowerCase() === h.text.trim().toLowerCase()).length;
  scrollToHeading(h.text, nth);
}

// ===== コピー =====
function copyText(text) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    toast(ok ? 'コピーしました' : 'コピーできませんでした', ok ? 'copy' : 'alert');
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => toast('コピーしました', 'copy'), fallback);
  else fallback();
}

// 画像（添付）の表示
const blobUrls = new Map();
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', heic: 'image/heic' };
async function imageUrl(f) {
  const hit = blobUrls.get(f.id);
  if (hit && hit.md5 === f.md5Checksum) return hit.url;
  let rec = await db.get('blobs', f.id);
  if (!rec || rec.md5 !== f.md5Checksum) {
    rec = { blob: await downloadImage(f), md5: f.md5Checksum };
    if (rec.blob.size < 15e6) db.put('blobs', f.id, rec).catch(() => {});
  }
  const url = URL.createObjectURL(rec.blob);
  blobUrls.set(f.id, { url, md5: f.md5Checksum });
  return url;
}
async function downloadImage(f) {
  const blob = await drive.downloadBlob(f.id);
  const ext = f.name.split('.').pop().toLowerCase();
  return new Blob([blob], { type: MIME[ext] || blob.type });
}
function hydrateImages(root) {
  for (const el of $$('.img-embed', root)) {
    const src = el.dataset.src;
    const f = vault.resolve(src, cur?.id);
    const missing = () => { el.innerHTML = `<span class="img-missing">${ic('image')}<span>${esc(src)}</span></span>`; };
    if (!f) { missing(); continue; }
    imageUrl(f).then((url) => {
      const img = new Image();
      img.src = url;
      img.alt = f.name;
      img.decoding = 'async';
      const size = el.dataset.size;
      if (size) {
        const [w, h] = size.split('x');
        img.style.width = w + 'px';
        if (h) img.style.height = h + 'px';
      }
      el.replaceChildren(img);
    }).catch((e) => { missing(); if (isAuthErr(e)) needLogin(); });
  }
}

// ===== 編集と保存 =====
let saveTimer;
let draftTimer;

function onEdit() {
  if (!cur || cur.readOnly || !cur.base) return;
  cur.dirty = ed.value !== cur.baseNorm;
  if (!cur.saving && !cur.conflict) setStatus(cur.dirty ? 'dirty' : 'saved');
  updateCount();
  updateUndo();
  if (findOpen) scheduleFind();
  clearTimeout(draftTimer);
  draftTimer = setTimeout(flushDraft, 400);
  if (cur.dirty) scheduleSave();
}

async function flushDraft() {
  clearTimeout(draftTimer);
  const c = cur;
  if (!c?.base || c.readOnly) return;
  if (c.dirty) {
    await db.put('drafts', c.id, { text: ed.value, base: c.base, at: Date.now() });
    S.drafts.add(c.id);
  } else {
    await db.del('drafts', c.id);
    S.drafts.delete(c.id);
  }
  updateDraftBadge();
}

function scheduleSave(ms = AUTOSAVE_MS) {
  clearTimeout(saveTimer);
  if (!cur?.dirty || cur.conflict) return;
  saveTimer = setTimeout(() => save(), ms);
}

async function save({ force = false } = {}) {
  const c = cur;
  if (!c || c.readOnly || !c.base || c.saving) return;
  if (!c.dirty && !force) return;
  if (c.conflict && !force) { conflictSheet(); return; }
  if (ed.composing) { scheduleSave(1200); return; }
  if (!session.signedIn()) { needLogin(); return; }
  clearTimeout(saveTimer);
  c.saving = true;
  setStatus('saving');
  const snapshot = ed.value;
  try {
    // 保存の直前に Drive 側の版を確かめる。変わっていたら上書きしない
    const meta = await drive.meta(c.id);
    if (!force && !sameVersion(c.base, meta)) {
      c.conflict = meta;
      c.saving = false;
      if (cur === c) { setStatus('conflict'); conflictSheet(); }
      return;
    }
    const raw = applyEdit(c.base.raw, snapshot, c.base.eol);
    const res = await drive.upload(c.id, encode(raw, c.base.bom), c.base.mimeType || meta.mimeType);
    c.base = { ...c.base, raw, md5: res.md5Checksum, modifiedTime: res.modifiedTime };
    c.baseNorm = snapshot;
    c.conflict = null;
    await db.put('content', c.id, c.base);
    contentMem?.set(c.id, snapshot);
    setInfo(c.id, snapshot);
    const f = vault.get(c.id);
    if (f) vault.upsert({ ...f, md5Checksum: res.md5Checksum, modifiedTime: res.modifiedTime, size: res.size });
    c.saving = false;
    if (cur === c) {
      c.dirty = ed.value !== snapshot;
      setStatus(c.dirty ? 'dirty' : 'saved');
      if (c.dirty) scheduleSave();
    } else {
      c.dirty = false;
    }
    if (!c.dirty) { await db.del('drafts', c.id); S.drafts.delete(c.id); updateDraftBadge(); }
    saveIndex();
  } catch (e) {
    c.saving = false;
    if (isAuthErr(e)) { needLogin(); if (cur === c) setStatus('auth'); }
    else if (cur === c) { setStatus('error'); if (!isOffline(e)) console.error(e); }
  }
}

const STATUS = {
  saved: ['cloud-check', '保存済み'],
  dirty: ['cloud-up', '保存'],
  saving: ['spinner', '保存中'],
  error: ['cloud-off', '再試行'],
  conflict: ['alert', '競合'],
  auth: ['key', 'ログイン'],
  readonly: ['eye', ''],
};
function setStatus(s) {
  const b = $('#status');
  b.dataset.s = s;
  const [icon, label] = STATUS[s];
  b.innerHTML = `${ic(icon)}<span>${label}</span>`;
}

function onStatusTap() {
  const s = $('#status').dataset.s;
  if (s === 'conflict') conflictSheet();
  else if (s === 'auth') doLogin();
  else if (s === 'dirty' || s === 'error') save();
  else if (s === 'saved') toast('保存済み', 'cloud-check');
}

async function conflictSheet() {
  const c = cur;
  if (!c?.conflict) return;
  const t = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
  const v = await sheet({
    title: '他の端末で更新されています', icon: 'alert',
    html: `<div class="compare"><div>${ic('cloud-check')}<span>Drive</span><strong>${t(c.conflict.modifiedTime)}</strong></div><div>${ic('pencil')}<span>この端末</span><strong>未保存の編集</strong></div></div>`,
    actions: [
      { label: 'Drive の版を開く', icon: 'download', value: 'theirs' },
      { label: 'この端末の版で上書き', icon: 'cloud-up', value: 'mine' },
      { label: '両方残す', icon: 'copy', value: 'both', tone: 'primary' },
    ],
  });
  if (cur !== c || !v) return;
  if (v === 'mine') {
    c.conflict = null;
    save({ force: true });
  } else if (v === 'theirs' || v === 'both') {
    if (v === 'both') {
      const mine = ed.value;
      const stamp = new Date().toLocaleString('sv-SE').slice(0, 16).replace(/[-: ]/g, '');
      const res = await createNote(`${baseName(c.name)} (iPhone ${stamp})`, vault.parentOf(c.id), applyEdit(c.base.raw, mine, c.base.eol));
      if (!res) return;
      toast(baseName(res.name), 'copy');
    }
    try {
      const meta = await drive.meta(c.id);
      const doc = await fetchDoc(c.id, meta);
      c.conflict = null;
      c.dirty = false;
      await db.del('drafts', c.id);
      S.drafts.delete(c.id);
      updateDraftBadge();
      if (cur === c) loadDoc(doc, null);
    } catch (e) { handleErr(e); }
  }
}

// ===== 文字数・アンドゥ =====
function updateCount() {
  if (!cur) return;
  if (!ed) return;
  const chip = $('#count');
  const r = ed.selection;
  const sel = cur.mode === 'edit' && ed.hasFocus && r.to > r.from;
  let text = sel ? ed.value.slice(r.from, r.to) : ed.value;
  if (!sel && S.countMode !== 'all') text = splitFrontmatter(text).body;
  const n = countChars(text, { noSpace: S.countMode === 'nospace' && !sel });
  $('#count-n').textContent = n.toLocaleString();
  chip.classList.toggle('sel', sel);
  chip.querySelector('small').textContent = sel ? '字 選択' : { body: '字', all: '字 全体', nospace: '字 空白除く' }[S.countMode];
}
function updateUndo() {
  $('#t-undo').disabled = !ed.canUndo;
  $('#t-redo').disabled = !ed.canRedo;
}

// ===== 検索・置換（ノート内） =====
let findOpen = false;
let matches = [];
let mi = -1;
let findTimer;
const fopts = { regex: ls.get('fRegex', false), cs: ls.get('fCase', false) };

function openFind() {
  if (!cur || cur.readOnly) return;
  setMode('edit', { focus: false });
  findOpen = true;
  $('#findbar').hidden = false;
  $('#opt-re').setAttribute('aria-pressed', fopts.regex);
  $('#opt-cs').setAttribute('aria-pressed', fopts.cs);
  const r = ed.selection;
  if (r.to > r.from && r.to - r.from < 200) $('#find-q').value = ed.value.slice(r.from, r.to);
  ed.setRaw(true); // 検索中は全行を Markdown のまま表示（隠れた記号も見つかるように）
  $('#find-q').focus();
  runFind();
}
function closeFind() {
  findOpen = false;
  $('#findbar').hidden = true;
  matches = [];
  if (ed) { ed.setFind([], -1); ed.setRaw(false); }
}
function scheduleFind() {
  clearTimeout(findTimer);
  findTimer = setTimeout(() => runFind(true), 150);
}
function runFind(keep = false) {
  const q = $('#find-q').value;
  const re = buildRegex(q, fopts);
  $('#find-q').closest('.field').classList.toggle('invalid', re === 'invalid');
  matches = findAll(ed.value, re);
  if (!matches.length) mi = -1;
  else if (!keep || mi < 0 || mi >= matches.length) {
    const pos = ed.selection.from;
    mi = Math.max(0, matches.findIndex((m) => m.s >= pos));
  }
  paintFind();
}
function paintFind() {
  $('#find-count').textContent = matches.length ? `${mi + 1}/${matches.length}` : '0';
  ed.setFind(matches, mi);
}
function gotoMatch(k) {
  if (!matches.length) return;
  mi = (k + matches.length) % matches.length;
  paintFind();
  const m = matches[mi];
  ed.select(m.s, m.e);
  ed.scrollTo(m.s);
}
function replaceOne() {
  if (!matches.length) return;
  const m = matches[mi];
  const text = expand($('#find-r').value, m.m, fopts.regex);
  ed.replace(m.s, m.e, text, false);
  runFind();
  const next = matches.findIndex((x) => x.s >= m.s + text.length);
  if (matches.length) gotoMatch(next < 0 ? 0 : next);
}
function replaceAll() {
  const re = buildRegex($('#find-q').value, fopts);
  if (!re || re === 'invalid' || !matches.length) return;
  const n = matches.length;
  const repl = $('#find-r').value;
  ed.setAll(fopts.regex ? ed.value.replace(re, repl) : ed.value.replace(re, () => repl));
  runFind();
  toast(`${n} 件を置換`, 'replace-all', { label: '元に戻す', icon: 'undo', run: () => { ed.undo(); runFind(); } });
}

// ===== 全文検索 =====
let contentMem = null;
let searchSeq = 0;
async function loadContentMem() {
  if (!contentMem) {
    const m = new Map();
    for (const [id, d] of await db.entries('content')) if (d && !d.binary) m.set(id, normalize(d.raw));
    contentMem = contentMem || m;
  }
  return contentMem;
}
function snippet(text, idx, len) {
  const a = Math.max(0, idx - 30);
  const b = Math.min(text.length, idx + len + 60);
  return (a > 0 ? '…' : '') + esc(text.slice(a, idx)) + '<mark>' + esc(text.slice(idx, idx + len)) + '</mark>' + esc(text.slice(idx + len, b)) + (b < text.length ? '…' : '');
}
async function runSearch() {
  const q = $('#q').value.trim();
  const my = ++searchSeq;
  const el = $('#results');
  if (!q) { el.innerHTML = `<div class="empty">${ic('search')}</div>`; return; }
  const mem = await loadContentMem();
  if (my !== searchSeq) return;
  const ql = q.toLowerCase();
  const hits = [];
  const seen = new Set();
  for (const f of vault.mdFiles()) {
    const t = mem.get(f.id);
    const nameHit = f.name.toLowerCase().includes(ql);
    if (t != null) {
      const low = t.toLowerCase();
      const idx = low.indexOf(ql);
      if (idx >= 0 || nameHit) {
        let n = 0;
        for (let p = low.indexOf(ql); p >= 0 && n < 999; p = low.indexOf(ql, p + ql.length)) n++;
        hits.push({ f, n, snip: idx >= 0 ? snippet(t, idx, q.length) : '' });
        seen.add(f.id);
      }
    } else if (nameHit) { hits.push({ f, n: 0, snip: '' }); seen.add(f.id); }
  }
  hits.sort((a, b) => b.n - a.n);
  const draw = (extra = []) => {
    const all = [...hits, ...extra];
    el.innerHTML = all.length ? all.map(({ f, n, snip, remote }) => `<button class="hit" data-open="${f.id}" data-q="${esc(q)}"><div class="hit-head">${ic(remote ? 'cloud-check' : 'file')}<strong>${esc(baseName(f.name))}</strong>${n ? `<span class="count">${n}</span>` : ''}</div>${vault.dirOf(f.id) ? `<div class="hit-path">${esc(vault.dirOf(f.id))}</div>` : ''}${snip ? `<div class="hit-snip">${snip}</div>` : ''}</button>`).join('')
      : `<div class="empty">${ic('search')}</div>`;
  };
  draw();
  // キャッシュにない本文は Drive の全文検索で補う
  if (!session.signedIn() || mem.size >= vault.mdFiles().length) return;
  try {
    const ids = await drive.fullText(q);
    if (my !== searchSeq) return;
    const extra = ids.filter((id) => !seen.has(id) && vault.get(id) && isMd(vault.get(id))).map((id) => ({ f: vault.get(id), n: 0, snip: '', remote: true }));
    if (extra.length) draw(extra);
  } catch {}
}

async function updateCacheCount() {
  const mem = await loadContentMem();
  const md = vault.mdFiles();
  const have = md.filter((f) => mem.has(f.id)).length;
  $('#cache-count').textContent = `${have}/${md.length}`;
  $('#cache-all .bar i').style.width = md.length ? (have / md.length) * 100 + '%' : '0';
}
let caching = false;
async function cacheAll({ quiet = false } = {}) {
  if (caching) return;
  if (!session.signedIn()) { if (!quiet) needLogin(); return; }
  caching = true;
  $('#cache-all').classList.add('busy');
  await loadContentMem();
  const cachedMeta = new Map((await db.entries('content')).map(([k, v]) => [k, v]));
  const todo = vault.mdFiles().filter((f) => !cachedMeta.has(f.id) || !sameVersion(cachedMeta.get(f.id), f));
  let i = 0;
  const worker = async () => {
    while (i < todo.length && caching) {
      const f = todo[i++];
      try { await fetchDoc(f.id, f); } catch (e) { if (isAuthErr(e)) { needLogin(); caching = false; } else if (isOffline(e)) caching = false; }
      updateCacheCount();
      renderTreeSoon();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  caching = false;
  $('#cache-all').classList.remove('busy');
  updateCacheCount();
  if ($('#q').value.trim()) runSearch();
}

// ===== 一覧用の情報（概要プロパティ・サムネイル） =====
const IMG_EMBED = /!\[\[([^\]|#\n]+?\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic))(?:[|#][^\]\n]*)?\]\]|!\[[^\]\n]*\]\(\s*<?([^)>\s]+?\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic))>?(?:\s+["'][^"'\n]*["'])?\s*\)/i;
function extractInfo(text) {
  let sum = '';
  let act = 0;
  const { fm } = splitFrontmatter(text);
  if (fm !== null) {
    const props = parseProps(fm);
    const p = props.find((x) => x.key === sumKey());
    if (p) sum = p.values.join(' ').replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, a, b) => b || a).slice(0, 240);
    const a = props.find((x) => x.key === actKey());
    if (a) act = Number(/\d+(\.\d+)?/.exec(a.values.join(' '))?.[0] || 0);
  }
  const m = IMG_EMBED.exec(text);
  let img = m ? m[1] || m[2] : '';
  if (/^https?:/i.test(img)) img = '';
  return { sum, img, act };
}
function setInfo(id, text) {
  const next = extractInfo(text);
  const prev = S.info.get(id);
  if (prev && prev.sum === next.sum && prev.img === next.img && prev.act === next.act) return;
  S.info.set(id, next);
  saveInfoSoon();
  renderTreeSoon();
}
let infoTimer;
function saveInfoSoon() {
  clearTimeout(infoTimer);
  infoTimer = setTimeout(() => db.put('kv', 'info', { key: infoKey(), items: [...S.info] }).catch(() => {}), 800);
}
async function rebuildInfo() {
  const m = new Map();
  for (const [id, d] of await db.entries('content')) if (d && !d.binary) m.set(id, extractInfo(normalize(d.raw)));
  S.info = m;
  saveInfoSoon();
  renderTree();
}
let treeTimer;
function renderTreeSoon() {
  clearTimeout(treeTimer);
  treeTimer = setTimeout(() => {
    if (!$('#s-home').classList.contains('on')) return;
    const y = window.scrollY;
    if (S.tab === 'files') renderTree();
    if (S.tab === 'recent') renderRecent();
    window.scrollTo(0, y);
  }, 600);
}

// 画像は必要になったとき（画面に入ったとき）に小さく縮めて保存する
const thumbUrls = new Map();
const thumbJobs = new Map();
let thumbActive = 0;
const thumbQueue = [];
const thumbIO = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { thumbIO.unobserve(e.target); loadThumb(e.target); }
  }, { rootMargin: '300px' })
  : null;
function observeThumbs(root) {
  for (const el of $$('.thumb[data-thumb]', root)) {
    const hit = thumbUrls.get(el.dataset.thumb);
    if (hit && hit.md5 === vault.get(el.dataset.thumb)?.md5Checksum) setThumb(el, hit.url);
    else if (thumbIO) thumbIO.observe(el);
    else loadThumb(el);
  }
}
function setThumb(el, url) {
  const img = new Image();
  img.src = url;
  img.alt = '';
  el.replaceChildren(img);
}
function loadThumb(el) {
  const f = vault.get(el.dataset.thumb);
  if (!f) return;
  thumbFor(f).then((url) => { if (url) $$(`.thumb[data-thumb="${f.id}"]`).forEach((x) => setThumb(x, url)); }).catch(() => {});
}
function thumbFor(f) {
  if (!thumbJobs.has(f.id)) {
    const job = new Promise((resolve) => { thumbQueue.push(resolve); pumpThumbs(); })
      .then(() => makeThumb(f))
      .finally(() => { thumbActive--; thumbJobs.delete(f.id); pumpThumbs(); });
    thumbJobs.set(f.id, job);
  }
  return thumbJobs.get(f.id);
}
function pumpThumbs() {
  while (thumbActive < 2 && thumbQueue.length) { thumbActive++; thumbQueue.shift()(); }
}
async function makeThumb(f) {
  let rec = await db.get('thumbs', f.id);
  if (!rec || rec.md5 !== f.md5Checksum) {
    if (!session.signedIn()) return null;
    const cached = await db.get('blobs', f.id);
    const blob = cached && cached.md5 === f.md5Checksum ? cached.blob : await downloadImage(f);
    rec = { blob: await shrink(blob), md5: f.md5Checksum };
    db.put('thumbs', f.id, rec).catch(() => {});
  }
  const url = URL.createObjectURL(rec.blob);
  thumbUrls.set(f.id, { url, md5: f.md5Checksum });
  return url;
}
async function shrink(blob, size = 128) {
  const src = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const w = img.naturalWidth || size;
    const h = img.naturalHeight || size;
    const s = Math.max(size / w, size / h);
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d');
    g.fillStyle = '#eef2f6';
    g.fillRect(0, 0, size, size);
    g.drawImage(img, (size - w * s) / 2, (size - h * s) / 2, w * s, h * s);
    return await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
  } finally {
    URL.revokeObjectURL(src);
  }
}

// ===== 書いた字数 =====
const dayKey = (d = new Date()) => d.toLocaleDateString('sv-SE');
let writtenBuf = 0;
let writtenTimer;
function addWritten(n) {
  writtenBuf += n;
  clearTimeout(writtenTimer);
  writtenTimer = setTimeout(flushWritten, 1000);
}
function flushWritten() {
  clearTimeout(writtenTimer);
  if (!writtenBuf) return;
  const w = ls.get('written', {});
  const k = dayKey();
  w[k] = (w[k] || 0) + writtenBuf;
  writtenBuf = 0;
  const old = dayKey(new Date(Date.now() - 60 * 864e5));
  for (const d of Object.keys(w)) if (d < old) delete w[d];
  ls.set('written', w);
}
function renderStats() {
  flushWritten();
  const w = ls.get('written', {});
  const now = new Date();
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const days = [...Array(7)].map((_, i) => {
    const d = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i);
    return { k: dayKey(d), label: '月火水木金土日'[i], n: Math.max(0, w[dayKey(d)] || 0), future: d > now };
  });
  const today = Math.max(0, w[dayKey()] || 0);
  const week = days.reduce((a, d) => a + d.n, 0);
  const max = Math.max(1, ...days.map((d) => d.n));
  $('#stats').innerHTML =
    `<div class="stat"><small>今日</small><strong>${today.toLocaleString()}<i>字</i></strong></div>` +
    `<div class="stat"><small>今週</small><strong>${week.toLocaleString()}<i>字</i></strong></div>` +
    `<div class="bars" aria-hidden="true">${days.map((d) => `<span class="${d.k === dayKey() ? 'today' : ''}"><b style="height:${d.future ? 0 : Math.max(3, (d.n / max) * 36)}px"></b>${d.label}</span>`).join('')}</div>`;
}

// ===== 最近・未保存 =====
function addRecent(id) {
  const r = ls.get('recent', []).filter((x) => x.id !== id);
  r.unshift({ id, at: Date.now() });
  ls.set('recent', r.slice(0, 30));
}
function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'たった今';
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  return `${Math.floor(s / 86400)}日前`;
}
const sections = ls.get('sections', {});
const isOpen = (key) => sections[key] !== false;
function renderRecent() {
  drawClock();
  renderStats();
  const drafts = [...S.drafts].map((id) => vault.get(id)).filter(Boolean);
  const recent = ls.get('recent', []).filter((x) => vault.get(x.id));
  const stars = [...S.stars].map((id) => vault.get(id)).filter(Boolean);
  const active = vault.mdFiles()
    .map((f) => ({ f, a: S.info.get(f.id)?.act || 0 }))
    .filter((x) => x.a >= 4)
    .sort((x, y) => y.a - x.a || x.f.name.localeCompare(y.f.name, 'ja'));
  const sec = (key, label, items, hideEmpty = false) => (hideEmpty && !items.length ? '' : `
    <button class="sec-head${isOpen(key) ? '' : ' closed'}" data-sec="${key}">${ic('chevron-down', 'chev')}<span>${esc(label)}</span></button>
    ${isOpen(key) ? `<div class="sec-body">${items.join('')}</div>` : ''}`);
  $('#recent').innerHTML =
    sec('stars', 'お気に入り', stars.map((f) => fileRow(f, 0, true))) +
    sec('act', `${actKey()}高`, active.map((x) => fileRow(x.f, 0, true, `<span class="act">${ic('flame')}${x.a}</span>`)), true) +
    sec('drafts', '未保存', drafts.map((f) => fileRow(f, 0, true)), true) +
    sec('recent', '最近開いた', recent.map((x) => fileRow(vault.get(x.id), 0, true, `<span class="when">${ago(x.at)}</span>`)));
  observeThumbs($('#recent'));
}
function updateDraftBadge() { $('#draft-badge').hidden = !S.drafts.size; }

function drawClock() {
  const now = new Date();
  const svg = $('#clock');
  if (!svg.childElementCount) {
    let ticks = '';
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2;
      const r1 = i % 5 ? 84 : 78;
      ticks += `<line x1="${100 + Math.sin(a) * r1}" y1="${100 - Math.cos(a) * r1}" x2="${100 + Math.sin(a) * 90}" y2="${100 - Math.cos(a) * 90}" class="${i % 5 ? 'ck-min' : 'ck-hour'}" stroke-width="${i % 5 ? 1 : 2}" stroke-linecap="round"/>`;
    }
    svg.innerHTML = `<circle class="ck-face" cx="100" cy="100" r="96"/>${ticks}<g id="hh"><path d="M100 100 L100 52" class="ck-hand" stroke-width="5" stroke-linecap="round"/></g><g id="mh"><path d="M100 100 L100 26" class="ck-hand" stroke-width="3" stroke-linecap="round"/></g><g id="sh"><path d="M100 112 L100 22" stroke="#7d9cc0" stroke-width="1.2" stroke-linecap="round"/></g><circle class="ck-pin" cx="100" cy="100" r="6"/>`;
  }
  const h = now.getHours() % 12 + now.getMinutes() / 60;
  const m = now.getMinutes() + now.getSeconds() / 60;
  $('#hh', svg).setAttribute('transform', `rotate(${h * 30} 100 100)`);
  $('#mh', svg).setAttribute('transform', `rotate(${m * 6} 100 100)`);
  $('#sh', svg).setAttribute('transform', `rotate(${now.getSeconds() * 6} 100 100)`);
  $('#clock-time').textContent = now.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  $('#clock-date').textContent = now.toLocaleDateString('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' });
}

// ===== 設定 =====
function renderSettings() {
  const row = (act, icon, label, sub = '', cls = '') =>
    `<button class="set-row ${cls}" data-act="${act}">${ic(icon)}<span class="label"><span>${esc(label)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</span>${act ? ic('chevron-right') : ''}</button>`;
  const last = S.lastSync ? new Date(S.lastSync).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
  let html =
    row('', 'user', S.email || (DEMO ? 'demo@example.com' : 'Google アカウント'), session.signedIn() ? 'ログイン中' : 'ログイン切れ') +
    row('vault', 'folder', vaultName(), 'vault のフォルダ名') +
    row('resync', 'sync', '一覧を取り直す', '最終同期 ' + last) +
    '<div class="set-sep"></div>' +
    row('theme', 'moon', '画面の色', THEMES[theme()]) +
    row('fontsize', 'type', '文字の大きさ', fontSize() + 'px') +
    row('snips', 'text-plus', '挿入ボタン', snips().map((x) => x.label || '◇').join('　') || 'なし') +
    '<div class="set-sep"></div>' +
    row('sumkey', 'list', '一覧に出すプロパティ', sumKey()) +
    row('actkey', 'flame', 'ホームに出すプロパティ', `${actKey()} が 4・5 のノート`) +
    row('prefetch', 'download', '本文を自動で取得', prefetchOn() ? 'オン（概要・画像・全文検索に使用）' : 'オフ') +
    row('clear', 'database', 'キャッシュを消去', '未保存の編集は残す') +
    row('logout', 'logout', 'ログアウト', '', 'danger');
  if (DEMO) {
    html += '<div class="set-sep"></div>' +
      row('demo-remote', 'sync', 'PC側の更新を再現', 'デモ・最後に開いたノート') +
      row('demo-expire', 'key', 'ログイン切れを再現', 'デモ') +
      row('demo-bytes', 'info', '保存後のバイト列', 'デモ・BOMと改行コード');
  }
  html += `<p class="set-note">v1.0 · ${DEMO ? 'demo' : location.host}</p>`;
  $('#settings').innerHTML = html;
}

async function settingsAction(act) {
  if (act === 'sumkey') {
    const v = await promptSheet({ title: '一覧に出すプロパティ', icon: 'list', value: sumKey() });
    if (v && v.trim()) { ls.set('sumKey', v.trim()); await rebuildInfo(); renderSettings(); }
    return;
  }
  if (act === 'theme') {
    const keys = Object.keys(THEMES);
    ls.set('theme', keys[(keys.indexOf(theme()) + 1) % keys.length]);
    applyTheme();
    renderSettings();
    return;
  }
  if (act === 'fontsize') {
    const i = FONT_SIZES.indexOf(fontSize());
    ls.set('fontSize', FONT_SIZES[(i + 1) % FONT_SIZES.length]);
    applyFontSize();
    renderSettings();
    return;
  }
  if (act === 'snips') { editSnips(); return; }
  if (act === 'actkey') {
    const v = await promptSheet({ title: 'ホームに出すプロパティ', icon: 'flame', value: actKey() });
    if (v && v.trim()) { ls.set('actKey', v.trim()); await rebuildInfo(); renderSettings(); }
    return;
  }
  if (act === 'prefetch') {
    ls.set('prefetch', !prefetchOn());
    renderSettings();
    if (prefetchOn()) cacheAll({ quiet: true });
    return;
  }
  if (act === 'vault') {
    const v = await promptSheet({ title: 'vault のフォルダ名', icon: 'folder', value: vaultName() });
    if (v && v.trim() && v.trim() !== vaultName()) {
      ls.set('vaultName', v.trim());
      vault.load(null, []);
      S.pageToken = null;
      renderTree();
      renderSettings();
      sync({ full: true });
    }
  } else if (act === 'resync') {
    await sync({ full: true });
    renderSettings();
    toast('一覧を更新しました', 'check');
  } else if (act === 'clear') {
    const ok = await sheet({ title: 'キャッシュを消去', icon: 'database', actions: [{ label: '消去', icon: 'trash', tone: 'danger', value: 'ok' }] });
    if (ok !== 'ok') return;
    await Promise.all([db.clear('content'), db.clear('blobs'), db.del('kv', 'index')]);
    contentMem = null;
    vault.load(null, []);
    S.pageToken = null;
    renderTree();
    sync({ full: true });
    toast('消去しました', 'check');
  } else if (act === 'logout') {
    const ok = await sheet({ title: 'ログアウト', icon: 'logout', actions: [{ label: 'ログアウト', icon: 'logout', tone: 'danger', value: 'ok' }] });
    if (ok !== 'ok') return;
    session.signOut();
    if (!DEMO) { show('login'); session.preload(); }
  } else if (act === 'demo-remote') {
    const id = ls.get('recent', [])[0]?.id;
    if (!id) return toast('先にノートを開いてください', 'info');
    drive.simulateRemoteEdit(id);
    toast(baseName(vault.get(id)?.name || '') + ' を PC 側で更新', 'sync');
    sync();
  } else if (act === 'demo-expire') {
    drive.simulateExpire();
    toast('次の通信でログイン切れになります', 'key');
  } else if (act === 'demo-bytes') {
    const id = ls.get('recent', [])[0]?.id;
    const b = id && drive.bytesOf(id);
    if (!b) return toast('先にノートを開いてください', 'info');
    const head = [...b.slice(0, 3)].map((x) => x.toString(16).padStart(2, '0')).join(' ');
    const text = new TextDecoder().decode(b);
    const crlf = (text.match(/\r\n/g) || []).length;
    const lf = (text.match(/\n/g) || []).length - crlf;
    sheet({
      title: baseName(vault.get(id).name), icon: 'info',
      html: `<div class="compare"><div><span>先頭3バイト</span><strong>${head}${head === 'ef bb bf' ? '（BOM）' : ''}</strong></div><div><span>改行</span><strong>CRLF ${crlf} / LF ${lf}</strong></div></div>`,
    });
  }
}

// ===== 挿入ボタン =====
const SNIP_ICONS = ['brackets', 'checkbox', 'tasks', 'list', 'quote', 'hash', 'link', 'type', 'chat', 'star', 'bookmark', 'image', 'pencil', 'zap', 'flame', 'sun', 'clock', 'check'];
const snipFace = (x) => (x.icon ? ic(x.icon) : `<span>${esc(x.label || '◇')}</span>`);
function renderSnips() {
  $('#snips').innerHTML = snips().map((x, i) =>
    `<button class="icon-btn snip" data-snip="${i}" aria-label="${esc(x.label || x.text)}">${snipFace(x)}</button>`).join('');
}
function runSnip(i) {
  const x = snips()[i];
  if (!x || !cur || cur.readOnly || cur.mode !== 'edit') return;
  if (!ed.hasFocus && !cur.touched) { toast('先に本文をタップしてください', 'pencil'); return; }
  ed.snippet(x.text);
  ed.focus();
}
async function editSnips() {
  for (;;) {
    const list = snips();
    const v = await sheet({
      title: '挿入ボタン', icon: 'text-plus',
      html: `<div class="snip-list">${list.map((x, i) => `<button class="snip-row" data-k="${i}"><span class="face">${snipFace(x)}</span><code>${esc(x.text)}</code>${ic('chevron-right')}</button>`).join('')}<button class="snip-row add" data-k="new">${ic('plus')}</button></div>`,
      actions: [{ label: '初期設定に戻す', icon: 'undo', value: 'reset' }],
      onMount: (el, close) => el.addEventListener('click', (e) => { const b = e.target.closest('[data-k]'); if (b) close(b.dataset.k); }),
    });
    if (v == null) break;
    if (v === 'reset') { ls.set('snips', DEFAULT_SNIPS); renderSnips(); continue; }
    await editSnip(v === 'new' ? -1 : Number(v));
  }
  renderSnips();
  renderSettings();
}
async function editSnip(i) {
  const list = snips();
  const x = i >= 0 ? { ...list[i] } : { label: '', icon: '', text: '' };
  let refs;
  const actions = [{ label: '保存', icon: 'check', tone: 'primary', value: 'save' }];
  if (i > 0) actions.push({ label: '左へ移動', icon: 'chevron-left', value: 'left' });
  if (i >= 0) actions.push({ label: '削除', icon: 'trash', tone: 'danger', value: 'delete' });
  const v = await sheet({
    title: i >= 0 ? '挿入ボタンを編集' : '挿入ボタンを追加', icon: 'text-plus',
    html: `<form class="snip-form" onsubmit="return false">
      <label class="field">${ic('type')}<input name="label" value="${esc(x.label)}" placeholder="ボタンの文字" maxlength="6" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></label>
      <div class="icon-grid">${SNIP_ICONS.map((n) => `<button type="button" data-icon="${n}" class="${x.icon === n ? 'on' : ''}" aria-label="${n}">${ic(n)}</button>`).join('')}</div>
      <label class="field">${ic('text-plus')}<input name="text" value="${esc(x.text)}" placeholder="挿入する文字列" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></label>
      <p class="hint"><code>{}</code> 選択中の文字　<code>{|}</code> カーソル</p>
    </form>`,
    actions,
    onMount: (el) => {
      refs = { label: $('[name=label]', el), text: $('[name=text]', el) };
      el.addEventListener('click', (e) => {
        const b = e.target.closest('[data-icon]');
        if (!b) return;
        x.icon = x.icon === b.dataset.icon ? '' : b.dataset.icon;
        $$('[data-icon]', el).forEach((y) => y.classList.toggle('on', y.dataset.icon === x.icon));
      });
    },
  });
  if (!v) return;
  if (v === 'delete') list.splice(i, 1);
  else if (v === 'left') [list[i - 1], list[i]] = [list[i], list[i - 1]];
  else {
    x.label = refs.label.value.trim();
    x.text = refs.text.value;
    if (!x.text) return;
    if (!x.label && !x.icon) x.label = x.text.replace(/\{\|?\}/g, '').slice(0, 3);
    if (i >= 0) list[i] = x; else list.push(x);
  }
  ls.set('snips', list);
  renderSnips();
}

// ===== キーボードと下のバーにカーソルが隠れないように =====
// iPhone ではキーボードが出ても画面の高さ（innerHeight）は変わらず、見えている範囲（visualViewport）だけが縮む。
// 見えている範囲の下端からバーの高さを引いた位置より下にカーソルがあれば、その分だけスクロールする。
function revealCaret() {
  if (!cur || cur.mode !== 'edit' || !ed) return;
  const a = document.activeElement;
  let rect = null;
  if (a?.isContentEditable && a.closest?.('.cm-block')) rect = a.getBoundingClientRect();
  else if (!ed.view.state.selection.main.empty) return; // 範囲選択中は動かさない（指の下で画面がずれて選べなくなる）
  else if (ed.hasFocus) rect = ed.view.coordsAtPos(ed.view.state.selection.main.head);
  if (!rect) return;
  const vv = window.visualViewport;
  const visTop = vv ? vv.offsetTop : 0;
  const visBottom = vv ? vv.offsetTop + vv.height : innerHeight;
  const bottom = Math.min(visBottom, $('#note-bar').getBoundingClientRect().top) - 16;
  const top = Math.max(visTop, $('.note-top').getBoundingClientRect().bottom) + 12;
  if (rect.bottom > bottom) window.scrollBy(0, rect.bottom - bottom);
  else if (rect.top < top) window.scrollBy(0, rect.top - top);
}
let revealRaf = 0;
function revealSoon() {
  cancelAnimationFrame(revealRaf);
  revealRaf = requestAnimationFrame(revealCaret);
}

// ===== 画面の操作 =====
function bindUI() {
  $('#btn-login').onclick = () => doLogin();
  $('#relogin').onclick = () => doLogin();
  $('#sync-btn').onclick = () => (S.needLogin ? doLogin() : sync());

  $$('.tabbar button').forEach((b) => (b.onclick = () => setTab(b.dataset.go)));

  $('#tree').addEventListener('click', (e) => {
    const more = e.target.closest('[data-more]');
    if (more) { fileMenu(more.dataset.more); return; }
    if (e.target.closest('[data-go-settings]')) { setTab('settings'); return; }
    const folder = e.target.closest('[data-folder]');
    if (folder) {
      const id = folder.dataset.folder;
      S.expanded.has(id) ? S.expanded.delete(id) : S.expanded.add(id);
      ls.set('expanded', [...S.expanded]);
      renderTree();
      return;
    }
    const file = e.target.closest('[data-file]');
    if (file) openNote(file.dataset.file);
  });
  $('#recent').addEventListener('click', (e) => {
    const sec = e.target.closest('[data-sec]');
    if (sec) { sections[sec.dataset.sec] = !isOpen(sec.dataset.sec); ls.set('sections', sections); renderRecent(); return; }
    const more = e.target.closest('[data-more]');
    if (more) { fileMenu(more.dataset.more); return; }
    const file = e.target.closest('[data-file]');
    if (file) openNote(file.dataset.file);
  });
  $('#settings').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (b && b.dataset.act) settingsAction(b.dataset.act);
  });

  let filterTimer;
  $('#filter').addEventListener('input', () => { clearTimeout(filterTimer); filterTimer = setTimeout(renderTree, 120); });

  $('#new-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#new-name');
    if (!input.value.trim()) { input.focus(); return; }
    if (!session.signedIn()) { needLogin(); return; }
    const name = input.value;
    input.value = '';
    input.blur();
    const res = await createNote(name, S.newParent);
    if (res) openNote(res.id, { mode: 'edit', focus: true });
    else input.value = name;
  });
  $('#new-folder').onclick = async () => {
    const id = await pickFolder({ title: '作成先', icon: 'folder', current: S.newParent || vault.rootId });
    if (!id) return;
    S.newParent = id === vault.rootId ? null : id;
    ls.set('newParent', S.newParent);
    $('#new-folder-name').textContent = folderLabel(S.newParent);
  };

  let searchTimer;
  $('#q').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 250); });
  $('#cache-all').onclick = () => (caching ? (caching = false) : cacheAll());
  $('#results').addEventListener('click', (e) => {
    const b = e.target.closest('[data-open]');
    if (b) openNote(b.dataset.open);
  });

  // ノート画面
  $('#back').onclick = () => closeNote();
  $('#mode').onclick = () => setMode(cur?.mode === 'edit' ? 'view' : 'edit');
  $('#status').onclick = onStatusTap;
  $('#note-more').onclick = async () => {
    if (!cur) return;
    const id = cur.id;
    const v = await sheet({
      title: baseName(cur.name), icon: 'file',
      actions: [
        { label: '全文をコピー', icon: 'copy', value: 'copied', tap: () => copyText(ed.value) },
        { label: '本文だけコピー（プロパティを除く）', icon: 'copy', value: 'copied', tap: () => copyText(splitFrontmatter(ed.value).body.replace(/^\n+/, '')) },
        copyPathAction(id),
        { label: '見出し', icon: 'toc', value: 'toc' },
        ...(cur.readOnly ? [] : [{ label: '検索と置換', icon: 'swap', value: 'find' }]),
        starAction(id),
        { label: '名前を変更', icon: 'type', value: 'rename' },
        { label: '移動', icon: 'folder-move', value: 'move' },
        { label: '削除', icon: 'trash', value: 'delete' },
      ],
    });
    if (v === 'find') openFind();
    if (v === 'toc') outlineSheet();
    if (v === 'star') toggleStar(id);
    if (v === 'rename') renameFile(id);
    if (v === 'move') moveFile(id);
    if (v === 'delete') deleteFile(id);
  };

  $('#preview').addEventListener('click', (e) => {
    const cb = e.target.closest('.cb');
    if (cb) {
      if (cur?.readOnly) return;
      const y = window.scrollY;
      ed.setAll(toggleTaskLine(ed.value, Number(cb.dataset.line)));
      refreshView();
      window.scrollTo(0, y);
      return;
    }
    const tag = e.target.closest('.tag');
    if (tag) { openTag(tag.dataset.tag); return; }
    const wl = e.target.closest('a.wl');
    if (wl) { e.preventDefault(); followLink(wl.dataset.wl); return; }
    const img = e.target.closest('.img-embed img, img.ext');
    if (img) {
      const lb = document.createElement('div');
      lb.className = 'lightbox';
      lb.innerHTML = `<img src="${img.src}" alt="">`;
      lb.onclick = () => lb.remove();
      document.body.appendChild(lb);
    }
  });

  // 編集ツール
  const keep = (fn) => (e) => { e.preventDefault(); fn(); };
  $('#t-undo').addEventListener('pointerdown', keep(() => ed.undo()));
  $('#t-redo').addEventListener('pointerdown', keep(() => ed.redo()));
  $('#t-find').addEventListener('pointerdown', keep(() => (findOpen ? closeFind() : openFind())));
  $('#t-toc').addEventListener('click', () => outlineSheet());
  $('#snips').addEventListener('pointerdown', (e) => { if (e.target.closest('[data-snip]')) e.preventDefault(); });
  $('#snips').addEventListener('click', (e) => { const b = e.target.closest('[data-snip]'); if (b) runSnip(Number(b.dataset.snip)); });
  renderSnips();
  $('#count').onclick = () => {
    S.countMode = { body: 'nospace', nospace: 'all', all: 'body' }[S.countMode];
    ls.set('countMode', S.countMode);
    updateCount();
  };

  // 検索バー
  $('#find-q').addEventListener('input', () => runFind());
  $('#find-q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); gotoMatch(mi + (e.shiftKey ? -1 : 1)); } });
  $('#find-next').onclick = () => gotoMatch(mi + 1);
  $('#find-prev').onclick = () => gotoMatch(mi - 1);
  $('#find-close').onclick = closeFind;
  $('#rep-one').onclick = replaceOne;
  $('#rep-all').onclick = replaceAll;
  $('#opt-re').onclick = () => { fopts.regex = !fopts.regex; ls.set('fRegex', fopts.regex); $('#opt-re').setAttribute('aria-pressed', fopts.regex); runFind(); };
  $('#opt-cs').onclick = () => { fopts.cs = !fopts.cs; ls.set('fCase', fopts.cs); $('#opt-cs').setAttribute('aria-pressed', fopts.cs); runFind(); };

  // キーボード（外付け）
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
    if (mod && e.key.toLowerCase() === 'f' && cur) { e.preventDefault(); openFind(); }
    if (e.key === 'Escape' && findOpen) closeFind();
  });

  // 戻る操作
  addEventListener('popstate', (e) => {
    const id = e.state?.note;
    if (!id && cur) closeNote(true);
    else if (id && id !== cur?.id) openNote(id, { push: false });
  });

  // ソフトウェアキーボードの上にツールバーを出す
  const vv = window.visualViewport;
  if (vv) {
    const bar = $('#note-bar');
    let frame = 0, timer = 0, previous = -1;
    const place = () => {
      frame = 0;
      const off = Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop));
      bar.classList.toggle('kb', innerHeight - vv.height > 80);
      if (off === previous) return;
      previous = off;
      bar.style.translate = '0 ' + (-off) + 'px';
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    vv.addEventListener('resize', () => {
      schedule();
      clearTimeout(timer);
      const note = cur;
      if (innerHeight - vv.height > 80) timer = setTimeout(() => {
        if (cur === note && !ed?.view.composing) revealSoon();
      }, 160);
    });
    vv.addEventListener('scroll', schedule);
    schedule();
  }

  // アプリに戻ってきたら差分を取る。離れるときは保存
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      flushDraft();
      flushWritten();
      if (cur?.dirty) save();
    } else if (session.signedIn() && Date.now() - S.lastSync > 20000) {
      sync();
    } else if (!session.signedIn() && session.everSignedIn()) {
      renewLogin();
    }
  });
  addEventListener('pagehide', () => flushDraft());
  addEventListener('online', () => { sync(); if (cur?.dirty) save(); });
  setInterval(() => {
    if (!document.hidden && session.signedIn() && Date.now() - S.lastSync > 90000) sync();
  }, 15000);
  setInterval(() => { if (S.tab === 'recent' && !cur && !document.hidden) drawClock(); }, 1000);
}

function openTag(tag) {
  closeNote();
  setTab('search');
  $('#q').value = '#' + tag;
  runSearch();
}

async function followLink(target) {
  if (target.startsWith('#')) { scrollToHeading(target.slice(1).replace(/^\^/, '')); return; }
  const f = vault.resolve(target, cur?.id);
  const heading = target.includes('#') ? target.slice(target.indexOf('#') + 1) : '';
  if (f && isMd(f)) { openNote(f.id, { heading }); return; }
  if (f) { toast(f.name, 'file'); return; }
  // 存在しないリンク → 作成を提案
  const name = target.split('#')[0].split('/').pop().replace(/\.md$/i, '');
  const v = await sheet({
    title: name, icon: 'file-plus',
    actions: [{ label: '新しいノートを作成', icon: 'plus', tone: 'primary', value: 'ok' }],
  });
  if (v !== 'ok') return;
  const res = await createNote(name, vault.rootId);
  if (res) openNote(res.id, { mode: 'edit', focus: true });
}

// ===== 起動 =====
async function boot() {
  applyFontSize();
  if (!DEMO) auth.handleRedirect();
  if (history.state?.note) history.replaceState(null, '');
  bindUI();
  $('#demo-chip').hidden = !DEMO;
  $('#btn-demo').hidden = !LOCAL;
  $('#login-sub').textContent = vaultName();
  if (!DEMO && !auth.hasClientId()) {
    $('#login-warn').hidden = false;
    $('#btn-login').disabled = true;
  }

  // 1) キャッシュを即表示
  try {
    const cached = await db.get('kv', 'index');
    if (cached && cached.vaultName === vaultName() && cached.rootId) {
      vault.load(cached.rootId, cached.files, cached.rootName);
      S.pageToken = cached.pageToken;
      S.lastSync = cached.syncedAt || 0;
      S.email = cached.email || '';
    }
    S.drafts = new Set(await db.keys('drafts'));
    const info = await db.get('kv', 'info');
    if (info && info.key === infoKey()) S.info = new Map(info.items);
    else setTimeout(rebuildInfo, 500);
  } catch (e) { console.error(e); }
  updateDraftBadge();

  if (!session.signedIn() && !session.everSignedIn()) {
    show('login');
    session.preload();
    return;
  }
  show('home');
  setTab('recent');
  renderTree();

  // ログインのリダイレクトから戻ってきたら、編集していたノートへ
  const resume = JSON.parse(sessionStorage.getItem('od.resume') || 'null');
  sessionStorage.removeItem('od.resume');
  if (resume?.noteId && vault.get(resume.noteId)) openNote(resume.noteId, { mode: resume.mode });

  session.preload();
  // 2) 裏で Drive と差分を取る
  if (session.signedIn()) { sync(); if (!S.email) fetchAbout(); }
  else renewLogin();

  if ('serviceWorker' in navigator && !LOCAL) navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot();
