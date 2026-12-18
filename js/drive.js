// Google Drive API v3 をブラウザから直接呼ぶ
import { token, AuthError } from './auth.js';

export const FOLDER = 'application/vnd.google-apps.folder';
export const FIELDS = 'id,name,mimeType,parents,modifiedTime,md5Checksum,size,trashed';
const API = 'https://www.googleapis.com/drive/v3';
const UP = 'https://www.googleapis.com/upload/drive/v3';

export class NetError extends Error {
  constructor(msg, status) { super(msg); this.name = 'NetError'; this.status = status; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)).toString();
const quote = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";

async function req(url, opts = {}, as = 'json') {
  for (let attempt = 0; ; attempt++) {
    const t = token();
    if (!t) throw new AuthError();
    let res;
    try {
      res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + t } });
    } catch (e) {
      throw new NetError('offline');
    }
    if (res.ok) {
      if (as === 'json') return res.status === 204 ? null : res.json();
      if (as === 'buffer') return res.arrayBuffer();
      if (as === 'blob') return res.blob();
      return res;
    }
    if (res.status === 401) throw new AuthError();
    let reason = '';
    try { reason = (await res.json())?.error?.errors?.[0]?.reason || ''; } catch {}
    if (res.status === 403 && /insufficient|authError/i.test(reason)) throw new AuthError();
    const retry = res.status === 429 || res.status >= 500 || /rateLimit/i.test(reason);
    if (retry && attempt < 3) { await sleep(500 * 2 ** attempt + Math.random() * 300); continue; }
    throw new NetError(reason || 'http ' + res.status, res.status);
  }
}

export const drive = {
  async about() {
    return req(`${API}/about?fields=user(emailAddress,displayName)`);
  },

  async findFolder(name) {
    const q = `name=${quote(name)} and mimeType='${FOLDER}' and trashed=false`;
    const r = await req(`${API}/files?${qs({ q, fields: 'files(id,name,parents)', pageSize: 50, spaces: 'drive' })}`);
    return r.files || [];
  },

  /** フォルダ以下を幅優先で取得（.obsidian など . で始まるものは除外） */
  async listTree(rootId) {
    const out = [];
    let level = [rootId];
    while (level.length) {
      const next = [];
      const chunks = [];
      for (let i = 0; i < level.length; i += 30) chunks.push(level.slice(i, i + 30));
      // 同時 4 リクエストまで
      for (let i = 0; i < chunks.length; i += 4) {
        await Promise.all(chunks.slice(i, i + 4).map(async (ids) => {
          const q = `(${ids.map((id) => `${quote(id)} in parents`).join(' or ')}) and trashed=false`;
          let pageToken;
          do {
            const r = await req(`${API}/files?${qs({ q, fields: `nextPageToken,files(${FIELDS})`, pageSize: 1000, pageToken, spaces: 'drive' })}`);
            for (const f of r.files || []) {
              if (f.name.startsWith('.')) continue;
              out.push(f);
              if (f.mimeType === FOLDER) next.push(f.id);
            }
            pageToken = r.nextPageToken;
          } while (pageToken);
        }));
      }
      level = next;
    }
    return out;
  },

  async startPageToken() {
    return (await req(`${API}/changes/startPageToken`)).startPageToken;
  },

  /** 前回からの差分。{ changes, newStartPageToken } */
  async changes(pageToken) {
    const all = [];
    let next = pageToken;
    let newStart = null;
    while (next) {
      const r = await req(`${API}/changes?${qs({
        pageToken: next, pageSize: 1000, includeRemoved: true, spaces: 'drive',
        fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FIELDS}))`,
      })}`);
      all.push(...(r.changes || []));
      next = r.nextPageToken;
      newStart = r.newStartPageToken || newStart;
    }
    return { changes: all, newStartPageToken: newStart };
  },

  async meta(id) {
    return req(`${API}/files/${id}?fields=${FIELDS}`);
  },

  async download(id) {
    return req(`${API}/files/${id}?alt=media`, {}, 'buffer');
  },

  async downloadBlob(id) {
    return req(`${API}/files/${id}?alt=media`, {}, 'blob');
  },

  /** 中身だけを置き換える（バイト列をそのまま送る） */
  async upload(id, bytes, mimeType) {
    return req(`${UP}/files/${id}?uploadType=media&fields=${FIELDS}`, {
      method: 'PATCH',
      headers: { 'Content-Type': mimeType || 'text/markdown' },
      body: bytes,
    });
  },

  async create(name, parentId, bytes) {
    const boundary = 'od' + Math.random().toString(36).slice(2);
    const meta = { name, parents: [parentId], mimeType: 'text/markdown' };
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: text/markdown\r\n\r\n`,
      bytes,
      `\r\n--${boundary}--`,
    ]);
    return req(`${UP}/files?uploadType=multipart&fields=${FIELDS}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
  },

  async patch(id, body, params = {}) {
    return req(`${API}/files/${id}?${qs({ ...params, fields: FIELDS })}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },

  trash(id) { return this.patch(id, { trashed: true }); },
  untrash(id) { return this.patch(id, { trashed: false }); },
  rename(id, name) { return this.patch(id, { name }); },
  move(id, from, to) { return this.patch(id, {}, { addParents: to, removeParents: from }); },

  /** Drive の全文検索（キャッシュにない本文も探せる） */
  async fullText(text) {
    const q = `fullText contains ${quote(text)} and trashed=false and mimeType!='${FOLDER}'`;
    const r = await req(`${API}/files?${qs({ q, fields: 'files(id)', pageSize: 200, spaces: 'drive' })}`);
    return (r.files || []).map((f) => f.id);
  },
};
