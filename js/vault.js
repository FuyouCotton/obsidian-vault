// vault のファイル一覧（メモリ上の索引）と、Obsidian 式のリンク解決
import { FOLDER } from './drive.js';

export const isFolder = (f) => f.mimeType === FOLDER;
export const isMd = (f) => !isFolder(f) && /\.md$/i.test(f.name);
export const IMG_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|heic)$/i;
export const baseName = (name) => name.replace(/\.md$/i, '');
const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });

function joinPath(dir, rel) {
  const parts = dir ? dir.split('/') : [];
  for (const p of rel.split('/')) {
    if (p === '..') parts.pop();
    else if (p && p !== '.') parts.push(p);
  }
  return parts.join('/');
}

export class Vault {
  constructor() {
    this.rootId = null;
    this.rootName = '';
    this.files = new Map();
    this.reindex();
  }

  load(rootId, list, rootName = '') {
    this.rootId = rootId;
    this.rootName = rootName;
    this.files = new Map(list.map((f) => [f.id, f]));
    this.reindex();
  }

  list() { return [...this.files.values()]; }
  get(id) { return this.files.get(id); }
  path(id) { return id === this.rootId ? '' : this.paths.get(id) ?? ''; }
  parentOf(id) { return this.files.get(id)?.parents?.[0] ?? this.rootId; }
  dirOf(id) { const p = this.path(id); return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''; }
  childrenOf(id) { return this.children.get(id) || []; }

  reindex() {
    this.children = new Map();
    for (const f of this.files.values()) {
      const p = f.parents?.[0];
      if (!this.children.has(p)) this.children.set(p, []);
      this.children.get(p).push(f);
    }
    for (const arr of this.children.values()) {
      arr.sort((a, b) => (isFolder(b) - isFolder(a)) || collator.compare(a.name, b.name));
    }
    this.paths = new Map();
    this.mdCount = new Map();
    const walk = (pid, prefix) => {
      let n = 0;
      for (const f of this.childrenOf(pid)) {
        const p = prefix ? prefix + '/' + f.name : f.name;
        this.paths.set(f.id, p);
        if (isFolder(f)) n += walk(f.id, p);
        else if (isMd(f)) n++;
      }
      this.mdCount.set(pid, n);
      return n;
    };
    walk(this.rootId, '');
    // 親が辿れなくなったもの（vault の外へ移動など）は除外
    for (const id of [...this.files.keys()]) if (!this.paths.has(id)) this.files.delete(id);

    this.byPath = new Map();
    this.byName = new Map();
    const add = (map, key, f) => {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(f);
    };
    for (const f of this.files.values()) {
      if (isFolder(f)) continue;
      const p = this.paths.get(f.id).toLowerCase();
      const n = f.name.toLowerCase();
      this.byPath.set(p, f);
      add(this.byName, n, f);
      if (isMd(f)) {
        this.byPath.set(p.replace(/\.md$/, ''), f);
        add(this.byName, n.replace(/\.md$/, ''), f);
      }
    }
  }

  mdFiles() { return this.list().filter(isMd); }
  folders() { return this.list().filter(isFolder); }

  /** [[target]] や ![[target]]、相対パスのリンクをファイルに解決する */
  resolve(target, fromId) {
    let t = String(target).split('#')[0].trim();
    if (!t) return fromId ? this.files.get(fromId) : null;
    try { t = decodeURIComponent(t); } catch {}
    t = t.replace(/^\/+/, '').toLowerCase();
    const fromDir = fromId ? this.dirOf(fromId).toLowerCase() : '';
    for (const c of [joinPath(fromDir, t), joinPath('', t)]) {
      const hit = this.byPath.get(c) || this.byPath.get(c + '.md');
      if (hit) return hit;
    }
    const base = t.split('/').pop();
    let list = this.byName.get(base) || this.byName.get(base + '.md') || [];
    if (t.includes('/')) list = list.filter((f) => {
      const p = this.paths.get(f.id).toLowerCase();
      return p.endsWith(t) || p.endsWith(t + '.md');
    });
    if (!list.length) return null;
    return [...list].sort((a, b) => {
      const sa = this.dirOf(a.id).toLowerCase() === fromDir ? 0 : 1;
      const sb = this.dirOf(b.id).toLowerCase() === fromDir ? 0 : 1;
      return sa - sb || this.paths.get(a.id).length - this.paths.get(b.id).length;
    })[0];
  }

  upsert(f) { this.files.set(f.id, f); }
  remove(id) { this.files.delete(id); }

  /**
   * changes API の結果を反映。新しく vault に入ってきたフォルダの ID を返す
   * （中身はまだ知らないので、呼び出し側で取り直す）
   */
  applyChanges(changes) {
    const newFolders = [];
    const touched = new Set();
    let pending = changes;
    for (let round = 0; round < 5 && pending.length; round++) {
      const later = [];
      for (const c of pending) {
        const f = c.file;
        if (c.removed || !f || f.trashed || f.name.startsWith('.')) {
          if (this.files.delete(c.fileId)) touched.add(c.fileId);
          continue;
        }
        const parent = f.parents?.[0];
        const inside = parent === this.rootId || (this.files.has(parent) && isFolder(this.files.get(parent)));
        if (inside) {
          if (isFolder(f) && !this.files.has(f.id)) newFolders.push(f.id);
          this.files.set(f.id, f);
          touched.add(f.id);
        } else if (this.files.has(f.id)) {
          this.files.delete(f.id);
          touched.add(f.id);
        } else {
          later.push(c); // 親がこのあとの変更で入ってくるかもしれない
        }
      }
      if (later.length === pending.length) break;
      pending = later;
    }
    this.reindex();
    return { newFolders, touched };
  }
}
