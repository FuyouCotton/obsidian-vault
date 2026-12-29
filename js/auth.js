// Google ログイン（アクセストークンのみ。秘密の値は扱わない）
// ・Safari のタブでは Google Identity Services のポップアップ
// ・ホーム画面アプリ（standalone）ではポップアップが戻ってこないことがあるため、
//   同じ OAuth をリダイレクトで行う（編集中の内容は IndexedDB に退避済み）
export const SCOPE = 'https://www.googleapis.com/auth/drive';
const KEY = 'od.token';
const HINT = 'od.hint';
const SILENT = 'od.silent'; // 自動ログインを試した印。成功すると消える（失敗を繰り返さないため）

export class AuthError extends Error {
  constructor(msg = 'auth') { super(msg); this.name = 'AuthError'; }
}

const cfg = () => window.APP_CONFIG || {};
export const isStandalone = () =>
  navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
export const hasClientId = () => /^[\w-]+\.apps\.googleusercontent\.com$/.test(cfg().clientId || '') && !/^YOUR_/.test(cfg().clientId);

let listeners = [];
export const onAuthChange = (fn) => listeners.push(fn);
const emit = () => listeners.forEach((fn) => fn(isSignedIn()));

function read() {
  try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; }
}
function store(token, expiresIn) {
  // 期限の 1 分前を実質の期限にする
  localStorage.setItem(KEY, JSON.stringify({ token, exp: Date.now() + (Number(expiresIn) - 60) * 1000 }));
  localStorage.removeItem(SILENT);
  emit();
}

export function token() {
  const t = read();
  return t && t.exp > Date.now() ? t.token : null;
}
export const isSignedIn = () => !!token();
export const hasEverSignedIn = () => !!read();

export function expire() {
  const t = read();
  if (t) localStorage.setItem(KEY, JSON.stringify({ ...t, exp: 0 }));
  emit();
}

export function setHint(email) { if (email) localStorage.setItem(HINT, email); }
const hint = () => localStorage.getItem(HINT) || '';

/** リダイレクトから戻ってきたときの処理。起動直後に呼ぶ */
export function handleRedirect() {
  if (!/[#&](access_token|error)=/.test(location.hash)) return false;
  const p = new URLSearchParams(location.hash.slice(1));
  const ok = p.get('state') && p.get('state') === localStorage.getItem('od.state');
  localStorage.removeItem('od.state');
  history.replaceState(null, '', location.pathname + location.search);
  if (ok && p.get('access_token')) {
    store(p.get('access_token'), p.get('expires_in') || 3600);
    return true;
  }
  return false;
}

// ---- GIS（ポップアップ） ----
let gisPromise = null;
let client = null;
let pending = null;

export function preload() {
  if (isStandalone() || !hasClientId()) return Promise.resolve();
  if (!gisPromise) {
    gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => {
        client = google.accounts.oauth2.initTokenClient({
          client_id: cfg().clientId,
          scope: SCOPE,
          callback: (r) => {
            if (r.error) pending?.reject(new Error(r.error));
            else { store(r.access_token, r.expires_in); pending?.resolve(r.access_token); }
            pending = null;
          },
          error_callback: (e) => { pending?.reject(new Error(e?.type || 'popup')); pending = null; },
        });
        resolve();
      };
      s.onerror = () => { gisPromise = null; reject(new Error('gis')); };
      document.head.appendChild(s);
    });
  }
  return gisPromise;
}

/**
 * ボタンのタップ処理の中から「同期的に」呼ぶこと（ポップアップブロック対策）。
 * standalone ではページ遷移するので、この Promise は解決しない。
 */
export function login() {
  if (isStandalone() || !client) return redirectLogin();
  return new Promise((resolve, reject) => {
    pending = { resolve, reject };
    const h = hint();
    client.requestAccessToken(h ? { prompt: '', login_hint: h } : { prompt: 'select_account' });
  });
}

/**
 * 期限切れのとき、画面を出さずにトークンを取り直す（Google 側にログインが残っていれば操作は不要）。
 * ページ遷移するので、入力中でないときだけ呼ぶ。遷移しなかったら false を返す。
 * canLeave: 通信の確認が終わった時点で、まだ遷移してよいか
 */
export async function silentLogin(canLeave) {
  if (!hasClientId() || !hint() || localStorage.getItem(SILENT)) return false;
  // 圏外のまま遷移するとエラー画面で止まるので、先に Google へつながるか確かめる
  try {
    await fetch('https://accounts.google.com/generate_204', { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(3000) });
  } catch { return false; }
  if (!canLeave()) return false;
  localStorage.setItem(SILENT, '1');
  redirectLogin(true);
  return true;
}

function redirectLogin(silent = false) {
  const state = crypto.getRandomValues(new Uint32Array(4)).join('-');
  localStorage.setItem('od.state', state);
  const p = new URLSearchParams({
    client_id: cfg().clientId,
    redirect_uri: location.origin + location.pathname,
    response_type: 'token',
    scope: SCOPE,
    include_granted_scopes: 'true',
    state,
  });
  const h = hint();
  if (h) p.set('login_hint', h);
  else p.set('prompt', 'select_account');
  if (silent) p.set('prompt', 'none');
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + p;
  if (silent) location.replace(url);
  else location.href = url;
  return new Promise(() => {});
}

export function signOut() {
  const t = read();
  localStorage.removeItem(KEY);
  localStorage.removeItem(HINT);
  if (t?.token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(t.token, () => {});
  emit();
}
