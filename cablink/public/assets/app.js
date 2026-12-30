'use strict';

// ---- 共通 ----
const state = {
  session: null, view: null, threadId: null, latestId: null, unread: null,
  secondsLeft: 0, secondsAt: 0, warned: false, pollTimer: null, tickTimer: null,
  quick: null, threadFilter: 'all',
};
const root = document.getElementById('app');
const collator = new Intl.Collator('ja', { numeric: true });
// operator.php ではオペレーター向けの画面（トーク・まとめて送信・接続状況のみ）にする
const APP_MODE = document.body.dataset.mode || 'full';
const ROLE_LABEL = { admin: '運行管理者', operator: 'オペレーター', crew: '乗務員' };
const isStaff = (role) => role === 'admin' || role === 'operator';
// タブの名前の元（会社名を設定したら「〇〇交通 - CabLink」にする。applyCompanyTitle で変わる）
let BASE_TITLE = document.title;
// 読み込んだプログラムのバージョン（index.php が app.js?v=… で渡す）
const LOADED_VERSION = new URL(document.currentScript.src).searchParams.get('v') || '';

// サーバーが新しいバージョンになっていたら画面を読み直す（同じバージョンでは1回だけ）
function reloadIfOutdated(serverVersion) {
  if (!serverVersion || !LOADED_VERSION || serverVersion === LOADED_VERSION) return false;
  try {
    if (sessionStorage.getItem('cablink.reloadedFor') === serverVersion) return false;
    sessionStorage.setItem('cablink.reloadedFor', serverVersion);
  } catch (e) { /* 保存できない環境でも読み直す */ }
  location.reload();
  return true;
}

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    // style は属性としては入れない（CSP の style-src 'self' で止められるため）。CSSOM で入れるのは許される
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'checked' || k === 'disabled' || k === 'required' || k === 'multiple' || k === 'selected') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c.nodeType ? c : String(c));
  }
  return el;
}

function toast(text, isError) {
  // 要素は覚えておく（dialog の中に移したあと、その dialog ごと消えても使い回せるように）
  const t = toast.el || (toast.el = document.getElementById('toast'));
  // 画面（dialog）を開いているときは、その中に移して前に出す（そうしないと dialog の裏に隠れて見えない）
  const dialogs = document.querySelectorAll('dialog[open]');
  const host = dialogs.length ? dialogs[dialogs.length - 1] : document.body;
  if (t.parentNode !== host) host.append(t);
  t.textContent = text;
  t.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = ''; }, isError ? 6000 : 3000);
}

async function api(action, opts = {}) {
  const url = new URL('api.php', location.href);
  url.searchParams.set('action', action);
  for (const [k, v] of Object.entries(opts.params || {})) url.searchParams.set(k, v);
  const init = { method: opts.form || opts.body ? 'POST' : (opts.method || 'GET'), headers: {}, credentials: 'same-origin' };
  if (init.method === 'POST' && state.session && state.session.csrf) init.headers['X-CSRF-Token'] = state.session.csrf;
  if (opts.form) init.body = opts.form;
  else if (opts.body) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new Error('サーバーに接続できません。通信状況を確認してください。');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'エラーが発生しました');
    err.status = res.status;
    if (res.status === 401 && action !== 'login') {
      await boot('自動ログアウトまたはログアウトされました。再度ログインしてください。');
    }
    throw err;
  }
  return data;
}

async function run(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e.status !== 401) toast(e.message, true);
    return undefined;
  }
}

function fmtTime(s) {
  if (!s) return '—';
  const m = s.match(/^\d{4}-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  return m ? `${+m[1]}/${+m[2]} ${m[3]}:${m[4]}` : s;
}

function fmtSize(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + 'MB' : Math.ceil(n / 1024) + 'KB';
}

// 乗務員の表示：乗務員CDを先頭に、名前と「今の」無線番号（ログイン中の番号。無ければ未入力）を添える
function crewLabel(u) {
  return `${u.code} ${u.name}（無線 ${u.radio_no || '未入力'}）`;
}

function radioTag(u) {
  return u.radio_no
    ? h('span', { class: 'radio-tag' }, `無線 ${u.radio_no}`)
    : h('span', { class: 'radio-tag none', title: '今のログインで無線番号が入力されていません' }, '無線 未入力');
}

function crewHeading(u) {
  return [h('b', { class: 'crew-code' }, u.code), h('span', { class: 'crew-name' }, u.name), radioTag(u)];
}

// 検索：全角・半角や大文字・小文字、空白の違いを気にせず探せるようにそろえてから比べる
function normalizeSearch(v) {
  return String(v || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function matchesSearch(u, q) {
  const key = normalizeSearch(q);
  if (!key) return true;
  return [u.name, u.code, u.radio_no].some((v) => v && normalizeSearch(v).includes(key));
}

function searchBox(onInput, label) {
  return h('input', { type: 'search', placeholder: '氏名、乗務員CD、無線番号で検索', 'aria-label': label, oninput: onInput });
}

// 入力欄の右端に「ⓧ」（中身をまとめて消す）を付ける。中身があるときだけ出す
function withClear(input) {
  const btn = h('button', {
    class: 'input-clear-btn', type: 'button', tabindex: '-1', 'aria-label': '入力を消す', title: '入力を消す', hidden: true,
    // 押した瞬間に入力欄からフォーカスが外れてキーボードが閉じないようにする
    onmousedown: (e) => e.preventDefault(),
    onclick: () => {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    },
  }, '×');
  const sync = () => { btn.hidden = input.value === ''; };
  input.addEventListener('input', sync);
  input.addEventListener('change', sync); // ブラウザの自動入力など
  // 値をプログラムで入れたとき（QRコードの乗務員CDなど）にも合わせる
  setTimeout(sync, 0);
  return h('div', { class: 'input-clear' }, input, btn);
}

function openDialog(title, content, actions, cls) {
  const closeDialog = () => { d.close(); d.remove(); };
  // 見出しの行の右端に「×」を置く（下の「閉じる」はスクロールしないと見えないことがあるため）。
  // 「×」で閉じたときも、dialog の close イベントで各画面の後片付けが動く
  const d = h('dialog', { class: 'dialog' + (cls ? ' ' + cls : '') },
    h('div', { class: 'dialog-head' },
      h('h2', {}, title),
      h('button', { class: 'dialog-x', type: 'button', 'aria-label': '閉じる', title: '閉じる', onclick: closeDialog }, '×')),
    content,
    h('div', { class: 'dialog-actions' }, actions(closeDialog)));
  d.addEventListener('cancel', () => setTimeout(() => d.remove(), 0));
  document.body.append(d);
  d.showModal();
  return d;
}

function confirmDialog(title, text, okLabel, danger) {
  return new Promise((resolve) => {
    const d = openDialog(title, h('p', { class: 'confirm-text' }, text), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: () => { resolve(false); close(); } }, 'キャンセル'),
      h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), type: 'button', onclick: () => { resolve(true); close(); } }, okLabel),
    ]);
    // 「×」や Esc で閉じたときは「キャンセル」と同じ（ボタンで先に決まっていれば、こちらは何もしない）
    d.addEventListener('close', () => resolve(false));
  });
}

// ---- 初回パスワードの配布用紙（A4で印刷） ----
function appBaseUrl() {
  // 正式なアドレスが設定されていれば、それを使う（以前のアドレスで開いて配布用紙を印刷しても、QRコードは新しいアドレスになる）
  const canon = state.session && state.session.canonical_url;
  return canon || new URL('./', location.href).href;
}

// ---- Android アプリの更新（メニュー「アプリの更新」と、新しい版が出たときの1回のお知らせ） ----
function appUpdateInfo() {
  if (!env.androidApp || !state.session) return null;
  const latest = state.session.android_app_latest || null;
  const cur = env.appVersion;
  // 版が分からない（アプリ 1.1.0 以前）ときも、更新できるようにする
  const needs = !!latest && (!cur || latest.code > cur.code);
  return { latest, cur, needs };
}
function appUpdateSteps() {
  return h('ol', { class: 'install-steps' },
    h('li', {}, '下のボタンを押すと、新しいアプリのダウンロードが始まります（「ファイルをダウンロードしますか？」と出たら「ダウンロード」）。'),
    h('li', {}, 'ダウンロードが終わったら「開く」を押し、「アップデート」を押します。'),
    h('li', {}, '「この提供元のアプリを許可」と出たときは、「設定」でオンにしてから「←」で戻ります。'),
    h('li', {}, '更新が終わったら、CabLink を開き直してください。ログインと設定はそのまま残ります。'));
}
function appUpdateButton() {
  return h('a', { class: 'btn primary wide', href: 'app/cablink.apk', download: 'cablink.apk' }, 'アプリを最新の版に更新する');
}
function appUpdateSection() {
  const info = appUpdateInfo();
  if (!info || !info.latest) return null;
  const now = info.cur ? info.cur.name : '1.1.0 以前';
  return h('div', { class: 'stack' },
    h('h3', {}, 'アプリの更新'),
    h('p', { class: 'hint' }, `このアプリ：${now}　／　最新：${info.latest.name}`),
    ...(info.needs ? [appUpdateSteps(), appUpdateButton()] : [h('p', { class: 'hint' }, '最新の版です。')]));
}
// 新しい版が出たら、アプリを開いたときに1回だけ知らせる（版ごとに1回。「あとで」でも、次の版までは出さない）
function maybeShowAppUpdateNotice() {
  const info = appUpdateInfo();
  if (!info || !info.needs) return;
  const key = 'cablink.appUpdateNotified';
  try { if (localStorage.getItem(key) === String(info.latest.code)) return; } catch (e) { return; }
  whenNoDialog(() => {
    try { localStorage.setItem(key, String(info.latest.code)); } catch (e) { /* 無視 */ }
    openDialog('📱 アプリの新しい版があります', h('div', { class: 'stack' },
      h('p', {}, `CabLink アプリの新しい版（${info.latest.name}）があります。更新してください。`),
      appUpdateSteps()), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'あとで'),
      h('a', { class: 'btn primary', href: 'app/cablink.apk', download: 'cablink.apk', onclick: () => setTimeout(close, 300) }, '今すぐ更新'),
    ], 'notice-dialog');
  });
}

// ---- アドレスが変わったときの知らせ ----
// 正式なアドレス（設定 → 会社名・営業所）とちがうアドレスで開いたとき、画面の上に知らせる
function movedTargetUrl(canon) {
  // 今のページ（index.php・operator.php など）と、配布用紙のQRコードの乗務員CDを引き継ぐ
  const here = new URL('./', location.href);
  const tail = location.pathname.slice(here.pathname.length);
  const code = new URLSearchParams(location.search).get('code');
  return canon + tail + (code ? `?code=${encodeURIComponent(code.slice(0, 30))}` : '');
}
function movedNotice(canon) {
  if (!canon || location.href.startsWith(canon)) return null;
  return h('div', { class: 'moved-notice', role: 'alert' },
    h('b', {}, '🔔 CabLinkのアドレスが変わりました'),
    h('span', { class: 'moved-url' }, canon),
    h('span', {}, '新しいアドレスで開き、もう一度ログインしてください。ホーム画面に追加している方は、入れ直しが必要です。'),
    h('span', { class: 'moved-actions' },
      h('a', { class: 'btn primary small', href: movedTargetUrl(canon) }, '新しいアドレスで開く'),
      h('a', { class: 'btn ghost small', href: canon + 'moved.html' }, '移り方の説明')));
}

// Androidアプリ版の案内ページ（配布用紙のQRコードから開いたときの乗務員CDを引き継ぐ）
function androidGuideUrl(code) {
  const c = code || new URLSearchParams(location.search).get('code');
  return 'android.html' + (c ? `?code=${encodeURIComponent(String(c).slice(0, 30))}` : '');
}

function fmtDateJa(d) {
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function slipFor(p) {
  const staff = isStaff(p.role);
  const base = appBaseUrl() + (p.role === 'operator' ? 'operator.php' : '');
  const qrUrl = `${base}?code=${encodeURIComponent(p.code)}`;
  const days = state.session ? state.session.retention_days : 7;
  const roleText = (staff ? ROLE_LABEL[p.role] : `乗務員${p.work_type ? '・' + p.work_type : ''}`) + (p.office ? `　／　${p.office}` : '');
  const company = state.session ? state.session.company_name : '';
  const androidApp = !staff && state.session && state.session.android_app;
  const androidUrl = appBaseUrl() + androidGuideUrl(p.code);
  const steps = staff
    ? [
      'パソコンまたはスマートフォンのブラウザ（Chrome・Edge・Safari）で、右のURLを開きます。',
      '乗務員CDと初期パスワードを入力して「ログイン」を押します。',
      '新しいパスワード（英字＋数字で8文字以上）を決めて変更します。次回からは新しいパスワードを使います。',
      '「メニュー」→「通知をオンにする」を押すと、新着メッセージを通知で受け取れます。',
    ]
    : [
      'スマートフォンのカメラで右のQRコードを読み取ります（またはURLを入力します）。',
      '初期パスワードを入力して「ログイン」を押します。無線番号は入力しなくてもかまいません。',
      '新しいパスワード（英字＋数字で8文字以上。例：tsurumi58）に変更します。',
      ...(androidApp
        ? ['ホーム画面に追加し（iPhoneはSafariの共有ボタン→「ホーム画面に追加」、Androidは下の欄）、そこから開いて「通知をオンにする」→「許可」を選びます。']
        : [
          '画面の案内にしたがって、ホーム画面に追加（インストール）します。iPhoneはSafariの共有ボタン→「ホーム画面に追加」、Androidは右上の「︙」→「アプリをインストール」です。',
          'ホーム画面のCabLinkから開いてログインし、「通知をオンにする」を押して「許可」を選びます。',
        ]),
    ];
  const features = staff
    ? ['乗務員とのメッセージのやり取り（トーク）', '全員・勤務形態別・選んだ乗務員へのまとめて送信と既読の確認', '乗務員の接続状況の確認', '写真や書類（PDFなど）の送受信']
    : ['運行管理者とのメッセージのやり取り', '写真や書類（PDFなど）の送受信', '「定型文」でボタン1つの返信', '新着メッセージの通知',
      ...((state.session && state.session.nippou_enabled) ? ['営収メモ（出庫・営業の記録。メモはスマホの中だけ）'] : [])];
  return h('section', { class: 'slip' },
    h('header', { class: 'slip-head' },
      h('div', { class: 'slip-brand' }, 'CabLink', h('span', {}, company ? `${company}　乗務員メッセージアプリ` : '乗務員メッセージアプリ')),
      h('div', { class: 'slip-date' }, `発行日：${fmtDateJa(new Date())}`)),
    h('div', { class: 'slip-name' },
      h('span', { class: 'slip-name-main' }, `${p.name} 様`),
      h('span', { class: 'slip-name-sub' }, `乗務員CD ${p.code}　／　${roleText}`)),
    h('p', { class: 'slip-lead' }, staff
      ? 'CabLink（キャブリンク）は、運行管理者・オペレーターと乗務員がメッセージをやり取りするためのアプリです。'
      : 'CabLink（キャブリンク）は、運行管理者と乗務員がスマートフォンでメッセージをやり取りするためのアプリです。'),
    h('ul', { class: 'slip-features' }, features.map((f) => h('li', {}, f))),
    h('div', { class: 'slip-grid' },
      h('div', { class: 'slip-box slip-login' },
        h('h3', {}, 'ログイン情報'),
        h('dl', {},
          h('dt', {}, '乗務員CD'), h('dd', { class: 'slip-code' }, p.code),
          h('dt', {}, '初期パスワード'), h('dd', { class: 'slip-pw' }, p.password)),
        h('p', { class: 'slip-small' }, '初期パスワードは、最初のログインで新しいパスワードに変更します。')),
      h('div', { class: 'slip-box slip-access' },
        h('h3', {}, 'アクセス先'),
        h('div', { class: 'slip-qr' }, QR.toSvg(qrUrl, androidApp ? '32mm' : '38mm')),
        h('p', { class: 'slip-url' }, base),
        h('p', { class: 'slip-small' }, 'QRコードを読み取ると、乗務員CDが入力された状態でログイン画面が開きます。'))),
    h('h3', { class: 'slip-h' }, 'はじめての使い方'),
    h('ol', { class: 'slip-steps' }, steps.map((t) => h('li', {}, t))),
    androidApp ? h('div', { class: 'slip-android' },
      h('div', {},
        h('h3', { class: 'slip-h' }, 'Androidスマートフォンの方へ（アプリ版もあります）'),
        h('p', { class: 'slip-android-text' },
          'Androidでは「Androidアプリ版」も使えます（画面・使い方は同じ）。通知が「CabLink」アプリとして届くので、確実に受け取りたい方におすすめです。右のQRコード（またはログイン画面の「Androidスマホの方へ」）で、WEB版との違いと入れ方を案内します。')),
      h('div', { class: 'slip-android-qr' }, QR.toSvg(androidUrl, '21mm'), h('p', {}, 'アプリ版の案内'))) : null,
    h('h3', { class: 'slip-h' }, 'ご注意'),
    h('ul', { class: 'slip-notes' },
      h('li', {}, 'この用紙は本人以外に見せないでください。パスワードを変更したら、シュレッダーなどで処分してください。'),
      h('li', {}, 'パスワードを忘れたときや、5回間違えてロックされたときは、運行管理者にパスワードの再発行を依頼してください。'),
      staff ? null : h('li', {}, 'ここでのやり取りは、ほかの乗務員からは見えません。'),
      h('li', {}, `メッセージと添付ファイルは${days}日後に自動で削除されます。文章は「📝 文章を保存」、添付ファイルは「📎 〇〇を保存」で残せます。`),
      h('li', {}, '運転中は操作しないでください。安全な場所に停車してから確認してください。')),
    h('footer', { class: 'slip-foot' }, 'わからないことがあれば、運行管理者にお問い合わせください。'));
}

function printSlips(people) {
  printNodes(people.map(slipFor));
}

// 印刷用の部品を #print-area に入れて印刷する（印刷の画面で「PDFに保存」も選べる）
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function startPrint(nodes) {
  document.getElementById('print-area')?.remove();
  const area = h('div', { id: 'print-area' }, nodes);
  document.body.append(area);
  const cleanup = () => { area.remove(); window.removeEventListener('afterprint', cleanup); };
  window.addEventListener('afterprint', cleanup);
  return area;
}

// 印刷（A4）。opts.name はファイルで共有するときの名前
function printNodes(nodes, opts = {}) {
  // iPhone・iPad は、ボタンを押したその場で window.print() を呼ばないと印刷の画面が開かない
  // （データを読み込んでから呼ぶと、何も起きない。ホーム画面のアプリでは印刷そのものが使えないこともある）。
  // そこで、まずアプリの中に印刷のプレビューを出し、「印刷する」「ファイルで共有」を押してもらう
  if (isIOS()) { printPreview(nodes, opts); return; }
  startPrint(nodes);
  // 描画が終わってから印刷画面を開く
  requestAnimationFrame(() => setTimeout(() => window.print(), 50));
}

// 印刷用の内容を、1つの HTML ファイルにする（スタイルは app.css をそのまま入れる）
function printHtmlFile(nodes, name) {
  let css = '';
  for (const sheet of document.styleSheets) {
    try { if (sheet.href && sheet.href.includes('app.css')) css += [...sheet.cssRules].map((r) => r.cssText).join('\n'); } catch { /* 読めないスタイルは使わない */ }
  }
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const body = nodes.map((n) => n.outerHTML).join('');
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(name)}</title>`
    + `<style>${css}\nbody{background:#fff;margin:0;padding:12px;}#print-area{display:block;}</style></head><body><div id="print-area">${body}</div></body></html>`;
  return new File([html], `${name}.html`, { type: 'text/html' });
}

function printPreview(nodes, opts) {
  const name = opts.name || 'CabLink';
  const inner = h('div', { class: 'print-preview-page' }, nodes.map((n) => n.cloneNode(true)));
  const frame = h('div', { class: 'print-preview' }, inner);
  const file = printHtmlFile(nodes, name);
  const canShare = !!(navigator.canShare && navigator.canShare({ files: [file] }));
  const dlg = openDialog('印刷・PDF', h('div', { class: 'stack' },
    h('p', { class: 'hint' }, '「印刷する」を押すと印刷の画面が開きます。PDFにするときは、印刷の画面で右上の共有ボタン（□↑）から「ファイルに保存」を選びます。'
      + (canShare ? '印刷の画面が開かないときは「ファイルで共有」を押し、「ファイルに保存」や「プリント」を選んでください。' : '')),
    frame), (close) => [
    h('button', { class: 'btn ghost', type: 'button', onclick: close }, '閉じる'),
    canShare ? h('button', {
      class: 'btn ghost', type: 'button',
      onclick: async () => {
        try { await navigator.share({ files: [file], title: name }); } catch (e) { if (e.name !== 'AbortError') toast('共有できませんでした', true); }
      },
    }, '📤 ファイルで共有') : null,
    // 押したその場で印刷の画面を開く（ここで await などを挟まない）
    h('button', { class: 'btn primary', type: 'button', onclick: () => { startPrint(nodes.map((n) => n.cloneNode(true))); window.print(); } }, '🖨 印刷する'),
  ].filter(Boolean), 'print-preview-dialog');
  // A4 の幅のまま、画面の幅に合わせて縮めて見せる
  requestAnimationFrame(() => {
    const s = Math.min(1, frame.clientWidth / inner.scrollWidth);
    inner.style.transform = `scale(${s})`;
    frame.style.height = `${Math.ceil(inner.scrollHeight * s) + 2}px`;
  });
  return dlg;
}

function showPassword(user, password) {
  const box = h('div', {},
    h('p', {}, `${user.name}（${user.code}）の初回パスワード（数字6桁）です。この画面を閉じると再表示できません。本人に伝えてください。初回ログイン後に、本人が新しいパスワードに変更します。`),
    h('p', { class: 'password-box' }, password));
  openDialog('初回パスワード', box, (close) => [
    h('button', { class: 'btn ghost', type: 'button', onclick: () => printSlips([{ ...user, password }]) }, '印刷する'),
    h('button', {
      class: 'btn ghost', type: 'button',
      onclick: async () => {
        try { await navigator.clipboard.writeText(password); toast('コピーしました'); }
        catch (e) { toast('コピーできませんでした', true); }
      },
    }, 'コピー'),
    h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる'),
  ]);
}

// 並べ替えできる表。列の見出しを押すと昇順・降順が切り替わる。
function sortableTable(columns, getRows, initialKey, rowClass) {
  const sort = { key: initialKey, dir: 1 };
  const thead = h('thead', {});
  const tbody = h('tbody', {});
  const isEmpty = (v) => v === null || v === undefined || v === '';
  function draw() {
    thead.replaceChildren(h('tr', {}, columns.map((c) => {
      if (c.sort === false) return h('th', {}, c.label);
      const active = sort.key === c.key;
      return h('th', { 'aria-sort': active ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none' },
        h('button', {
          type: 'button', class: 'sort' + (active ? ' active' : ''),
          onclick: () => { if (active) sort.dir *= -1; else { sort.key = c.key; sort.dir = 1; } draw(); },
        }, c.label, h('span', { class: 'arrow', 'aria-hidden': 'true' }, active ? (sort.dir > 0 ? '▲' : '▼') : '⇅')));
    })));
    const col = columns.find((c) => c.key === sort.key);
    const rows = getRows().slice().sort((a, b) => {
      const x = col.value(a);
      const y = col.value(b);
      if (isEmpty(x) || isEmpty(y)) return isEmpty(x) === isEmpty(y) ? 0 : (isEmpty(x) ? 1 : -1);
      const r = typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y));
      return r * sort.dir;
    });
    tbody.replaceChildren(...(rows.length ? rows.map((r) => h('tr', { class: rowClass ? rowClass(r) : '' },
      columns.map((c) => h('td', { class: c.cls || null, 'data-label': c.label }, c.render ? c.render(r) : (isEmpty(c.value(r)) ? '—' : c.value(r))))))
      : [h('tr', {}, h('td', { colspan: columns.length, class: 'empty' }, '該当する行はありません。'))]));
  }
  return { el: h('div', { class: 'table-wrap' }, h('table', {}, thead, tbody)), draw };
}

// ---- 利用環境の判定（案内の文面を端末に合わせるため） ----
const env = (() => {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  let browser = 'other';
  if (/EdgA?\//.test(ua) || /Edg\//.test(ua)) browser = 'edge';
  else if (/SamsungBrowser/.test(ua)) browser = 'samsung';
  else if (/CriOS|Chrome\//.test(ua)) browser = 'chrome';
  else if (/FxiOS|Firefox\//.test(ua)) browser = 'firefox';
  else if (/Safari\//.test(ua)) browser = 'safari';
  // Android アプリ（TWA）から開いたか。アプリは ?source=android を付けて開く。
  // localStorage は Chrome と共有されるので使わず、そのタブの間だけ覚える
  let androidApp = false;
  try {
    androidApp = new URLSearchParams(location.search).get('source') === 'android'
      || document.referrer.startsWith('android-app://')
      || sessionStorage.getItem('cablink.androidApp') === '1';
    if (androidApp) sessionStorage.setItem('cablink.androidApp', '1');
  } catch (e) { /* 保存できない環境 */ }
  // Android アプリの版（アプリ 1.2.0 から、開くURLに app_ver・app_code が付く）。リンクから開いたときにも使えるよう、端末に覚えておく
  let appVersion = null;
  try {
    const q = new URLSearchParams(location.search);
    const code = parseInt(q.get('app_code') || '', 10);
    if (androidApp && code > 0) {
      appVersion = { code, name: (q.get('app_ver') || '').replace(/[^0-9A-Za-z.-]/g, '').slice(0, 20) };
      localStorage.setItem('cablink.androidAppVersion', JSON.stringify(appVersion));
    } else if (androidApp) {
      const saved = JSON.parse(localStorage.getItem('cablink.androidAppVersion') || 'null');
      if (saved && saved.code > 0) appVersion = saved;
    }
  } catch (e) { /* 保存できない環境 */ }
  return {
    ios,
    android,
    mobile: ios || android,
    browser,
    iosSafari: ios && browser === 'safari',
    androidApp,
    appVersion, // null のときは版が分からない（アプリ 1.1.0 以前）
    standalone: () => androidApp || window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
  };
})();

// Android Chrome などが出す「インストール」の確認を、ボタンから出せるように取っておく
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  document.querySelectorAll('.install-now').forEach((b) => { b.hidden = false; });
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  toast('インストールしました。ホーム画面のCabLinkから開いてください。');
});

// 通知がブロックされているときの直し方（端末ごと）
function deniedHint() {
  if (env.ios) {
    return '通知がオフになっています。iPhoneの「設定」アプリ →「通知」→「CabLink」を開き、「通知を許可」をオンにしてください。';
  }
  if (env.android && env.standalone()) {
    return '通知がオフになっています。スマホの「設定」→「アプリ」→「CabLink」→「通知」をオンにしてください。';
  }
  if (env.android) {
    return env.browser === 'samsung'
      ? `通知がブロックされています。Samsung Internetの「≡」→「設定」→「サイトとダウンロード」→「通知」で、${location.hostname} を許可してください。`
      : `通知がブロックされています。Chromeの右上「︙」→「設定」→「サイトの設定」→「通知」で、${location.hostname} を「許可」にしてください。`;
  }
  if (env.browser === 'firefox') {
    return '通知がブロックされています。アドレスバー左の通知アイコン（または鍵アイコン）から、通知のブロックを解除してください。';
  }
  if (env.browser === 'safari') {
    return `通知がブロックされています。Safariの「設定」→「Webサイト」→「通知」で、${location.hostname} を「許可」にしてください。`;
  }
  return '通知がブロックされています。アドレスバー左の鍵（サイト情報）アイコンをクリックし、「通知」を「許可」にしてから画面を再読み込みしてください。'
    + 'それでも表示されない場合は、Windowsの「設定」→「システム」→「通知」で、使っているブラウザの通知がオンか確認してください。';
}

function pushUnsupportedHint() {
  if (env.ios && !env.standalone()) {
    return 'iPhoneでは、ホーム画面に追加したCabLinkから開くと通知を設定できます（iOS 16.4以降）。';
  }
  if (env.ios) return 'iOSを16.4以降に更新すると通知を使えます。';
  return 'Chrome、Edgeなどの新しいブラウザで開いてください。シークレットウィンドウでは使えません。';
}

// ---- プッシュ通知 ----
const push = {
  supported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  },
  async subscription() {
    if (!this.supported()) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? reg.pushManager.getSubscription() : null;
  },
  async status() {
    if (!this.supported()) return 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    return (await this.subscription()) ? 'on' : 'off';
  },
  keyBytes(b64) {
    const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  },
  // 手順ごとに失敗理由を分かる言葉で返す
  async enable() {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      throw new Error(perm === 'denied'
        ? deniedHint()
        : '通知の許可が選ばれませんでした。もう一度押して「許可」を選んでください。');
    }
    let reg;
    try {
      reg = await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
    } catch (e) {
      throw new Error(`通知の準備に失敗しました（${e.name}: ${e.message}）。シークレットウィンドウでは使えません。`);
    }
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      try {
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: this.keyBytes(state.session.push_public_key) });
      } catch (e) {
        let hint = 'ブラウザがこの方式の通知に対応していない可能性があります。';
        if (e.name === 'AbortError') {
          hint = env.mobile
            ? '通知サービスに接続できませんでした。電波の良い場所でもう一度お試しください。'
            : 'ブラウザの通知サービスに接続できませんでした。Braveでは「設定→プライバシー→プッシュメッセージにGoogleのサービスを使用」をオンにしてください。社内ネットワークで通知サービスが遮断されている場合もあります。';
        } else if (e.name === 'NotAllowedError') {
          hint = deniedHint();
        }
        throw new Error(`通知の登録に失敗しました（${e.name}: ${e.message}）。${hint}`);
      }
    }
    await api('push_subscribe', { body: { ...sub.toJSON(), device_id: deviceId() } });
    this.setWanted(true);
  },
  async disable() {
    this.setWanted(false);
    const sub = await this.subscription();
    if (sub) {
      await api('push_unsubscribe', { body: { endpoint: sub.endpoint } });
      await sub.unsubscribe();
    }
  },
  // この端末で「通知をオンにする」を選んだか（自分でオフにしたときは、自動で登録し直さないため）
  wanted() {
    try { return localStorage.getItem('cablink.pushWanted') === '1'; } catch (e) { return false; }
  },
  setWanted(on) {
    try { if (on) localStorage.setItem('cablink.pushWanted', '1'); else localStorage.removeItem('cablink.pushWanted'); } catch (e) { /* 記憶できない環境 */ }
  },
  // 起動時：サービスワーカーを更新し、既存の通知登録を今のログイン利用者に結び付け直す。
  // Android では通知の許可を切り替えたときなどに、ブラウザが登録を取り消すことがある。
  // 通知が許可されたままで登録だけが消えていたら、確認なしで登録し直す（自分でオフにした端末は除く）
  async refresh() {
    if (!this.supported()) return;
    try {
      const reg = await navigator.serviceWorker.register('sw.js');
      let sub = await this.subscription();
      if (sub) {
        this.setWanted(true);
      } else if (this.wanted() && Notification.permission === 'granted' && state.session && state.session.push_public_key) {
        await navigator.serviceWorker.ready;
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: this.keyBytes(state.session.push_public_key) });
      }
      if (sub) await api('push_subscribe', { body: { ...sub.toJSON(), device_id: deviceId() } });
    } catch (e) { /* 通知が使えなくてもアプリは動かす */ }
  },
};

// この端末（ブラウザ／ホーム画面アプリ）を見分けるID。同じ端末の古い通知登録を整理するのに使う。
function deviceId() {
  try {
    let id = localStorage.getItem('cablink.deviceId');
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));
      localStorage.setItem('cablink.deviceId', id);
    }
    return id;
  } catch (e) {
    return '';
  }
}

function pushStatusText(status) {
  return {
    on: 'この端末で通知を受け取ります。',
    off: '通知はオフです。',
    denied: deniedHint(),
    unsupported: 'この画面では通知を使えません。' + pushUnsupportedHint(),
  }[status];
}

// ---- アプリとしてインストールする案内 ----
function installSteps() {
  if (env.ios) {
    return [
      env.iosSafari ? null : `Safariで ${appBaseUrl()} を開きます（他のブラウザでは追加できない場合があります）。`,
      '画面の下（iPadは上）にある共有ボタン（四角から矢印が上に出ているマーク）をタップします。',
      'メニューを下にずらして「ホーム画面に追加」をタップします。',
      '右上の「追加」をタップします。ホーム画面にCabLinkのアイコンができます。',
      'ホーム画面のCabLinkアイコンから開き、もう一度ログインします。',
      'ログインしたら「通知をオンにする」を押し、「許可」を選びます。',
    ].filter(Boolean);
  }
  if (env.android) {
    const menu = env.browser === 'samsung' ? '画面下の「≡」' : '右上の「︙」（縦に3つの点）';
    return [
      `${menu}をタップします。`,
      '「アプリをインストール」または「ホーム画面に追加」をタップします。',
      '確認が出たら「インストール」（または「追加」）をタップします。',
      'ホーム画面のCabLinkアイコンから開いてログインします。',
      'ログインしたら「通知をオンにする」を押し、「許可」を選びます。',
    ];
  }
  return [
    'ChromeまたはEdgeのアドレスバー右端にあるインストールのアイコン（画面に矢印のマーク）をクリックします。',
    '見当たらない場合は、右上の「︙」または「…」→「アプリ」→「CabLinkをインストール」を選びます。',
  ];
}

function installGuide(compact) {
  const lead = env.ios
    ? 'iPhoneでは、ホーム画面に追加したCabLinkからでないと通知を受け取れません。'
    : 'インストールすると、ホーム画面のアイコンからすぐに開け、通知も確実に届きます。';
  return h('div', { class: compact ? 'stack' : 'install-body' },
    h('p', { class: 'install-lead' }, lead),
    env.ios ? null : h('button', {
      class: 'btn primary wide install-now', type: 'button', hidden: !installPrompt,
      onclick: async () => {
        if (!installPrompt) return;
        installPrompt.prompt();
        await installPrompt.userChoice;
        installPrompt = null;
        document.querySelectorAll('.install-now').forEach((b) => { b.hidden = true; });
      },
    }, 'インストールする'),
    h('ol', { class: 'install-steps' }, installSteps().map((t) => h('li', {}, t))));
}

// 画面上部の案内：未インストールのスマホでは「インストール」を大きく、それ以外は「通知をオンに」
async function setupBanner() {
  const empty = h('div', { hidden: true });
  let dismissed = false;
  try { dismissed = sessionStorage.getItem('cablink.setupBannerDismissed') === '1'; } catch (e) { /* 保存できない環境 */ }
  if (dismissed) return empty;
  const dismiss = (box) => () => { box.hidden = true; try { sessionStorage.setItem('cablink.setupBannerDismissed', '1'); } catch (e) { /* 無視 */ } };

  if (env.mobile && !env.standalone()) {
    const box = h('section', { class: 'install-card', 'aria-labelledby': 'install-title' });
    const androidDirect = env.android && push.supported() && Notification.permission === 'default'
      ? h('button', {
        class: 'link', type: 'button',
        onclick: async () => { const r = await run(async () => { await push.enable(); return true; }); if (r) { box.hidden = true; toast('通知をオンにしました'); } },
      }, 'インストールせずに、このまま通知をオンにする')
      : null;
    // 「あとで」は見出しの横に置く（案内が長くて中でスクロールするときも、すぐ閉じられるように）
    // append は null を「null」という文字にしてしまうので、出さない部品（null）は除いてから入れる
    box.append(...[
      h('div', { class: 'install-head' },
        h('h2', { id: 'install-title' }, env.ios ? 'まずCabLinkをホーム画面に追加してください' : 'まずCabLinkをアプリとしてインストールしてください'),
        h('button', { class: 'btn ghost small', type: 'button', onclick: dismiss(box) }, 'あとで')),
      env.android && state.session && state.session.android_app
        ? h('p', { class: 'install-app' }, '📱 下の手順（WEB版）のほかに、通知が「CabLink」アプリとして届く「Androidアプリ版」もあります。',
          h('a', { href: androidGuideUrl() }, 'WEB版との違いと、アプリの入れ方 ›'))
        : null,
      installGuide(false),
      androidDirect ? h('div', { class: 'install-actions' }, androidDirect) : null,
    ].filter(Boolean));
    return box;
  }

  const status = await push.status();
  if (status !== 'off' || Notification.permission !== 'default') return empty;
  const box = h('div', { class: 'banner' });
  box.append(
    h('span', {}, '新着メッセージを通知で受け取れます。'),
    h('button', {
      class: 'btn small primary', type: 'button',
      onclick: async () => { const r = await run(async () => { await push.enable(); return true; }); if (r) { box.hidden = true; toast('通知をオンにしました'); } },
    }, '通知をオンにする'),
    h('button', { class: 'link', type: 'button', onclick: dismiss(box) }, '閉じる'));
  return box;
}

// ---- 起動・ログイン ----
async function boot(notice) {
  stopTimers();
  let s;
  try {
    const res = await fetch('api.php?action=session', { credentials: 'same-origin' });
    s = await res.json();
  } catch (e) {
    showAuth(h('main', { class: 'auth' }, h('p', {}, 'サーバーに接続できません。')));
    return;
  }
  if (reloadIfOutdated(s.version)) return;
  state.version = s.version;
  state.session = s.user ? s : null;
  state.latestId = null;
  state.quick = null;
  if (!s.user) return renderLogin(notice);
  if (s.user.must_change_password) return renderPasswordChange(true);
  startApp();
}

// ログイン・パスワード変更などの画面を出す。前の画面（トークなど）の「高さを固定する」設定を外してから入れる
function showAuth(main) {
  root.classList.remove('fixed-layout', 'staff');
  root.replaceChildren(main);
}

function brandTitle(tag) {
  return h(tag, { class: 'brand-title' }, 'CabLink',
    APP_MODE === 'operator' ? h('span', { class: 'mode-tag' }, 'オペレーター') : null,
    h('span', { class: 'ver' }, `Ver.${state.version || ''}`));
}

// 会社名をブラウザのタブの名前に入れる（「〇〇交通 - CabLink」）
function applyCompanyTitle(name) {
  const base = APP_MODE === 'operator' ? 'CabLink オペレーター' : 'CabLink';
  BASE_TITLE = name ? `${name} - ${base}` : base;
  document.title = (state.unread > 0 ? `(${state.unread}) ` : '') + BASE_TITLE;
}

const LOGIN_OFFICE_KEY = 'cablink.loginOffice';

function toHalfDigits(v) {
  return v.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[^0-9]/g, '').slice(0, 6);
}

function renderLogin(notice) {
  const code = h('input', { id: 'code', name: 'code', autocomplete: 'username', required: true });
  const pw = h('input', { id: 'password', name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const radio = h('input', {
    id: 'radio', name: 'radio_no', inputmode: 'numeric', autocomplete: 'off', maxlength: 6,
    oninput: () => { const v = toHalfDigits(radio.value); if (v !== radio.value) radio.value = v; },
  });
  const err = h('p', { class: 'form-error', role: 'alert' }, notice || '');
  // 会社名と、営業所の選択欄（営業所が2つ以上のとき。運行管理者・オペレーターが担当する営業所を選ぶ。乗務員は選ばなくてよい）
  const company = h('p', { class: 'auth-company', hidden: true });
  const office = h('select', { id: 'office', name: 'office_id' });
  const officeBox = h('div', { class: 'stack auth-office', hidden: true },
    h('label', { for: 'office' }, '営業所（運行管理者・オペレーター）'), office,
    h('small', { class: 'hint' }, '担当する営業所を選んで、もう一度「ログイン」を押してください。'));
  // 営業所の選択欄は、運行管理者・オペレーターがパスワードまで正しく入れたときだけ出す（乗務員には出さない）。
  // 乗務員CDを変えたら、別の人なので隠す
  code.addEventListener('input', () => { officeBox.hidden = true; });
  // Androidのブラウザで開いたとき（アプリを配布しているとき）は、アプリ版もあることを知らせる
  const appNote = h('div', { class: 'auth-app', hidden: true },
    h('b', {}, '📱 Androidスマホの方へ'),
    h('span', {}, 'このままWEB版で使えるほか、通知が確実に届く「Androidアプリ版」もあります。'),
    h('a', { href: androidGuideUrl() }, 'WEB版との違いと、アプリの入れ方 ›'));
  fetch('api.php?action=public_info', { credentials: 'same-origin' }).then((r) => r.json()).then((p) => {
    // 以前のアドレスで開いたときは、ログイン画面のいちばん上に知らせる
    const moved = movedNotice(p.canonical_url || '');
    if (moved) form.prepend(moved);
    if (p.android_app && env.android && !env.standalone() && APP_MODE !== 'operator') appNote.hidden = false;
    if (p.company_name) { company.textContent = p.company_name; company.hidden = false; }
    applyCompanyTitle(p.company_name || '');
  }).catch(() => {});
  const form = h('form', {
    class: 'auth-card',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        const body = { code: code.value, password: pw.value, radio_no: radio.value };
        if (!officeBox.hidden) {
          body.office_id = office.value;
          try { localStorage.setItem(LOGIN_OFFICE_KEY, office.value); } catch (ex2) { /* 記憶できない環境 */ }
        }
        const r = await api('login', { body });
        if (r && r.need_office) {
          // 運行管理者・オペレーターで、営業所が2つ以上あるとき：営業所を選んでもらう（前にこの端末で選んだ営業所を最初に選んでおく）
          office.replaceChildren(...r.offices.map((o) => h('option', { value: o.id }, o.name)));
          let last = null;
          try { last = localStorage.getItem(LOGIN_OFFICE_KEY); } catch (ex3) { /* 記憶できない環境 */ }
          office.value = last && r.offices.some((o) => String(o.id) === last) ? last : String(r.office_id);
          officeBox.hidden = false;
          office.focus();
          return;
        }
        await boot();
      } catch (ex) { err.textContent = ex.message; }
    },
  },
  brandTitle('h1'),
  company,
  h('label', { for: 'code' }, '乗務員CD（社員番号）'), withClear(code),
  h('label', { for: 'password' }, 'パスワード'), withClear(pw),
  h('label', { for: 'radio' }, '無線番号'), withClear(radio),
  officeBox,
  err,
  h('button', { class: 'btn primary wide', type: 'submit' }, 'ログイン'),
  appNote,
  h('a', { class: 'about-link', href: 'about.html' }, 'CabLinkについて（はじめての方へ）'));
  showAuth(h('main', { class: 'auth' }, form));
  // 配布用紙のQRコード（?code=乗務員CD）から開いたときは、乗務員CDを入れておく
  const preset = new URLSearchParams(location.search).get('code');
  if (preset && !code.value) {
    code.value = preset.slice(0, 30);
    pw.focus();
  } else {
    code.focus();
  }
}

function renderPasswordChange(forced) {
  stopTimers();
  const cur = h('input', { id: 'cur', type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { id: 'next', type: 'password', autocomplete: 'new-password', minlength: 8, required: true, autocapitalize: 'off', spellcheck: 'false' });
  const again = h('input', { id: 'again', type: 'password', autocomplete: 'new-password', required: true, autocapitalize: 'off', spellcheck: 'false' });
  const err = h('p', { class: 'form-error', role: 'alert' });
  // パスワードを表示する（打ち間違いに気づけるように）
  const show = h('input', {
    id: 'pw-show', type: 'checkbox',
    onchange: () => { [cur, next, again].forEach((i) => { i.type = show.checked ? 'text' : 'password'; }); },
  });
  // 規則（入力に合わせて、満たしたものに ✓ を付ける。最終的な確認はサーバーで行う）
  const code = state.session ? String(state.session.user.code || '') : '';
  const rule = (text) => { const li = h('li', {}, h('span', { class: 'pw-mark' }, '・'), text); return li; };
  const rLen = rule('半角で8文字以上');
  const rMix = rule('英字（a〜z）と数字の両方を入れる');
  const rSame = rule('確認の欄にも同じものを入れる');
  const setMark = (li, ok) => { li.classList.toggle('ok', ok); li.firstChild.textContent = ok ? '✓' : '・'; };
  const updateRules = () => {
    const v = next.value;
    setMark(rLen, v.length >= 8 && !/[^\x21-\x7e]/.test(v));
    setMark(rMix, /[A-Za-z]/.test(v) && /[0-9]/.test(v));
    setMark(rSame, v !== '' && v === again.value);
  };
  next.addEventListener('input', updateRules);
  again.addEventListener('input', updateRules);
  const rules = h('div', { class: 'pw-rules' },
    h('p', { class: 'pw-rules-title' }, '新しいパスワードの決まり'),
    h('ul', {}, rLen, rMix, rSame),
    h('p', { class: 'hint' }, `乗務員CD${code ? `（${code}）` : ''}を含むものや、「password」「abc12345」「12345678」のような分かりやすいものは使えません。`),
    h('p', { class: 'hint' }, '例：tsurumi58、hana2024（覚えやすい言葉＋数字がおすすめです）'));
  const form = h('form', {
    class: 'auth-card',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      if (next.value !== again.value) { err.textContent = '新しいパスワードが一致しません'; return; }
      try {
        await api('change_password', { body: { current: cur.value, next: next.value } });
        toast('パスワードを変更しました');
        await boot();
      } catch (ex) { err.textContent = ex.message; }
    },
  },
  h('h1', {}, 'パスワードの変更'),
  forced ? h('p', {}, '初回ログインまたは再発行のため、新しいパスワードを設定してください。') : null,
  h('label', { for: 'cur' }, forced ? '現在のパスワード（配布用紙の初期パスワード）' : '現在のパスワード'), withClear(cur),
  h('label', { for: 'next' }, '新しいパスワード'), withClear(next),
  h('label', { for: 'again' }, '新しいパスワード（確認）'), withClear(again),
  h('label', { class: 'pw-show', for: 'pw-show' }, show, 'パスワードを表示する'),
  rules,
  err,
  h('button', { class: 'btn primary wide', type: 'submit' }, '変更する'),
  h('button', { class: 'btn ghost wide', type: 'button', onclick: forced ? doLogout : () => startApp() }, forced ? 'ログアウト' : '戻る'));
  showAuth(h('main', { class: 'auth' }, form));
}

async function doLogout() {
  // この端末の通知登録も外す（次にログインすると自動で登録し直す）
  let endpoint = '';
  try { const sub = await push.subscription(); if (sub) endpoint = sub.endpoint; } catch (e) { /* 通知なしでもログアウトする */ }
  await run(() => api('logout', { method: 'POST', body: { endpoint, device_id: deviceId() } }));
  state.session = null;
  await boot();
}

// ---- 画面の枠 ----
const ADMIN_TABS = [
  ['threads', 'トーク'], ['broadcast', 'まとめて送信'], ['schedule', '定期送信'], ['bulletins', '掲示資料'], ['online', '接続状況'],
  ['accounts', 'アカウント'], ['settings', '設定'], ['logs', '操作ログ'],
];
// オペレーター（または operator.php）は、トーク・まとめて送信・定期送信・掲示資料（見るだけ）・接続状況
const OPERATOR_TABS = ['threads', 'broadcast', 'schedule', 'bulletins', 'online'];
const limitedUi = () => APP_MODE === 'operator' || (state.session && state.session.user.role === 'operator');

function startApp() {
  const u = state.session.user;
  if (APP_MODE === 'operator' && !isStaff(u.role)) {
    showAuth(h('main', { class: 'auth' }, h('div', { class: 'auth-card' },
      brandTitle('h1'),
      h('p', {}, 'このページは運行管理者・オペレーター用です。乗務員は通常のページをお使いください。'),
      h('button', { class: 'btn primary wide', type: 'button', onclick: doLogout }, 'ログアウト'))));
    return;
  }
  state.secondsLeft = state.session.seconds_left;
  state.secondsAt = Date.now();
  state.warned = false;
  applyCompanyTitle(state.session.company_name || '');
  if (document.hasFocus()) closeShownNotifications();
  const header = h('header', { class: 'topbar' },
    h('div', { class: 'brand' }, brandTitle('div'),
      state.session.company_name ? h('span', { class: 'company' }, state.session.company_name) : null,
      h('span', { class: 'who', id: 'who' }, whoContent())),
    h('div', { class: 'top-actions' },
      h('span', { id: 'timer', class: 'timer' }),
      h('div', { class: 'top-buttons' },
        h('button', { class: 'btn small onbar', type: 'button', onclick: showHelp }, 'ヘルプ'),
        h('button', { class: 'btn small onbar', type: 'button', onclick: showMenu }, 'メニュー'))));
  const main = h('main', { id: 'view', class: 'view' });
  // 運行管理者・オペレーターの画面だけ、狭い・低い画面で上の部分を詰める（CSS の #app.staff）
  root.classList.toggle('staff', isStaff(u.role));
  // 上部バーとタブは1つにまとめ、ページをスクロールしても画面の上に残す（高さは --head-h に入れて、一覧の見出しを止める位置に使う）
  const mountHead = (nav) => {
    const head = h('div', { class: 'app-head' }, header, movedNotice(state.session.canonical_url || ''), nav);
    root.replaceChildren(head, main);
    const setH = () => document.documentElement.style.setProperty('--head-h', `${Math.round(head.getBoundingClientRect().height)}px`);
    setH();
    if (window.ResizeObserver) new ResizeObserver(setH).observe(head);
  };
  if (isStaff(u.role)) {
    const tabs = ADMIN_TABS.filter(([id]) => !limitedUi() || OPERATOR_TABS.includes(id));
    const nav = h('nav', { class: 'tabs', 'aria-label': '画面切り替え' }, tabs.map(([id, label]) =>
      h('button', { type: 'button', 'data-tab': id, onclick: () => showView(id) }, label,
        id === 'threads' ? h('span', { id: 'badge', class: 'badge', hidden: true }) : null)));
    mountHead(nav);
    showView('threads');
  } else {
    // 乗務員：上部に「メッセージ」「資料」（掲示資料）「乗務記録」の切り替え
    const contacts = state.session.call_contacts || [];
    const nav = h('nav', { class: 'tabs', 'aria-label': '画面切り替え' },
      h('button', { type: 'button', 'data-tab': 'crew', onclick: () => showView('crew') }, 'メッセージ', h('span', { id: 'badge', class: 'badge', hidden: true })),
      // 「資料」＝掲示資料（iPhone SE の幅でもタブが1行に収まるよう、乗務員の画面では短くする）
      h('button', { type: 'button', 'data-tab': 'bulletins', onclick: () => showView('bulletins') }, '資料'),
      // 乗務記録（会社の設定でオンのときだけ）
      state.session.nippou_enabled ? h('button', { type: 'button', 'data-tab': 'duty', onclick: () => showView('duty') }, '営収メモ') : null,
      // 右端に「電話する」（運行管理者が宛先を設定したときだけ）
      contacts.length ? h('button', { type: 'button', class: 'call-btn', onclick: showCallContacts }, '📞 電話する') : null);
    mountHead(nav);
    showView('crew');
    maybeShowCrewGuide();
    maybeShowBulletinNotice();
  }
  openDocFromHash();
  maybeShowAppUpdateNotice();
  updateTimer();
  state.tickTimer = setInterval(updateTimer, 30000);
  schedulePoll(0);
  push.refresh();
}

// 右上の名前。乗務員で無線番号が無いときは、その場で入力できるボタンを添える
function whoContent() {
  const u = state.session.user;
  // 営業所が2つ以上あるときは、名前の後ろに営業所名（運行管理者・オペレーターはログインで選んだ営業所）
  const office = state.session.multi_office && state.session.office ? `・${state.session.office.name}` : '';
  if (u.role === 'crew' && !u.radio_no) {
    return [u.display_name + office, ' ', h('button', { type: 'button', class: 'radio-set-btn', onclick: editRadio }, '無線番号を入力')];
  }
  return [u.display_name + office];
}

function refreshWho() {
  const el = document.getElementById('who');
  if (el) el.replaceChildren(...whoContent());
}

// 乗務員：無線番号の入力・変更（ログインのときに入れ忘れた・車両が変わったとき）
function editRadio() {
  const u = state.session.user;
  const input = h('input', {
    id: 'radio-edit', inputmode: 'numeric', autocomplete: 'off', maxlength: 6, value: u.radio_no || '',
    oninput: () => { const v = toHalfDigits(input.value); if (v !== input.value) input.value = v; },
  });
  const err = h('p', { class: 'form-error', role: 'alert' });
  openDialog('無線番号', h('div', { class: 'stack' },
    h('label', { for: 'radio-edit' }, '無線番号（半角数字。空欄にすると消えます）'), input, err), (close) => [
    h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
    h('button', {
      class: 'btn primary', type: 'button',
      onclick: async () => {
        try {
          const s = await api('radio_update', { body: { radio_no: input.value } });
          state.session = { ...state.session, ...s };
          refreshWho();
          close();
          toast(s.user.radio_no ? `無線番号を ${s.user.radio_no} にしました` : '無線番号を消しました');
        } catch (e) { err.textContent = e.message; }
      },
    }, '保存'),
  ]);
  setTimeout(() => input.focus(), 50);
}

function stopTimers() {
  clearTimeout(state.pollTimer);
  clearInterval(state.tickTimer);
}

function updateTimer() {
  const left = state.secondsLeft - (Date.now() - state.secondsAt) / 1000;
  const el = document.getElementById('timer');
  if (!el) return;
  // 自動ログアウト時間が0（なし）の勤務形態・区分
  if (state.session && state.session.logout_hours === 0) {
    el.textContent = '自動ログアウトなし';
    el.classList.remove('warn');
    return;
  }
  if (left <= 0) { boot('自動ログアウトしました。再度ログインしてください。'); return; }
  const hours = Math.floor(left / 3600);
  const mins = Math.floor((left % 3600) / 60);
  el.textContent = `自動ログアウトまで${hours}時間${mins}分`;
  el.classList.toggle('warn', left < 1800);
  if (left < 1800 && !state.warned) {
    state.warned = true;
    toast('まもなく自動ログアウトします。');
  }
}

function schedulePoll(delayMs) {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(pollOnce, delayMs);
}

async function pollOnce() {
  const s = state.session;
  if (!s) return;
  const visible = document.visibilityState === 'visible';
  try {
    const p = await api('poll', { params: { visible: visible ? 1 : 0 } });
    if (reloadIfOutdated(p.version)) return;
    state.secondsLeft = p.seconds_left;
    state.secondsAt = Date.now();
    const changed = p.latest_id !== state.latestId || p.unread !== state.unread || (p.rev && p.rev !== state.rev);
    const first = state.latestId === null;
    state.latestId = p.latest_id;
    state.rev = p.rev;
    state.unread = p.unread;
    document.title = (p.unread > 0 ? `(${p.unread}) ` : '') + BASE_TITLE;
    const badge = document.getElementById('badge');
    if (badge) { badge.hidden = p.unread === 0; badge.textContent = p.unread; }
    if (changed && !first) refreshView();
    else if (state.view === 'online' || state.view === 'broadcast' || state.view === 'schedule') refreshView();
  } catch (e) {
    if (e.status === 401) return;
  }
  // CabLink の画面を見ている間に届いた通知は、画面で確かめられるので閉じる
  if (state.session && visible && document.hasFocus()) closeShownNotifications();
  if (state.session) schedulePoll((visible ? s.poll_seconds : s.poll_hidden_seconds) * 1000);
}

// 出たままの通知（パソコンでは閉じるまで表示し続ける）を、CabLink の画面を開いたときに閉じる
function closeShownNotifications() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.getRegistration()
    .then((reg) => (reg && reg.getNotifications ? reg.getNotifications({ tag: 'cablink-message' }) : []))
    .then((list) => list.forEach((n) => n.close()))
    .catch(() => {});
}
window.addEventListener('focus', () => { if (state.session) closeShownNotifications(); });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    state.hiddenAt = Date.now();
    return;
  }
  if (state.session && document.hasFocus()) closeShownNotifications();
  // スマホでアプリを閉じて（裏に回して）5分以上たってから開き直したら、送信先を「標準設定」に戻す
  if (state.hiddenAt && Date.now() - state.hiddenAt > 5 * 60 * 1000) {
    state.crewSendTo = 'default';
    const sel = document.getElementById('send-to');
    if (sel) sel.value = 'default';
  }
  state.hiddenAt = null;
  if (state.session && !state.session.user.must_change_password) schedulePoll(0);
});

const FIXED_LAYOUT_VIEWS = ['crew', 'threads'];
// 一覧に営業所を出すか：営業所が2つ以上あって、全営業所が見える人（運行管理者・見える範囲が「全体」のオペレーター）
const showOffice = () => !!(state.session && state.session.multi_office && state.session.office_scope == null);
function showView(id) {
  // トークの詳細を開いたまま同じ「トーク」タブを押したら、一覧へ戻る
  if (id === 'threads' && state.view === 'threads' && state.threadId && closeOpenThread) { closeOpenThread(); return; }
  // 詳細を開いたときに足した「戻る」用の履歴は、ほかのタブへ移るときに片づける
  if (history.state && history.state.cablinkThread) history.replaceState(null, '');
  closeOpenThread = null;
  state.view = id;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
  const view = document.getElementById('view');
  view.replaceChildren();
  view.className = 'view view-' + id;
  // ページ全体をスクロールする作り。入力欄を下に固定するトーク・メッセージだけは、画面の高さに収めて中でスクロールする
  root.classList.toggle('fixed-layout', FIXED_LAYOUT_VIEWS.includes(id));
  window.scrollTo(0, 0);
  ({ crew: viewCrew, duty: viewDuty, threads: viewThreads, broadcast: viewBroadcast, schedule: viewSchedule, bulletins: viewBulletins, online: viewOnline, accounts: viewAccounts, settings: viewSettings, logs: viewLogs })[id](view);
}

let refreshHook = null;
function refreshView() { if (refreshHook) refreshHook(); }

// ---- トークの詳細から一覧へ戻る（スマホなど幅の狭い画面） ----
// 「一覧へ戻る」ボタンのほか、端末の戻るボタン（ブラウザの戻る）、左端から右へのスワイプ、Escキー、
// もう一度「トーク」タブを押す、でも戻れるようにする
let closeOpenThread = null;
const narrowScreen = () => window.matchMedia('(max-width: 767px)').matches;
window.addEventListener('popstate', () => {
  if (closeOpenThread && state.threadId) closeOpenThread(true);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !closeOpenThread || !state.threadId || !narrowScreen()) return;
  if (document.querySelector('dialog[open], .floating-menu')) return;
  closeOpenThread();
});

// ---- メニュー（通知・パスワード・ログアウト） ----
async function showMenu() {
  const status = await push.status();
  const statusText = h('p', { class: 'hint' }, pushStatusText(status));
  const installSection = env.standalone() ? null : h('div', { class: 'stack' },
    h('h3', {}, env.ios ? 'ホーム画面に追加' : 'アプリとしてインストール'), installGuide(true));
  const pushBtn = status === 'on'
    ? h('div', { class: 'stack' },
      h('button', {
        class: 'btn primary wide', type: 'button',
        onclick: async () => {
          const r = await run(() => api('push_test', { body: {} }));
          if (r) toast(`テスト通知を送りました（登録端末 ${r.devices}台）。届かない場合は端末の通知設定を確認してください。`);
        },
      }, 'テスト通知を送る'),
      h('button', { class: 'btn ghost wide', type: 'button', onclick: async () => { await run(() => push.disable()); close(); toast('通知をオフにしました'); } }, '通知をオフにする'))
    : h('button', {
      class: 'btn primary wide', type: 'button', disabled: status !== 'off',
      onclick: async () => { const r = await run(async () => { await push.enable(); return true; }); if (r) { close(); toast('通知をオンにしました'); } },
    }, '通知をオンにする');
  let close = () => {};
  // よく使うログアウトを一番上に置く
  const content = h('div', { class: 'stack menu-body' },
    h('button', { class: 'btn wide logout-btn', type: 'button', onclick: () => { close(); doLogout(); } }, 'ログアウト'),
    h('button', { class: 'btn ghost wide', type: 'button', onclick: () => { close(); renderPasswordChange(false); } }, 'パスワードを変更'),
    state.session.user.role === 'crew'
      ? h('button', { class: 'btn ghost wide', type: 'button', onclick: () => { close(); editRadio(); } },
        state.session.user.radio_no ? `無線番号を変更（今：${state.session.user.radio_no}）` : '無線番号を入力')
      : null,
    state.session.user.role === 'crew'
      ? h('button', { class: 'btn ghost wide', type: 'button', onclick: () => { close(); showCrewGuide(); } }, '📘 使い方ガイド')
      : null,
    state.session.user.role === 'crew' && state.session.nippou_enabled
      ? h('button', { class: 'btn ghost wide menu-two-line', type: 'button', onclick: () => { close(); showDutyStorage(); } },
        '🗂 営収メモの保存場所', h('small', {}, `今：${dutyIsLocal() ? 'このスマホ' : 'サーバー'}`))
      : null,
    state.session.user.role === 'crew' && state.session.nippou_enabled
      ? h('button', { class: 'btn ghost wide menu-two-line', type: 'button', onclick: () => { close(); showDutyNoMoney(); } },
        '🕒 営収メモの金額の記録', h('small', {}, `今：${state.session.nippou_no_money ? '入力しない（時間と位置だけ）' : '金額を入力する'}`))
      : null,
    env.mobile ? installSection : null,
    h('h3', {}, '通知'), statusText, status === 'unsupported' || status === 'denied' ? null : pushBtn,
    isStaff(state.session.user.role) ? await notifyPrefsSection() : null,
    env.mobile ? null : installSection,
    appUpdateSection(),
    h('a', { class: 'about-link menu-about', href: 'about.html' }, 'CabLinkについて（使い方の案内）'),
    // 版の番号（狭い画面では上部バーに出さないので、ここでいつでも確かめられるようにする）
    h('p', { class: 'hint menu-ver' }, `CabLink Ver.${state.version || ''}${env.androidApp ? '（Androidアプリ）' : ''}`));
  openDialog('メニュー', content, (c) => { close = c; return [h('button', { class: 'btn primary', type: 'button', onclick: c }, '閉じる')]; });
}

// 運行管理者・オペレーター：乗務員からのメッセージの通知をどこまで受け取るか
async function notifyPrefsSection() {
  const wt = await run(() => api('work_types'));
  const types = wt ? wt.work_types : [];
  const s = state.session;
  let mode = s.notify_mode || 'all';
  const picked = new Set(s.notify_work_types || []);
  const radio = (value, label) => h('label', { class: 'radio-line' },
    h('input', { type: 'radio', name: 'notify-mode', value, checked: mode === value, onchange: () => { mode = value; boxes.hidden = mode !== 'types'; } }), label);
  const boxes = h('div', { class: 'check-grid', hidden: mode !== 'types' }, types.map((w) => h('label', { class: 'radio-line' },
    h('input', { type: 'checkbox', checked: picked.has(w.id), onchange: (e) => { if (e.target.checked) picked.add(w.id); else picked.delete(w.id); } }), w.name)));
  return h('div', { class: 'stack' },
    h('h3', {}, '乗務員からのメッセージの通知'),
    h('p', { class: 'hint' }, '通知を受け取らなくても、メッセージは画面でいつでも見られます。誰にも通知されなくなる場合は、全員に通知します。'),
    radio('all', 'すべての乗務員から受け取る'),
    radio('types', '担当する勤務形態の乗務員からだけ受け取る'),
    boxes,
    radio('none', '受け取らない'),
    h('button', {
      class: 'btn ghost wide', type: 'button',
      onclick: async () => {
        const r = await run(() => api('notify_prefs_save', { body: { mode, work_types: [...picked] } }));
        if (r !== undefined) {
          s.notify_mode = mode;
          s.notify_work_types = [...picked];
          toast('通知の受け取り範囲を保存しました');
        }
      },
    }, '受け取り範囲を保存'));
}

// ---- ヘルプ ----
function helpSection(title, ...items) {
  return h('section', { class: 'help-section' }, h('h3', {}, title), h('ul', {}, items.filter(Boolean).map((t) => h('li', {}, t))));
}

function showHelp() {
  const s = state.session;
  const days = s.retention_days;
  const notifyItems = [
    env.ios ? 'iPhoneでは、先にホーム画面に追加し、ホーム画面のCabLinkから開いてください（手順は「メニュー」に表示されます）。' : null,
    env.android ? 'ホーム画面にインストールしておくと、アイコンからすぐに開けます（手順は「メニュー」に表示されます）。' : null,
    '「メニュー」→「通知をオンにする」を押し、確認の画面で「許可」を選びます。',
    '「テスト通知を送る」で、通知が届くか確かめられます。',
    '通知はこの端末ごとの設定です。端末を変えたら、もう一度オンにしてください。',
    'ロック画面にメッセージの一部が表示されます。気になる場合は端末の設定で表示を変えられます。',
  ].filter(Boolean);
  // 画面ごとのヘルプ。いま開いている画面の説明を最初に出し、ほかの画面・共通の説明は下に開閉式でまとめる
  const crew = s.user.role === 'crew';
  const pages = crew ? crewHelpPages(s, days, notifyItems) : staffHelpPages(s, days, notifyItems);
  const current = pages.find((p) => p.view === state.view) || pages[0];
  const others = pages.filter((p) => p !== current);
  let closeHelp = () => {};
  const content = h('div', { class: 'help' },
    crew ? h('button', { class: 'btn ghost wide', type: 'button', onclick: () => { closeHelp(); showCrewGuide(); } }, '📘 かんたんな使い方ガイドを見る') : null,
    h('p', { class: 'help-now' }, `いま開いている「${current.label}」の説明です。ほかの画面の説明は、いちばん下にあります。`),
    current.sections.filter(Boolean),
    h('div', { class: 'help-others' }, h('h3', {}, 'ほかの画面・共通の説明'),
      others.map((p) => h('details', { class: 'help-more' }, h('summary', {}, p.label), p.sections.filter(Boolean)))));
  openDialog(`ヘルプ：${current.label}`, content, (close) => { closeHelp = close; return [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')]; }, 'wide-dialog');
}

// 乗務員のヘルプ（画面ごと）
function crewHelpPages(s, days, notifyItems) {
  return [
    { view: 'crew', label: 'メッセージ', sections: [
      helpSection('メッセージ',
        '運行管理者グループとやり取りできます。ここでのやり取りは他の乗務員からは見えません。',
        '画面下の入力欄に文字を入れて「送信」を押します。',
        '送ったメッセージの下には、運行管理者・オペレーターの誰かが読むと「✓ 既読 日時」、まだ誰も読んでいないときは「未読」と表示されます。',
        '「送信先」はふだん「標準設定」のままで大丈夫です。運行管理者だけ、オペレーターだけに送りたいときに切り替えます（アプリを開き直すと標準設定に戻ります）。',
        '「定型文」を押すと、ボタン1つでよく使う文を送れます。押すとすぐに送信されます。',
        '「添付」で写真や文書（PDF、Word、Excelなど）を送れます。1ファイル10MB、1回5ファイルまでです。',
        'コピーした画像は、入力欄に貼り付ける（長押し→「ペースト」）だけでも添付できます。'),
      s.call_contacts && s.call_contacts.length ? helpSection('電話する',
        '右上の「📞 電話する」を押すと、かけられる相手が並びます。相手を押して確認の画面で「電話をかける」を押すと、このスマホから電話がかかります。',
        '通話料金は乗務員の負担です。運転中はかけず、安全な場所に停車してからかけてください。') : null,
      helpSection('保存と削除',
        `メッセージと添付は${days}日後に自動で削除されます。`,
        '残しておきたいメッセージの文章は「📝 文章を保存」で文字のファイル（.txt）に、添付ファイルは「📎 〇〇を保存」で端末に保存できます（「📝 文章を保存」では添付ファイルは保存されません）。')] },
    { view: 'bulletins', label: '資料', sections: [
      helpSection('資料（掲示資料）',
        '上の「資料」で、点呼場などで掲示した資料（画像・PDF）を見返せます。タイトルを押すと内容を表示します。',
        '資料はフォルダに分けて置いてあることがあります。📁 を押すと中が開きます。上の「📁 資料 › 点呼 › …」でいまいる場所が分かり、押すと戻れます。検索欄に文字を入れると、すべてのフォルダから探します（フォルダの名前でも探せます）。',
        'アプリを開いたとき、新しい資料や更新された資料（まだ開いていないもの）があると、画面の中央にお知らせが出ます。一度知らせたものは、次からは出ません。',
        '画面を下へスクロールすると、古い資料も見られます。「保存」でこの端末に保存できます。削除予定まで3日を切った資料には「〇/〇で見られなくなります」と出ます。',
        'パソコンで開いたときは、見出しを押して並べ替えたり、チェックを入れて複数をまとめて保存（ZIP）したりできます。',
        '資料にはグループ（点呼・安全など、資料の種類）が付いていることがあります。「グループ：すべて」の欄で、グループごとに絞り込めます。検索欄にグループ名を入れても探せます。',
        'メッセージの中の「📄」のリンクを押しても、その資料を開けます。削除予定日時を過ぎた資料や、運行管理者が一時停止している資料は見られません（リンクを押すと理由が出ます）。',
        '各資料には4桁の番号（No.）が付いています。検索欄に番号を入れても探せます（「12」でも「0012」でも可）。ファイルが差し替えられた資料には「更新」と出ます。',
        '🔒の付いた資料はパスワード付きです。開くたびにパスワードを入力します。3回間違えたら、いったん閉じてもう一度開けば入力できます。パスワードが分からないときは、運行管理者にお問い合わせください。',
        'パスワード付きの資料は見るだけで、保存はできません。画像にはあなたの乗務員CD・氏名・日時が入り、3分で自動的に閉じます。撮影・スクリーンショット・持ち出しはしないでください。')] },
    s.nippou_enabled ? { view: 'duty', label: '営収メモ', sections: dutyHelpSections(s) } : null,
    { view: 'common', label: 'ログイン・通知', sections: [
      helpSection('ログイン',
        s.logout_hours === 0
          ? '自動ではログアウトしません。使い終わったら「メニュー」→「ログアウト」でログアウトできます。'
          : `ログインから${s.logout_hours}時間で自動的にログアウトします。自動ログアウトまでの時間は画面右上に表示されます。`,
        '無線番号は入力しなくてもログインできます。入力すると、名前の横と運行管理者の画面に表示されます。ログインした後でも、名前の横の「無線番号を入力」か「メニュー」から入力・変更できます。',
        'パスワードを忘れたときは、運行管理者に再発行を依頼してください。'),
      helpSection('通知', ...notifyItems)] },
  ].filter(Boolean);
}

// 乗務員の「乗務記録」のヘルプ
function dutyHelpSections(s) {
  const local = s.nippou_storage === 'local';
  return [
    helpSection('営収メモとは',
      '出庫から帰庫までの勤務（出庫・帰庫・休憩）と、営業（実車）・売上を記録します。上の「きょう」「月の集計」で画面を切り替えます。',
      '記録はあなただけが見られます。運行管理者・オペレーターは見られません。記録は1年たつと自動的に消えます。',
      local ? '営業の記録と目標は、このスマホに保存しています（「メニュー」→「営収メモの保存場所」で変えられます）。' : '記録はサーバーに保存しています。スマホを替えても残ります。「メニュー」→「営収メモの保存場所」で、このスマホだけに保存するようにも変えられます（「？」で、よいところ・気をつけることが見られます）。'),
    helpSection('出庫・帰庫',
      '「🚕 出庫する」を押し、出庫時刻とオドメーター（任意）を入れて「出庫する」を押します。オドメーターを入れると、帰庫のときの値との差で走行距離とキロ営収を計算します。',
      '帰庫期限は「出庫時刻＋最大拘束時間（勤務形態ごとに会社が決めた時間）」です。この時刻までに帰庫してください。画面に残りの時間を表示し、帰庫期限の何分前かに通知します（「🔔 … 変更」で2つまで選べます）。',
      '出庫すると、今いる場所の「本日の天気」を気象庁の予報から自動で入れます。違うとき・天気が変わったときは「変更」で直せます（「これまでの営業も、この天気にする」を選ぶと、その日の営業もまとめて直します）。',
      '仕事を終えたら「🏁 帰庫する」を押し、帰庫時刻とオドメーターを入れます。その日のまとめ（営業収入・売上・キロ営収など）が出ます。',
      '同じ日にもう一度出庫するときは、「前回の続きとして記録する」か「前回の記録を削除して新しく始める」かを選びます。',
      'ほかのスマホで出庫中のときは「すでに出庫中です」と出ます。勤務はスマホごとではなく乗務員ごとなので、「このスマホで勤務を続ける」を押せば、そのまま続けられます。'),
    helpSection('休憩',
      '「☕ 休憩を始める」「☕ 休憩を終える」で休憩の時間を記録します。休憩の時間は実働時間から引かれます。',
      '会社が「休憩の通知」を決めている勤務形態では、出庫または前の休憩からその時間がたつと「☕ 休憩をとりましょう」と通知が来ます。画面には「休憩の目安」を表示します。休憩を始めると数え直します（実車中は通知しません）。',
      '実車中は「休憩を始める」「帰庫する」は押せません。営業終了してから押してください。'),
    helpSection('営業（実車）',
      'お客様を乗せたら「🚖 営業開始（実車）」、降ろしたら「💴 営業終了（清算）」を押します。押したときの場所から乗車地・降車地の住所を入れます（位置を許可していないときは住所なしで記録し、あとから直せます）。',
      '押し間違えた営業開始は「押し間違えたので取り消す」で消せます。',
      '出庫していなくても営業は記録できます（出庫を押し忘れたときなど）。'),
    helpSection('清算の入力',
      '営業終了を押すと清算の入力が出ます。「あとで入力」を押したときは、営業の記録の一覧の「未入力」を押せば、あとから入れられます。',
      '料金（お客様から頂いた総額）を「現収（現金）」と「未収（クレジット・福祉券など）」に分けて入れます。未収に金額を入れたときは、未収の支払い方法を1つ選びます（現金＋福祉券のように、両方入れることもできます）。',
      '料金の内訳（指定料他・ETC・その他）を入れると、運賃（＝料金−指定料他−ETC−その他）を自動で計算します。「迎車料あり」「時間指定あり」「車種指定あり」を押すと、会社が決めた額が指定料他に入ります。',
      'チップは料金・売上・営業収入には入れず、合計だけを集計・帳票に出します。',
      '配車の種類・メモも入れられます。日時・住所・天気がまちがっていたときは「日時・住所・天気を直す」で直せます。'),
    helpSection('金額を入力しない使い方',
      '「メニュー」→「🕒 営収メモの金額の記録」で「金額を入力しない（時間と位置だけ記録）」をオンにすると、金額を入れずに使えます。売上を記録する必要がない人向けです。',
      '営業終了を押しても清算の入力は出ず、そのまま記録されます。営業の一覧・集計では金額を出さず、勤務時間・営業回数と出発地・到着地を中心に出します。',
      'この設定は本人のものです。オフに戻すと、金額の入力・表示が元に戻ります（記録した内容はそのままです）。帳票・CSVの形式は変わりません（金額の欄は空欄になります）。'),
    helpSection('迎車キャンセル・メーター誤操作',
      '迎車でお客様が乗らなかったときや、メーターを押し間違えたときは、実車中に「🚫 キャンセル・メーター誤操作」を押し、記録の種類（お客様都合迎車キャンセル・乗務員都合迎車キャンセル・メーター誤操作）を選んで保存します。',
      'メーター誤操作のときは、間違って押したもの（迎車・時間指定(予約)・車種指定）を選びます（いくつでも）。理由や状況はコメントに書けます。',
      '金額・支払い方法は入れません。営業回数に1件として数えますが、売上・営業収入・平均単価には入りません。集計・CSV・帳票に件数が出ます。',
      '「💴 営業終了（清算）」で終えた営業も、一覧から開いて記録の種類を変えられます（「💴 通常の営業」に戻すこともできます）。'),
    helpSection('営業の記録の一覧',
      '一覧の左上の番号は、営業した順の通し番号です。「⇅ 新しい順／古い順」で並び順を切り替えられます（このスマホに記憶）。',
      '営業を押すと、清算の入力を直したり、記録を削除したりできます。'),
    helpSection('メモ（テキスト・音声）',
      '出庫中は、勤務の画面に「✏️ テキストメモ」「🎤 音声メモ」の大きなボタンが出ます。どちらも1タップで始まり、押した時刻が自動で記録されます（あとから直すことはできません）。',
      'テキストメモは押すとすぐ入力画面が開きます。音声メモは押すとすぐ録音が始まります（最長3分）。大きな「⏹ 停止して保存」で止めます。文字起こしはしません。音声は停車中に使ってください。',
      'メモはスマホの中だけに保存され、運行管理者にも見えません。保存場所の設定（サーバー／このスマホ）にかかわらず、メモはサーバーへ送りません。',
      'その勤務のメモは、勤務の画面と「これまでの勤務」の中のメモ一覧で見られます。音声は「▶ 再生」で聞け、「⬇ ファイルに保存」で音声ファイルとして取り出せます。',
      '勤務の記録を削除すると、その勤務のメモと音声も一緒に消えます。バックアップにはメモの管理情報とテキスト本文だけが入り、音声そのものは入りません（戻した音声メモは「音声なし」になります）。'),
    helpSection('集計・CSV・印刷',
      '集計の売上・営業収入の数え方（ETCを入れるか、税込か税抜かなど）は会社が決めています。集計の下に、その数え方が書いてあります。',
      '「現収（納金額）」は料金の現収の合計です。支払い方法別は、現収を「現金」、未収を選んだ支払い方法に分けて数えます。',
      '過去の勤務を開いて「📄 CSVで保存」でExcelで開ける形に、「🖨 印刷・PDF」でA4の帳票にできます。iPhoneでは印刷のプレビューが出るので「印刷する」を押します（印刷の画面が開かないときは「ファイルで共有」）。'),
    helpSection('月の集計・目標・カレンダー',
      '「月の集計」では、会社が決めた締め日で区切った1か月分（例：20日締めなら、11月分は10/21〜11/20）の合計を出します。◀ ▶ で月を移ります。',
      '「目標を決める」で、営業収入の目標と出番の予定数を入れると、達成率・あと何円・残りの出番で1出番あたりいくら必要かを出します。',
      'カレンダーは営業収入が多い日ほど濃い緑です。日付を押すと、その日の勤務を開けます。「📄 月のCSVを保存」で1か月分をCSVにできます。'),
    helpSection('これまでの勤務・直す・削除',
      '「これまでの勤務」を押すと、その日の内容を見られます。左上の番号は、並んでいる勤務の古い順の通し番号です。',
      '出庫・帰庫の時刻、オドメーター、休憩は「出庫・帰庫・休憩を直す」で直せます。',
      '「🗑 この日の記録を削除」でその日の記録を、「月の集計」の下の「🗑 〇月分の記録をすべて削除」で1か月分を消せます。同じ日に勤務が2件以上あるときは、「この勤務だけ」か「この日をすべて」かを選べます。消した記録は元に戻せません。'),
    local ? helpSection('このスマホに保存しているとき',
      'スマホの機種変更・故障、アプリやブラウザのデータの削除で記録が消えます。帰庫のあと、まとめを閉じるとバックアップの保存に進むので、保存しておいてください（スマホでは「📤 共有して保存」で、“ファイル”やドライブ・メールなどに置けます）。',
      'いつでも「メニュー」→「営収メモの保存場所」→「💾 バックアップを保存」で保存できます。新しいスマホでは「📂 バックアップから戻す」で戻せます。',
      'ほかのスマホやパソコンからは、営業の記録は見られません。') : null,
  ];
}

// 運行管理者・オペレーターのヘルプ（画面ごと）
function staffHelpPages(s, days, notifyItems) {
  return [
    { view: 'threads', label: 'トーク', sections: [
      helpSection('トーク',
        '乗務員ごとのやり取りです。上のボタンで勤務形態、未対応、ログイン中に絞り込めます。',
        '検索欄では氏名、乗務員CD、無線番号で探せます。',
        '横長の画面では、一覧と内容の間の分け目をドラッグすると一覧の幅を、一覧の見出しの境目をドラッグすると列の幅を変えられます（この端末に記憶されます）。分け目・境目をダブルクリックすると元の幅に戻ります。',
        'スマホなど幅の狭い画面では、やり取りを開くと一覧が隠れます。左上の「‹ 一覧へ戻る」のほか、端末の戻るボタン、画面の左端から右へのスワイプ、もう一度「トーク」タブを押す、でも一覧へ戻れます。ボタンの赤い数字は、ほかの乗務員からの未読の件数です。',
        '乗務員からのメッセージは、誰かが返信するか「対応済みにする」を押すまで「未対応」と表示されます。',
        'こちらから送ったメッセージの下には、その乗務員が読むと「✓ 既読 日時」、読むまでは「未読」と表示されます。乗務員からのメッセージの下には、読んだ運行管理者・オペレーターの名前が表示されます（トークを開くと既読になります）。',
        limitedUi() ? '「定型文」でよく使う文をボタン1つで送れます。' : '「定型文」でよく使う文をボタン1つで送れます。定型文は「設定」で編集できます。',
        '画像は入力欄に貼り付け（Ctrl+V）、またはファイルをドラッグ＆ドロップしても添付できます。画面の一部を送るときは、Windowsの「Win＋Shift＋S」で切り取ってから貼り付けると便利です。',
        'ごみ箱のマークで削除できます。受信したメッセージは自分の画面から消え、送信したメッセージは相手の画面からも消えます（「取り消されました」と表示されます）。',
        '乗務員が送信先を「運行管理者」「オペレーター」に絞ったメッセージには「宛先：○○」と表示されます。',
        '一覧の「状態」の赤い数字は自分がまだ読んでいない件数、「未対応」はまだ誰も返信・対応済みにしていないメッセージがある印です。',
        '一覧の右端の「⋮」から、📌ピン留め（自分の一覧のいちばん上に出す。人ごと）、既読にする（開かずに自分の未読の数字を消す。乗務員の画面には「既読」と出ません）、対応済みにする、トークを保存（文字の記録）、トークを削除ができます。削除すると乗務員の画面からも消え、元に戻せません。',
        '一覧の上の「ログイン中を上にまとめる」をオンにすると、どの列で並べ替えても、ログイン中の乗務員が上にまとまります（ピン留めはさらにその上）。この端末に記憶されます。',
        '乗務員からの通知をどこまで受け取るかは「メニュー」の「乗務員からのメッセージの通知」で変えられます。')] },
    { view: 'broadcast', label: 'まとめて送信', sections: [
      helpSection('まとめて送信',
        'ログイン中の乗務員、勤務形態ごとのグループ、全乗務員、または選んだ乗務員に送れます。送信前に確認が出ます。',
        '「ログイン中の乗務員」は、送信した時点でログインしている乗務員だけに届きます（後からログインした人には表示されません）。「全乗務員」やグループは、ログインしていない人にも次にログインしたときに表示されます。',
        'まとめて送信の「定型文」は、トークの定型文とは別の、まとめて送信専用の一覧です。文を押すと入力欄に入り、直してから送れます。「そのまま送信」で送信の確認に進みます。「追加・編集」で、運行管理者・オペレーターの誰でも追加・書き換え・並べ替え・削除ができます（1つ300文字まで、30個まで。全員で共通）。',
        '「乗務員を選んで送信」の一覧は、見出し（選択・ログイン・乗務員CD・氏名・無線・勤務）を押すと並べ替えられます。',
        '送信履歴の「既読 n/m」を押すと、読んだ人と未読の人が分かります。「再送」を押すと、その本文と送信先が新規送信に入ります（添付は入りません。送るのは「送信」を押したとき）。')] },
    { view: 'bulletins', label: '掲示資料', sections: [
      helpSection('掲示資料',
        '点呼場などで掲示した画像・PDFの一覧です。タイトルを押すと表示、「保存」でダウンロード、チェックを入れて「まとめてダウンロード」でZIPにまとめて保存できます。乗務員にも同じ一覧が見えます（公開中のものだけ）。',
        '資料はフォルダ（3段まで）に分けられます。📁 を押すと中が開き、上の「📁 資料 › …」でいまいる場所が分かります。検索・絞り込みをしているとき、終了・削除済みを見ているときは、すべてのフォルダから並べて、資料の下にフォルダの場所を出します。乗務員の画面では、見られる資料が入っていないフォルダは出ません。',
        limitedUi() ? null : '運行管理者は「＋ フォルダ」でいま開いているフォルダの中にフォルダを作り、フォルダの「名前を変更」「削除」（中にフォルダも公開中・公開前の資料もないときだけ）ができます。資料にチェックを入れて「選んだ資料をフォルダへ移動」で移せます。「＋ 資料を登録」では、入れるフォルダを選べます（はじめは開いているフォルダ）。',
        'トーク・まとめて送信・定期送信の「資料」ボタンで、資料のタイトルとリンクをメッセージに入れられます。乗務員はリンクを押すとアプリの中で開けます。',
        '見出しを押すと並べ替え、見出しの境目をドラッグすると列の幅を変えられます（ダブルクリックで元に戻す。この端末に記憶）。「グループ：すべて」の欄でグループごとに絞り込めます（検索欄にグループ名を入れても可）。',
        limitedUi() ? null : `グループは資料の種類（点呼・安全・お知らせなど）です。1つの資料に2つまで付けられます。「＋ 資料を登録」「編集」でグループを押して選び、「＋ 新しいグループ」で名前を入れて追加できます。「グループ」ボタンで追加・削除ができます（30個まで。削除しても資料は消えず、グループだけ外れます。名前は変えられないので、変えるときは新しく作って付け替えます）。`,
        '各資料には4桁の番号（No.）が付いています。「No.0012の資料」のように番号で伝えられ、検索欄に番号を入れても探せます（「12」でも可）。ファイルを新しくするときは、「編集」の「別のファイルに差し替える」を使うと、番号とリンクはそのままです。',
        '🔒の付いた資料はパスワード付きです。開くたびにパスワードの入力が必要で、3回間違えると入力欄が閉じます（閉じればまたすぐ入力できます）。見るだけで、保存・まとめてダウンロードはできません。画像には見ている人の乗務員CD・氏名・日時が透かしで入り、3分で自動的に閉じます。',
        limitedUi() ? null : 'パスワード付きにできるのは画像です（PDFは登録時にページごとの画像に変換します）。登録・編集の画面で「パスワードで保護する」を選びます（運行管理者はパスワードなしで、透かしのない元の画像を開けます）。パスワード付きの資料は、削除・期限切れのときにごみ箱に残さず完全に削除します。一覧の「パスワード違い n回」で、誰がいつ間違えたか確かめられます。',
        limitedUi() ? null : '運行管理者は「＋ 資料を登録」で登録（公開日時・削除予定日時を指定）、「編集」「停止」（一時停止。乗務員・オペレーターに見せず、リンクからも開けなくします。「再開」で元に戻ります）「削除」、削除予定日時の変更（日時を押す）、「共有」で乗務員を選んでリンクを送る、「リンク」のコピー、「ⓘ」で資料の情報（既読の人数・各種日時・ファイル・閲覧の回数など）の確認ができます。削除したものは「終了・削除済み」から元に戻せます（ファイルがごみ箱フォルダに残っている間）。保存先フォルダは「保存先」で変えられます。')] },
    { view: 'schedule', label: '定期送信', sections: [
      helpSection('定期送信',
        '決めた時刻・曜日に、確認なしで自動送信する連絡を登録します（サーバーが5分ごとに確認して送ります）。時は0〜23、分は5分きざみで選びます。',
        '各登録の左のスイッチで一時停止・再開、「編集」「削除」で変更できます。保存・再開した時刻が今日もう過ぎていれば、次の該当日から送ります。',
        '送った連絡は「まとめて送信」の送信履歴にも送信者「定期送信」として残り、既読を確認できます。送った・送らなかった結果は「実行の記録」に残ります（ログイン中の乗務員が0人だったときなど、送らなかった理由も出ます）。')] },
    { view: 'online', label: '接続状況', sections: [
      helpSection('接続状況',
        '「画面表示中」はアプリを開いている人、「ログイン中」はログインしたまま画面を閉じている人です。',
        '「画面表示中」「ログイン中」を押すと、その人をログアウトさせられます。',
        '見出しを押すと並べ替えられます。')] },
    limitedUi() ? null : { view: 'accounts', label: 'アカウント', sections: [
      helpSection('アカウント',
        '「追加」で乗務員・運行管理者・オペレーターを登録します。表示される初回パスワードを本人に伝えてください。',
        '「CSVで一括登録」でまとめて登録できます。',
        '営業所が2つ以上あるときは、「追加」「修正」で所属営業所を選びます（運行管理者・オペレーターは、ログインのときに最初に選ばれている営業所）。一覧の「営業所：すべて」で絞り込めます。CSVには「営業所」の列を足せます（空欄は最初の営業所）。',
        'パスワードを忘れた人やロックされた人は「PW再発行」を使います。',
        '退職者などは「無効化」でログインを止められます。「削除」は元に戻せません。')] },
    limitedUi() ? null : { view: 'settings', label: '設定', sections: [
      helpSection('設定',
        `項目の名前を押すと中身が開きます。会社名（ログイン画面・上部のバーなどに出る）、営業所の追加・名前の変更・並べ替え・削除、オペレーターの見える範囲（全体／ログインで選んだ営業所だけ）、乗務員用と運行管理者・オペレーター用の定型文、乗務員の「電話する」の宛先（ボタンの名前・色・電話番号。5件まで）、保存期間（現在${days}日）を変更できます。`,
        '「勤務形態と自動ログアウト」：勤務形態ごとに、自動ログアウトの時間、最大拘束（営収メモで「出庫時刻＋この時間」を帰庫期限にする。0.5時間刻み）、休憩の通知（出庫・前の休憩からこの時間たったら乗務員に休憩をすすめる通知を送る。空欄は送らない）を決めます。最大拘束の変更は次の出庫から反映されます。'),
      helpSection('営収メモの設定（乗務員の機能）',
        '営収メモは、乗務員が出庫・帰庫・休憩・営業（実車）・売上を記録する機能です。乗務員が入力した記録は本人だけが見られ、運行管理者・オペレーターは見られません（操作ログにも残りません）。記録は1年で自動的に消えます。',
        '「営収メモ（乗務員）」：乗務員の画面に「営収メモ」を出すかどうか、配車の種類（1行に1つ）、未収の支払い方法（クレジット・福祉券など。現金は料金の現収として決まっているので入れない）、売上・営業収入の定義（運賃・指定料他に、ETC・その他を足すか。営業収入を税込・税抜のどちらで数えるか）を決めます。定義を変えると、乗務員の集計はすぐその定義で計算し直されます。',
        '「指定料金の設定」：迎車料金・時間指定料金・車種指定料金の額。乗務員が清算で「迎車料あり」などを押すと、この額が「指定料他」に入ります。「時間指定と車種指定が両方のときは、一方の料金だけ足す」を選ぶと、両方押しても高いほう1つだけになります。',
        '「締め日」：乗務員の「月の集計」と「目標」を区切る日を、月ごとに決めます（例：11月の締め日が20日なら、11月分は10月21日〜11月20日）。31にすると月末で締めます。「初めの締め日に戻す」で20日（1月は19日・2月は18日）に戻せます。')] },
    limitedUi() ? null : { view: 'logs', label: '操作ログ', sections: [
      helpSection('操作ログ',
        '誰が・いつ・何をしたか（ログイン・ログイン失敗・ログアウト、メッセージの送信・取り消し・削除、資料の閲覧・登録・削除・パスワード違い、アカウントや設定の変更、定期送信の自動送信など）を記録しています。',
        '期間・分類・利用者・対象や内容の文字で絞り込み、「CSVで保存」でExcelなどで開ける形で保存できます。記録は180日間残ります。パスワードやメッセージの全文は記録しません（本文は先頭だけ）。乗務員の営収メモの操作（出庫・営業など）は記録しません。')] },
    { view: 'common', label: '通知', sections: [helpSection('通知', ...notifyItems)] },
  ].filter(Boolean);
}

// ---- 乗務員：かんたんな使い方ガイド ----
// 初めて開いたとき（この端末で一度だけ）と、「メニュー」「ヘルプ」から。1ページずつ「次へ」で進む
const CREW_GUIDE_KEY = 'cablink.crewGuideSeen';
const CREW_GUIDE_ALL = [
  ['👋', 'CabLinkへようこそ', ['運行管理者・オペレーターと、メッセージでやり取りするアプリです。', 'ここでのやり取りは、ほかの乗務員には見えません。', '⚠️ 走行中は操作しないでください。必ず安全な場所に停車してから使ってください。']],
  ['✏️', 'メッセージを送る', ['画面下の入力欄に書いて「送信」を押します。', '「定型文」を押すと、「了解しました」などをボタン1つで送れます（押すとすぐ送信されます）。', '「添付」で写真や書類も送れます。']],
  ['📨', '届いたメッセージ', ['新しいメッセージが届くと、上の「メッセージ」に数字が付きます。', '送ったメッセージの下に「✓ 既読」と出たら、運行管理者・オペレーターが読んだ合図です。', 'メッセージは決まった日数がたつと自動で消えます。文章は「📝 文章を保存」、添付ファイルは「📎 〇〇を保存」で残せます。']],
  ['📄', '資料を見る', ['上の「資料」で、点呼場などで掲示した資料を見返せます。', 'タイトルを押すと開きます。画面を下へスクロールすると、古い資料も見られます。', '🔒の付いた資料はパスワード付きです。見るだけで、保存はできません。']],
  // 乗務記録（会社の設定でオンのときだけ出す）
  ['🚕', '営収メモをつける', ['上の「営収メモ」で、出庫・休憩・帰庫と、営業（実車）・売上を記録できます。記録はあなただけが見られます。', '「出庫する」→ お客様を乗せたら「営業開始」、降ろしたら「営業終了」で清算（料金・支払い方法）を入れます。', '金額を入れずに時間と位置だけを記録したいときは、「メニュー」→「🕒 営収メモの金額の記録」で「金額を入力しない」をオンにできます。', '出庫中は「✏️ テキストメモ」「🎤 音声メモ」も1タップで使えます。メモはスマホの中だけに保存され、運行管理者にも見えません。', '帰庫期限の前や休憩の時間には通知でお知らせします。「月の集計」で1か月分の合計と目標も見られます。'], 'duty'],
  ['🔔', '通知をオンにする', ['「メニュー」→「通知をオンにする」を押し、「許可」を選ぶと、メッセージが届いたときに知らせます。', env.ios ? 'iPhoneは、先にホーム画面に追加して、ホーム画面のCabLinkから開いてください（手順は「メニュー」にあります）。' : 'ホーム画面に追加しておくと、アイコンからすぐ開けます（手順は「メニュー」にあります）。']],
  ['❓', '困ったときは', ['右上の「ヘルプ」に、くわしい使い方があります。', 'このガイドは「メニュー」→「使い方ガイド」で、いつでもまた見られます。', '分からないことは、運行管理者に聞いてください。']],
];
function showCrewGuide() {
  storeSet(CREW_GUIDE_KEY, true);
  // 乗務記録のページは、会社の設定で乗務記録を使うときだけ出す
  const CREW_GUIDE = CREW_GUIDE_ALL.filter((p) => p[3] !== 'duty' || (state.session && state.session.nippou_enabled));
  let page = 0;
  const body = h('div', { class: 'guide-page' });
  const dots = h('div', { class: 'guide-dots', 'aria-hidden': 'true' });
  const back = h('button', { class: 'btn ghost', type: 'button', onclick: () => go(page - 1) }, '戻る');
  const next = h('button', { class: 'btn primary', type: 'button', onclick: () => (page < CREW_GUIDE.length - 1 ? go(page + 1) : close()) }, '次へ');
  let close = () => {};
  function go(p) {
    page = Math.max(0, Math.min(CREW_GUIDE.length - 1, p));
    const [icon, title, lines] = CREW_GUIDE[page];
    body.replaceChildren(h('div', { class: 'guide-icon', 'aria-hidden': 'true' }, icon), h('h3', {}, title), h('ul', {}, lines.map((t) => h('li', {}, t))),
      h('p', { class: 'hint guide-count' }, `${page + 1} / ${CREW_GUIDE.length}`));
    dots.replaceChildren(...CREW_GUIDE.map((_, i) => h('span', { class: i === page ? 'on' : '' })));
    back.disabled = page === 0;
    next.textContent = page === CREW_GUIDE.length - 1 ? 'はじめる' : '次へ';
  }
  go(0);
  openDialog('かんたん使い方ガイド', h('div', { class: 'stack guide' }, body, dots),
    (c) => { close = c; return [h('button', { class: 'btn ghost guide-skip', type: 'button', onclick: c }, '閉じる'), back, next]; }, 'guide-dialog');
}
// ほかの画面（使い方ガイドなど）が閉じるのを待ってから fn を実行する（最大1分）
function whenNoDialog(fn, delay = 700) {
  let tries = 0;
  const tick = () => {
    if (!state.session) return;
    if (document.querySelector('dialog[open]')) { if (++tries < 90) setTimeout(tick, delay); return; }
    fn();
  };
  setTimeout(tick, delay);
}

// ---- 乗務員：新しい掲示資料のお知らせ ----
// アプリを開いたとき（ログインしたとき）に、前に知らせたあとで追加・更新された、まだ開いていない資料があれば、画面の中央に知らせる。
// 1件ならタイトルを、2件以上なら件数を出す。知らせた資料は、次からは知らせない
async function maybeShowBulletinNotice() {
  let d;
  try { d = await api('bulletin_notice'); } catch (e) { return; }
  const items = (d && d.items) || [];
  if (!items.length) return;
  whenNoDialog(() => showBulletinNotice(items));
}
function showBulletinNotice(items) {
  api('bulletin_notice_seen', { body: {} }).catch(() => {});
  const one = items.length === 1 ? items[0] : null;
  const text = one
    ? [h('p', { class: 'notice-lead' }, `「${one.title}」が${one.updated ? '更新' : '追加'}されました。`), h('p', {}, '内容を確認してください。')]
    : [h('p', { class: 'notice-lead' }, `新しい資料・更新された資料が ${items.length}件 あります。`), h('p', {}, '上の「資料」で内容を確認してください。')];
  openDialog('📄 資料のお知らせ', h('div', { class: 'notice-body' }, ...text), (close) => [
    h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'あとで'),
    h('button', {
      class: 'btn primary', type: 'button',
      onclick: () => { close(); if (one) openBulletinById(one.id); else showView('bulletins'); },
    }, one ? '今すぐ見る' : '資料を見る'),
  ], 'notice-dialog');
}

// ---- 乗務員：電話する ----
// 運行管理者が設定した宛先を並べ、押すと確認（通話料金は乗務員の負担）のうえで、このスマホから電話をかける
function showCallContacts() {
  const contacts = state.session.call_contacts || [];
  let close = () => {};
  openDialog('📞 電話する', h('div', { class: 'stack call-list' },
    h('p', { class: 'hint' }, 'かける相手を押してください。'),
    ...contacts.map((c) => h('button', {
      class: 'call-contact', type: 'button', style: `background:${c.color}`,
      onclick: () => { close(); confirmCall(c); },
    }, h('span', { class: 'call-label' }, c.label), h('span', { class: 'call-tel' }, fmtTel(c.tel))))),
  (c) => { close = c; return [h('button', { class: 'btn ghost', type: 'button', onclick: c }, '閉じる')]; }, 'call-dialog');
}
function confirmCall(c) {
  openDialog('電話をかけます', h('div', { class: 'stack' },
    h('p', { class: 'call-confirm' }, h('b', {}, c.label), h('br'), fmtTel(c.tel)),
    h('p', { class: 'warn-text call-fee' }, '⚠️ 通話料金は乗務員（あなた）の負担になります。'),
    h('p', { class: 'hint' }, '運転中は電話をかけないでください。安全な場所に停車してから、かけてください。')),
  (close) => [
    h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
    // tel: のリンクを押すと、スマホの電話アプリで発信する
    h('a', { class: 'btn primary call-go', href: `tel:${c.tel}`, onclick: () => setTimeout(close, 300) }, '電話をかける'),
  ], 'call-dialog');
}
// 電話番号は設定したとおりに表示する
const fmtTel = (t) => String(t || '');

// 初めて開いたとき：ほかの画面（リンクから開いた資料など）が出ていなければ、少し待って表示
function maybeShowCrewGuide() {
  if (storeGet(CREW_GUIDE_KEY)) return;
  setTimeout(() => { if (!document.querySelector('dialog[open]') && state.session && state.session.user.role === 'crew') showCrewGuide(); }, 600);
}


// ---- 添付の準備（画像は送信前に縮小） ----
async function shrinkImage(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 500 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.8));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch (e) {
    return file;
  }
}

// ---- 定型文 ----
async function loadQuick() {
  if (!state.quick) {
    const d = await api('quick_messages');
    state.quick = d.quick_messages;
  }
  return state.quick;
}

async function openQuick(onPick) {
  const list = await run(loadQuick);
  if (!list) return;
  let close = () => {};
  const grid = h('div', { class: 'quick-grid' }, list.length
    ? list.map((text) => h('button', { class: 'quick-btn', type: 'button', onclick: () => { close(); onPick(text); } }, text))
    : h('p', { class: 'empty' }, '定型文が登録されていません。'));
  openDialog('定型文を送信', h('div', {}, h('p', { class: 'hint' }, '押すとすぐに送信されます。'), grid),
    (c) => { close = c; return [h('button', { class: 'btn ghost', type: 'button', onclick: c }, 'キャンセル')]; }, 'quick-dialog');
}

// ---- まとめて送信の定型文 ----
// ふだんの定型文とは別の一覧（長めの連絡文も可）。運行管理者・オペレーターがこの画面で追加・編集・並べ替えできる。
//   押す → 入力欄に入る（直してから「送信」）／「そのまま送信」→ 送信の確認へ
async function openBroadcastQuick(put, sendNow) {
  const d0 = await run(() => api('broadcast_quick'));
  if (!d0) return;
  let list = d0.quick_messages;
  const body = h('div', { class: 'bq-body' });
  const dlg = openDialog('まとめて送信の定型文', body, () => [], 'quick-dialog bq-dialog');
  const actions = dlg.querySelector('.dialog-actions');
  const close = () => { dlg.close(); dlg.remove(); };

  function showList() {
    body.replaceChildren(
      h('p', { class: 'hint' }, '文を押すと入力欄に入ります（直してから「送信」）。「そのまま送信」は送信の確認に進みます。'),
      list.length
        ? h('div', { class: 'bq-list' }, list.map((text) => h('div', { class: 'bq-item' },
          h('button', { class: 'bq-text', type: 'button', title: '入力欄に入れる', onclick: () => { close(); put(text); } }, text),
          h('button', { class: 'btn primary small', type: 'button', onclick: () => { close(); sendNow(text); } }, 'そのまま送信'))))
        : h('p', { class: 'empty' }, 'まだ登録されていません。「追加・編集」から登録できます。'));
    actions.replaceChildren(
      h('button', { class: 'btn ghost', type: 'button', onclick: showEditor }, '追加・編集'),
      h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる'));
  }

  function showEditor() {
    const rows = h('div', { class: 'bq-edit-list' });
    let items = list.slice();
    const sync = () => { items = [...rows.querySelectorAll('textarea')].map((t) => t.value); };
    function drawRows(focusIndex) {
      rows.replaceChildren(...(items.length ? items.map((text, i) => {
        const area = h('textarea', { rows: 2, maxlength: 300, 'aria-label': `定型文${i + 1}`, placeholder: '連絡文を入力（300文字まで）' });
        area.value = text;
        const move = (to) => { sync(); const [x] = items.splice(i, 1); items.splice(to, 0, x); drawRows(to); };
        return h('div', { class: 'bq-edit-row' },
          h('span', { class: 'bq-no' }, i + 1), area,
          h('div', { class: 'bq-edit-tools' },
            h('button', { class: 'icon-btn', type: 'button', title: '上へ', 'aria-label': '上へ移動', disabled: i === 0, onclick: () => move(i - 1) }, '▲'),
            h('button', { class: 'icon-btn', type: 'button', title: '下へ', 'aria-label': '下へ移動', disabled: i === items.length - 1, onclick: () => move(i + 1) }, '▼'),
            h('button', { class: 'icon-btn', type: 'button', title: '削除', 'aria-label': 'この定型文を削除', onclick: () => { sync(); items.splice(i, 1); drawRows(); } }, svgIcon('trash'))));
      }) : [h('p', { class: 'empty' }, '定型文はありません。「＋ 追加」で登録できます。')]));
      if (focusIndex !== undefined) {
        const t = rows.querySelectorAll('textarea')[focusIndex];
        if (t) t.focus();
      }
    }
    drawRows();
    body.replaceChildren(
      h('p', { class: 'hint' }, '1つ300文字まで、30個まで登録できます（改行も入れられます）。運行管理者・オペレーターの全員で共通です。'),
      rows,
      h('button', {
        class: 'btn ghost small', type: 'button',
        onclick: () => {
          sync();
          if (items.length >= 30) { toast('定型文は30個までです', true); return; }
          items.push('');
          drawRows(items.length - 1);
        },
      }, '＋ 追加'));
    actions.replaceChildren(
      h('button', { class: 'btn ghost', type: 'button', onclick: showList }, 'やめる'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          sync();
          const r = await run(() => api('broadcast_quick_save', { body: { items } }));
          if (!r) return;
          list = r.quick_messages;
          toast('定型文を保存しました');
          showList();
        },
      }, '保存'));
  }
  showList();
}

// 入力欄のカーソルの位置に文を入れる（前後が文字なら改行をはさむ）
function insertText(area, v) {
  const start = area.selectionStart ?? area.value.length;
  const end = area.selectionEnd ?? area.value.length;
  const before = area.value.slice(0, start);
  const after = area.value.slice(end);
  const pre = before && !before.endsWith('\n') ? '\n' : '';
  const post = after && !after.startsWith('\n') ? '\n' : '';
  area.value = before + pre + v + post + after;
  const pos = (before + pre + v).length;
  area.focus();
  area.setSelectionRange(pos, pos);
}

// ---- 入力欄 ----
// opts.quick(setText, submit)：「定型文」ボタンの動きを差し替える（まとめて送信の定型文）
function composer(placeholder, onSend, extraTool, opts) {
  const s = state.session;
  const text = h('textarea', { rows: 2, placeholder, maxlength: 2000, 'aria-label': 'メッセージ本文' });
  const input = h('input', {
    type: 'file', multiple: true, hidden: true,
    accept: s.allowed_extensions.map((e) => '.' + e).join(','),
    onchange: () => { addFiles(input.files); input.value = ''; },
  });
  const chips = h('div', { class: 'chips' });
  let files = [];
  let previews = [];
  const drawChips = () => {
    previews.forEach((u) => URL.revokeObjectURL(u));
    previews = [];
    chips.replaceChildren(...files.map((f, i) => {
      let thumb = null;
      if (/^image\/(jpeg|png|gif|webp)$/.test(f.type)) {
        const url = URL.createObjectURL(f);
        previews.push(url);
        thumb = h('img', { class: 'chip-thumb', src: url, alt: '' });
      }
      return h('span', { class: 'chip' }, thumb, `${f.name}（${fmtSize(f.size)}）`,
        h('button', { type: 'button', 'aria-label': '添付を外す', onclick: () => { files.splice(i, 1); drawChips(); } }, '×'));
    }));
  };
  const allowed = new Set(s.allowed_extensions);
  async function addFiles(list) {
    // 先に配列へ写しておく。ファイル選択の FileList は、呼び出し元が input.value = '' にすると中身が消える
    // （画像の縮小を待っている間に消えて、1つ目しか入らなかった）
    const picked = [...list];
    for (const f of picked) {
      if (files.length >= s.max_files) { toast(`添付は${s.max_files}ファイルまでです`, true); break; }
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      if (!allowed.has(ext)) { toast(`送信できないファイル形式です：${f.name}`, true); continue; }
      const small = await shrinkImage(f);
      if (small.size > s.max_file_mb * 1048576) { toast(`1ファイル${s.max_file_mb}MBまでです：${f.name}`, true); continue; }
      files.push(small);
    }
    drawChips();
  }
  // クリップボードの画像は「image.png」のような名前なので、日時の名前を付け直す
  function pastedName(f, i) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    return `貼り付け画像_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${i ? '_' + (i + 1) : ''}.${ext}`;
  }
  function onPaste(e) {
    const items = [...((e.clipboardData && e.clipboardData.items) || [])].filter((it) => it.kind === 'file');
    const pasted = items.map((it) => it.getAsFile()).filter(Boolean);
    if (!pasted.length) return; // 文字の貼り付けはそのまま
    e.preventDefault();
    const named = pasted.map((f, i) => (/^image\.\w+$/i.test(f.name) || !f.name
      ? new File([f], pastedName(f, i), { type: f.type })
      : f));
    addFiles(named).then(() => toast('貼り付けたファイルを添付しました。「送信」で送れます。'));
  }
  const sendBtn = h('button', { class: 'btn primary', type: 'submit' }, '送信');
  const form = h('form', {
    class: 'composer',
    onsubmit: async (e) => {
      e.preventDefault();
      if (!text.value.trim() && !files.length) return;
      sendBtn.disabled = true;
      const fd = new FormData();
      fd.append('body', text.value);
      files.forEach((f) => fd.append('files[]', f, f.name));
      const ok = await run(() => onSend(fd));
      sendBtn.disabled = false;
      if (ok !== undefined) {
        text.value = '';
        files = [];
        drawChips();
      }
    },
  },
  h('div', { class: 'composer-tools' },
    h('button', {
      class: 'btn ghost small', type: 'button',
      onclick: () => (opts && opts.quick
        ? opts.quick(
          (v) => { text.value = v; text.focus(); text.setSelectionRange(v.length, v.length); },
          (v) => { text.value = v; form.requestSubmit(); })
        : openQuick(async (body) => {
          const fd = new FormData();
          fd.append('body', body);
          fd.append('quick', '1');
          await run(() => onSend(fd));
        })),
    }, '定型文'),
    h('button', { class: 'btn ghost small', type: 'button', onclick: () => input.click() }, '添付'),
    // 運行管理者・オペレーター：掲示資料のタイトルとリンクを入れる
    state.session && isStaff(state.session.user.role)
      ? h('button', { class: 'btn ghost small', type: 'button', title: '掲示資料のリンクを入れる', onclick: () => pickBulletin((v) => insertText(text, v)) }, '資料')
      : null,
    input,
    extraTool || null),
  chips,
  h('div', { class: 'composer-row' }, text, sendBtn));
  // 画像の貼り付け（Ctrl+V など）と、ファイルのドラッグ＆ドロップで添付できる
  form.addEventListener('paste', onPaste);
  form.addEventListener('dragover', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); form.classList.add('dragging'); } });
  form.addEventListener('dragleave', (e) => { if (!form.contains(e.relatedTarget)) form.classList.remove('dragging'); });
  form.addEventListener('drop', (e) => {
    form.classList.remove('dragging');
    if (e.dataTransfer && e.dataTransfer.files.length) {
      e.preventDefault();
      addFiles(e.dataTransfer.files);
    }
  });
  return form;
}

// ---- メッセージ表示 ----
function saveMessage(m) {
  const lines = [
    `日時: ${m.created_at}`, `送信者: ${m.sender_name}`, `宛先: ${m.target_label}`, '',
    m.body, ...(m.attachments.length ? ['', '添付: ' + m.attachments.map((a) => a.name).join(', ')] : []),
  ];
  const url = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/plain;charset=utf-8' }));
  const a = h('a', { href: url, download: `message-${m.created_at.slice(0, 10)}-${m.id}.txt` });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// 本文中の http(s) のURLを、押せるリンクにする（HTMLとしては解釈しない）
function linkify(text) {
  const nodes = [];
  const re = /https?:\/\/[^\s<>"'「」『』（）、。，．　]+/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    let url = m[0];
    const trail = url.match(/[.,;:!?)\]}'"]+$/);
    if (trail) url = url.slice(0, -trail[0].length);
    if (m.index > last) nodes.push(text.slice(last, m.index));
    nodes.push(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'msg-link' }, url));
    last = m.index + url.length;
    re.lastIndex = last;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

// 小さなアイコン（SVG）
function svgIcon(kind) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  const paths = {
    trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12', 'M9 7V4h6v3'],
    info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v6', 'M12 7.5v.01'],
  }[kind];
  for (const d of paths) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '2');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    svg.append(p);
  }
  return svg;
}

async function deleteMessage(m) {
  if (!(await confirmDialog('メッセージの削除', 'このメッセージをあなたの画面から削除します。送信した人の画面には残ります。', '削除する', true))) return;
  if (await run(() => api('message_delete', { body: { id: m.id } })) !== undefined) { toast('削除しました'); refreshView(); }
}

async function retractMessage(m) {
  if (!(await confirmDialog('送信したメッセージの削除', 'このメッセージを削除（送信を取り消し）します。相手の画面からも本文と添付が消え、「取り消されました」と表示されます。元に戻せません。', '削除する', true))) return;
  if (await run(() => api('message_retract', { body: { id: m.id } })) !== undefined) { toast('取り消しました'); refreshView(); }
}

function messageActions(m) {
  return [
    m.can_retract ? h('button', { class: 'icon-btn', type: 'button', title: 'このメッセージを削除（相手の画面からも消えます）', 'aria-label': 'このメッセージを削除（相手の画面からも消えます）', onclick: () => retractMessage(m) }, svgIcon('trash')) : null,
    m.can_delete ? h('button', { class: 'icon-btn', type: 'button', title: 'このメッセージを削除', 'aria-label': 'このメッセージを削除', onclick: () => deleteMessage(m) }, svgIcon('trash')) : null,
  ];
}

// 日時と削除（ごみ箱）のボタンは1つにまとめる。狭い画面で改行するときも、ごみ箱だけが次の行に落ちないようにする
function msgWhen(m) {
  return h('span', { class: 'msg-when' }, h('time', {}, fmtTime(m.created_at)), ...messageActions(m));
}

function messageItem(m, viewer) {
  const fromCrew = m.sender_role === 'crew';
  const mine = viewer === 'admin' ? !fromCrew : m.is_mine;
  const name = fromCrew ? m.sender_name : `${ROLE_LABEL[m.sender_role] || '運行管理者'}・${m.sender_name}`;
  const label = { group: m.target_label, all: '全員へ', online: 'ログイン中の全員へ', multi: '複数宛て' }[m.target_type]
    || (m.target_type === 'admins' && m.target_label !== '運行管理者グループ' ? `宛先：${m.target_label}` : null);
  if (m.retracted_at) {
    return h('article', { class: 'msg retracted' + (mine ? ' mine' : ''), 'data-id': m.id },
      h('div', { class: 'msg-head' }, h('span', { class: 'msg-name' }, name), msgWhen(m)),
      h('div', { class: 'msg-body' }, m.is_mine ? '送信を取り消しました' : 'このメッセージは取り消されました'));
  }
  const atts = m.attachments.map((a) => {
    const src = `api.php?action=download&id=${a.id}`;
    return h('div', { class: 'attachment' },
      a.is_image ? h('a', { href: src + '&inline=1', target: '_blank', rel: 'noopener' },
        h('img', { src: src + '&inline=1', alt: a.name })) : null,
      // 添付ファイルそのものを保存する（小さなボタンの見た目）
      h('a', { class: 'file-link file-save', href: src, download: a.name, title: 'この添付ファイルを端末に保存します' },
        '📎 ', h('span', { class: 'file-save-name' }, a.name), ' を保存', h('small', {}, `（${fmtSize(a.size)}）`)));
  });
  const status = [];
  if (viewer === 'crew' && fromCrew && m.handled_at) status.push(`確認：${m.handled_by_name}`);
  if (viewer === 'admin' && fromCrew) status.push(m.handled_at ? `対応：${m.handled_by_name}` : '未対応');
  const receipt = receiptTag(m, viewer, mine);
  const cls = ['msg', mine ? 'mine' : '', m.is_quick ? 'quick' : '', viewer === 'admin' && fromCrew && !m.handled_at ? 'pending' : ''].filter(Boolean).join(' ');
  return h('article', { class: cls, 'data-id': m.id },
    h('div', { class: 'msg-head' }, h('span', { class: 'msg-name' }, name),
      label ? h('span', { class: 'tag' }, label) : null,
      m.is_quick ? h('span', { class: 'tag soft' }, '定型文') : null,
      msgWhen(m)),
    m.body ? h('div', { class: 'msg-body' }, linkify(m.body)) : null,
    atts,
    h('div', { class: 'msg-foot' }, h('span', { class: 'msg-status' }, receipt, status.length ? h('span', {}, status.join(' ')) : null),
      // 本文を文字のファイル（.txt）で保存する。添付ファイルは上の「📎 〇〇を保存」から（本文がないときは出さない）
      m.body ? h('button', {
        class: 'link text-save', type: 'button', onclick: () => saveMessage(m),
        title: m.attachments.length ? 'メッセージの文章を文字のファイル（.txt）で保存します。添付ファイルは「📎 〇〇を保存」から保存してください' : 'メッセージの文章を文字のファイル（.txt）で保存します',
      }, m.attachments.length ? '📝 文章だけ保存' : '📝 文章を保存') : null));
}

// 「既読／未読」の小さな表示。
//   乗務員が送ったメッセージ：運行管理側の誰かが読んだら既読（運行管理側の画面では読んだ人の名前も出す）
//   運行管理側が送ったメッセージ（運行管理側の画面）：そのトークの乗務員が読んだら既読
//   自分が受け取ったメッセージには出さない
function receiptTag(m, viewer, mine) {
  const r = m.receipt;
  if (!r) return null;
  if (viewer === 'crew' && !mine) return null;
  if (!r.read) return h('span', { class: 'receipt unread', title: 'まだ読まれていません' }, '未読');
  const at = r.at ? fmtTime(r.at) : '';
  if (r.names && r.names.length) {
    const shown = r.names.slice(0, 2).join('・') + (r.names.length > 2 ? ` ほか${r.names.length - 2}人` : '');
    return h('span', { class: 'receipt read', title: `読んだ人：${r.names.join('、')}（最初に読んだ日時 ${at}）` }, `既読 ${shown}`);
  }
  return h('span', { class: 'receipt read', title: `読んだ日時 ${at}` }, `既読 ${at}`);
}

function drawMessages(list, messages, viewer, emptyText) {
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const lastId = messages.length ? messages[messages.length - 1].id : 0;
  const prevLast = +(list.dataset.last || 0);
  if (!messages.length) list.replaceChildren(h('p', { class: 'empty' }, emptyText));
  else list.replaceChildren(...messages.map((m) => messageItem(m, viewer)));
  list.dataset.last = lastId;
  if (atBottom || lastId !== prevLast) {
    list.scrollTop = list.scrollHeight;
    // 画像は読み込み後に高さが変わるので、もう一度最下部へ移動する
    list.querySelectorAll('img').forEach((img) => {
      if (!img.complete) img.addEventListener('load', () => { list.scrollTop = list.scrollHeight; }, { once: true });
    });
  }
}

// ---- 乗務員画面 ----
// ---- 乗務員：乗務記録（内部の名前は nippou・duty。勤務：出庫・帰庫・休憩・帰庫期限・帰庫前の通知） ----
// 乗務記録は本人だけが見る（運行管理者・オペレーターには出さない）
const WEEK_JA = ['日', '月', '火', '水', '木', '金', '土'];
const dutyDate = (s) => (s ? new Date(s.replace(' ', 'T')) : null);
const pad2d = (n) => String(n).padStart(2, '0');
const dutyHM = (s) => { const d = dutyDate(s); return d ? `${pad2d(d.getHours())}:${pad2d(d.getMinutes())}` : '—'; };
const dutyMD = (s) => { const d = dutyDate(s); return d ? `${d.getMonth() + 1}/${d.getDate()}(${WEEK_JA[d.getDay()]})` : ''; };
const dutyInputValue = (d) => `${d.getFullYear()}-${pad2d(d.getMonth() + 1)}-${pad2d(d.getDate())}T${pad2d(d.getHours())}:${pad2d(d.getMinutes())}`;
function dutyDur(min) {
  const m = Math.max(0, Math.round(min));
  const hh = Math.floor(m / 60);
  return hh ? `${hh}時間${m % 60 ? `${m % 60}分` : ''}` : `${m}分`;
}
const DUTY_ALARM_CHOICES = [0, 15, 30, 60, 90, 120, 180];
// replaceChildren は null を「null」という文字にしてしまうので、出さない部品（null・false）は除いて入れる
function setKids(el, ...kids) { el.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false)); }
let dutyTimer = null;
let dutyVisHandler = null;   // 営収メモの画面：アプリを開き直したときに読み直す
// 営業の記録の並び順（desc：新しい順〈初め〉／asc：古い順）。この端末で覚えておく
let tripOrder = 'desc';
try { if (localStorage.getItem('cablink_trip_order') === 'asc') tripOrder = 'asc'; } catch { /* 使えなくてもよい */ }
const yen = (n) => (n == null ? '—' : `${Number(n).toLocaleString()}円`);

// 支払いの表示（現収だけ＝現金、未収だけ＝その支払い方法、両方＝現金＋その支払い方法）
function dutyPayLabel(t) {
  const cash = (t.charge_cash || 0) > 0;
  const unc = (t.charge_uncollected || 0) > 0;
  if (cash && unc) return `現金＋${t.payment || '（未選択）'}`;
  if (unc) return t.payment || '（未選択）';
  return cash ? '現金' : '';
}
// 営業の記録の種類（迎車キャンセル・メーター誤操作）。sales と同じ決まり
const TRIP_OUTCOMES = { cancel_customer: 'お客様都合迎車キャンセル', cancel_crew: '乗務員都合迎車キャンセル', misop: 'メーター誤操作' };
const TRIP_OUTCOME_ICON = { cancel_customer: '🙅', cancel_crew: '🚫', misop: '⚠' };
const TRIP_OUTCOME_SHORT = { cancel_customer: 'キャンセル（お客様都合）', cancel_crew: 'キャンセル（乗務員都合）', misop: 'メーター誤操作' };
const TRIP_MISOP_ITEMS = ['迎車', '時間指定(予約)', '車種指定'];
function tripOutcomeLabel(t, plain) {
  if (!t.outcome) return '';
  const base = `${plain ? '' : `${TRIP_OUTCOME_ICON[t.outcome]} `}${TRIP_OUTCOME_SHORT[t.outcome]}`;
  return t.outcome === 'misop' && t.misop_items && t.misop_items.length ? `${base}：${t.misop_items.join('・')}` : base;
}
// 営業回数のうち、キャンセル・誤操作の内訳（なければ空）
function outcomeBreakdown(s) {
  const parts = [];
  if (s.cancel_customer) parts.push(`お客様都合キャンセル ${s.cancel_customer}`);
  if (s.cancel_crew) parts.push(`乗務員都合キャンセル ${s.cancel_crew}`);
  if (s.misop) parts.push(`メーター誤操作 ${s.misop}`);
  return parts.length ? `うち ${parts.join('・')}` : '';
}
// その日（1回の勤務）の集計を出す部品。nm：金額を入力しないモード（金額の欄は出さず、時間と回数を中心に出す）
function summaryView(s, nm) {
  if (!s) return null;
  const cell = (label, value, cls) => h('div', { class: 'sum-cell' + (cls ? ' ' + cls : '') }, h('span', { class: 'sum-label' }, label), h('span', { class: 'sum-value' }, value));
  const table = (title, rows, valueLabel, key) => (rows.length ? h('div', { class: 'sum-table' }, h('h4', {}, title),
    h('table', {}, h('tbody', {}, rows.map((r) => h('tr', {}, h('th', {}, r.name), h('td', {}, `${r.count}回`), h('td', {}, yen(r[key]))))))) : null);
  return h('div', { class: 'sum' },
    s.unsettled && !nm ? h('p', { class: 'duty-hint' }, `清算の入力がまだの営業が ${s.unsettled}件 あります。金額が集計に入っていません。`) : null,
    nm
      ? h('div', { class: 'sum-grid sum-main' },
        cell('営業回数', `${s.trips}回`, 'big'), cell('拘束時間', dutyDur(s.restraint_minutes)), cell('実働時間', dutyDur(s.working_minutes)))
      : h('div', { class: 'sum-grid sum-main' },
        cell('営業収入', yen(s.revenue), 'big'), cell('売上', yen(s.sales)), cell('営業回数', `${s.trips}回`)),
    outcomeBreakdown(s) ? h('p', { class: 'hint sum-outcome' }, `営業回数 ${s.trips}回の${outcomeBreakdown(s)}（金額なし）`) : null,
    s.misop ? h('p', { class: 'hint sum-outcome' }, `メーター誤操作の内容：迎車 ${s.misop_pickup}回・時間指定(予約) ${s.misop_time}回・車種指定 ${s.misop_car}回`) : null,
    nm
      ? h('div', { class: 'sum-grid' },
        cell('休憩', dutyDur(s.break_minutes)),
        cell('実車時間', dutyDur(s.occupied_minutes) + (s.occupied_rate != null ? `（${s.occupied_rate}%）` : '')),
        cell('走行距離', s.distance != null ? `${s.distance.toLocaleString()}km` : '—'),
        cell('迎車料あり', `${s.pickup_fee}回`), cell('時間指定', `${s.time_designated}回`), cell('車種指定', `${s.car_designated}回`))
      : h('div', { class: 'sum-grid' },
        cell('拘束時間', dutyDur(s.restraint_minutes)), cell('休憩', dutyDur(s.break_minutes)), cell('実働時間', dutyDur(s.working_minutes)),
        cell('実車時間', dutyDur(s.occupied_minutes) + (s.occupied_rate != null ? `（${s.occupied_rate}%）` : '')),
        cell('走行距離', s.distance != null ? `${s.distance.toLocaleString()}km` : '—'),
        cell('キロ営収', s.revenue_per_km != null ? `${s.revenue_per_km.toLocaleString()}円/km` : '—'),
        cell('時間あたり営収', s.revenue_per_hour != null ? `${s.revenue_per_hour.toLocaleString()}円/時` : '—'),
        cell('平均単価', yen(s.average)),
        cell('現収（納金額）', yen(s.cash), 'cash')),
    nm ? null : h('div', { class: 'sum-grid' },
      cell('料金', yen(s.charge_total)), cell('うち未収', yen(s.uncollected_total)),
      cell('運賃', yen(s.fare_total)), cell('指定料他', yen(s.designation_total)), cell('ETC', yen(s.etc_total)), cell('その他', yen(s.other_total)),
      cell('チップ（売上外）', yen(s.tip_total)),
      cell('迎車料あり', `${s.pickup_fee}回`), cell('時間指定', `${s.time_designated}回`), cell('車種指定', `${s.car_designated}回`)),
    nm ? null : table('支払い方法別（料金：現収＝現金・未収＝選んだ方法）', s.by_payment, '金額', 'amount'),
    nm ? null : table('配車の種類別（営業収入）', s.by_dispatch, '営業収入', 'revenue'),
    nm ? null : h('p', { class: 'hint sum-defs' }, `売上＝${s.defs.sales}、営業収入＝${s.defs.revenue}。キロ営収は営業収入÷走行距離（オドメーターを入れたときだけ）。`));
}

// CSV で保存・印刷（PDF）のボタン。押したときに勤務の内容を読み直してから作る
function exportButtons(r) {
  const id = r.duty ? r.duty.id : r.id;
  const get = () => run(() => dutyApi('duty_detail', { params: { id } }));
  return h('div', { class: 'export-row' },
    h('button', { class: 'btn ghost', type: 'button', onclick: async () => { const d = await get(); if (d) downloadDutyCsv(d); } }, '📄 CSVで保存'),
    h('button', { class: 'btn ghost', type: 'button', onclick: async () => { const d = await get(); if (d) printDuty(d); } }, '🖨 印刷・PDF'));
}

const fileDate = (s) => (s || '').slice(0, 10).replace(/-/g, '');

// CSV（Excel で開けるよう、先頭に BOM を付けた UTF-8）
function downloadDutyCsv(d) {
  const x = d.duty;
  const s = d.summary;
  // 「=」「+」「-」「@」で始まる値は、Excel が式として扱わないよう先頭に ' を付ける
  const q = (v) => { let t = v == null ? '' : String(v); if (/^[=+\-@]/.test(t)) t = `'${t}`; return `"${t.replace(/"/g, '""')}"`; };
  const rows = [
    ['営収メモ', d.crew_name], ['勤務日', x.work_date], ['天気', x.weather || ''], ['出庫', x.started_at], ['帰庫', x.ended_at || ''],
    ['出庫時オドメーター(km)', x.odo_start ?? ''], ['帰庫時オドメーター(km)', x.odo_end ?? ''], [],
    ['番号', '営業開始', '営業終了', '記録の種類', '誤操作の内容', '乗車地', '降車地', '配車の種類', '迎車料', '時間指定', '車種指定', '料金(現収)', '料金(未収)', '未収の支払い方法', '料金合計', '運賃', '指定料他', 'ETC', 'その他', 'チップ', '天気', 'メモ・コメント'],
    ...d.trips.filter((t) => !t.open).map((t, i) => [i + 1, t.started_at, t.ended_at, t.outcome ? TRIP_OUTCOMES[t.outcome] : '通常の営業', (t.misop_items || []).join('・'), t.start_address, t.end_address, t.dispatch_type,
      t.pickup_fee ? 'あり' : '', t.time_designated ? 'あり' : '', t.car_designated ? 'あり' : '', t.charge_cash ?? '', t.charge_uncollected ?? '', t.charge_uncollected ? t.payment : '', t.outcome ? '' : t.total, t.fare ?? '', t.designation_fee ?? '', t.etc_fee ?? '', t.other_fee ?? '', t.tip ?? '', t.weather || '', t.memo]),
    [],
    ['集計'], ['営業回数', s.trips], ['うち清算した営業', s.paid_trips], ['うちお客様都合迎車キャンセル', s.cancel_customer], ['うち乗務員都合迎車キャンセル', s.cancel_crew], ['うちメーター誤操作', s.misop],
    ['誤操作：迎車', s.misop_pickup], ['誤操作：時間指定(予約)', s.misop_time], ['誤操作：車種指定', s.misop_car], ['売上', s.sales], ['営業収入', s.revenue], ['運賃', s.fare_total], ['指定料他', s.designation_total], ['ETC', s.etc_total], ['その他', s.other_total],
    ['拘束時間(分)', s.restraint_minutes], ['休憩(分)', s.break_minutes], ['実働時間(分)', s.working_minutes], ['実車時間(分)', s.occupied_minutes], ['実車率(%)', s.occupied_rate ?? ''],
    ['走行距離(km)', s.distance ?? ''], ['キロ営収(円/km)', s.revenue_per_km ?? ''], ['時間あたり営収(円/時)', s.revenue_per_hour ?? ''], ['平均単価', s.average ?? ''], ['料金合計', s.charge_total], ['現収（納金額）', s.cash], ['未収', s.uncollected_total], ['チップ合計（売上・営業収入に含まない）', s.tip_total],
    ...s.by_payment.map((p) => [`支払い方法：${p.name}`, p.count, p.amount]),
    ...s.by_dispatch.map((p) => [`配車の種類：${p.name}`, p.count, p.revenue]),
    ['売上の定義', s.defs.sales], ['営業収入の定義', s.defs.revenue],
  ];
  const csv = '﻿' + rows.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n';
  const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: `営収メモ_${fileDate(x.work_date)}.csv` });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast('CSVを保存しました');
}

// 月の CSV（勤務ごとに1行と、月の合計・目標）
function downloadMonthCsv(m) {
  const q = (v) => { let t = v == null ? '' : String(v); if (/^[=+\-@]/.test(t)) t = `'${t}`; return `"${t.replace(/"/g, '""')}"`; };
  const t = m.totals;
  const g = m.goal;
  const rows = [
    ['営収メモ（月の集計）', `${m.ym}分`], ['期間', `${m.period_from}〜${m.period_to}`], [],
    ['勤務日', '天気', '出庫', '帰庫', '拘束時間(分)', '休憩(分)', '実働時間(分)', '営業回数', 'うちお客様都合キャンセル', 'うち乗務員都合キャンセル', 'うちメーター誤操作', '売上', '営業収入', '現収（納金額）', 'チップ', '走行距離(km)', '清算がまだの営業'],
    ...m.duties.map((x) => [x.work_date, x.weather || '', x.started_at, x.ended_at || '勤務中', x.restraint_minutes, x.break_minutes, x.working_minutes, x.trips, x.cancel_customer || '', x.cancel_crew || '', x.misop || '', x.sales, x.revenue, x.cash, x.tip || '', x.distance ?? '', x.unsettled || '']),
    [],
    ['合計'], ['出番数', t.shifts], ['営業回数', t.trips], ['うちお客様都合迎車キャンセル', t.cancel_customer || 0], ['うち乗務員都合迎車キャンセル', t.cancel_crew || 0], ['うちメーター誤操作', t.misop || 0], ['売上', t.sales], ['営業収入', t.revenue], ['現収（納金額）', t.cash], ['チップ合計（売上・営業収入に含まない）', t.tips],
    ['実働時間(分)', t.working_minutes], ['走行距離(km)', t.distance || ''], ['キロ営収(円/km)', t.revenue_per_km ?? ''],
    ['時間あたり営収(円/時)', t.revenue_per_hour ?? ''], ['1出番あたり営収', t.revenue_per_shift ?? ''], ['前月の営業収入', t.prev_revenue],
    ['営業収入の目標', g.revenue_goal ?? ''], ['出番の予定数', g.planned_shifts ?? ''], ['達成率(%)', g.rate ?? ''],
    ['売上の定義', m.defs.sales], ['営業収入の定義', m.defs.revenue],
  ];
  const csv = '﻿' + rows.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n';
  const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: `営収メモ_${m.ym.replace('-', '')}.csv` });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast('CSVを保存しました');
}

// A4・1枚の印刷（印刷の画面で「PDFに保存」を選べば PDF になる）
function printDuty(d) {
  const x = d.duty;
  const s = d.summary;
  const trips = d.trips.filter((t) => !t.open);
  const short = (a) => (a || '').replace(/^(東京都|北海道|(?:京都|大阪)府|.{2,3}県)/, '').replace(/^.+?市(?=.+?区)/, '');
  const kv = (k, v) => h('div', {}, h('span', {}, k), h('b', {}, v));
  const page = h('section', { class: 'duty-print' + (trips.length > 28 ? ' dense' : '') },
    h('header', {}, h('h1', {}, '営収メモ'), h('div', {}, `${d.crew_name}　${dutyMD(x.started_at)}`)),
    h('div', { class: 'dp-info' },
      kv('出庫', `${dutyMD(x.started_at)} ${dutyHM(x.started_at)}`), kv('帰庫', x.ended_at ? `${dutyMD(x.ended_at)} ${dutyHM(x.ended_at)}` : '—'),
      kv('オドメーター', x.odo_start != null ? `${x.odo_start.toLocaleString()} → ${x.odo_end != null ? x.odo_end.toLocaleString() : '—'} km` : '—'),
      kv('拘束／休憩／実働', `${dutyDur(s.restraint_minutes)}／${dutyDur(s.break_minutes)}／${dutyDur(s.working_minutes)}`),
      kv('天気', x.weather || '—')),
    h('div', { class: 'dp-sum' },
      kv('営業収入', yen(s.revenue)), kv('売上', yen(s.sales)), kv('営業回数', `${s.trips}回` + (s.paid_trips < s.trips ? `（キャンセル${s.cancel_customer + s.cancel_crew}・誤操作${s.misop}）` : '')), kv('走行距離', s.distance != null ? `${s.distance}km` : '—'),
      kv('キロ営収', s.revenue_per_km != null ? `${s.revenue_per_km}円/km` : '—'), kv('時間あたり', s.revenue_per_hour != null ? `${s.revenue_per_hour.toLocaleString()}円/時` : '—'),
      kv('平均単価', yen(s.average)), kv('実車率', s.occupied_rate != null ? `${s.occupied_rate}%` : '—'), kv('料金合計', yen(s.charge_total)), kv('現収（納金額）', yen(s.cash)), kv('未収', yen(s.uncollected_total)), kv('チップ合計', yen(s.tip_total)),
      kv('支払い方法別', s.by_payment.map((p) => `${p.name} ${p.count}回 ${yen(p.amount)}`).join('　') || '—')),
    h('table', { class: 'dp-trips' },
      h('thead', {}, h('tr', {}, ['#', '時刻', '乗車地 → 降車地', '種類', '指定', '料金', '運賃', '指定料他', 'ETC', 'その他', '支払', 'メモ'].map((c) => h('th', {}, c)))),
      h('tbody', {}, trips.map((t, i) => h('tr', {},
        h('td', {}, i + 1), h('td', {}, `${dutyHM(t.started_at)}-${dutyHM(t.ended_at)}`),
        h('td', {}, [short(t.start_address), short(t.end_address)].filter(Boolean).join(' → ')), h('td', {}, t.dispatch_type),
        h('td', {}, [t.pickup_fee ? '迎' : '', t.time_designated ? '時' : '', t.car_designated ? '車' : ''].join('')),
        // キャンセル・誤操作は、金額の6列をまとめて種類を書く
        ...(t.outcome ? [h('td', { class: 'dp-outcome', colspan: 6 }, tripOutcomeLabel(t, true))] : [
          h('td', { class: 'num' }, t.charge_cash != null || t.charge_uncollected != null ? t.total.toLocaleString() : ''),
          h('td', { class: 'num' }, t.fare != null ? t.fare.toLocaleString() : ''), h('td', { class: 'num' }, t.designation_fee ? t.designation_fee.toLocaleString() : ''),
          h('td', { class: 'num' }, t.etc_fee ? t.etc_fee.toLocaleString() : ''),
          h('td', { class: 'num' }, t.other_fee ? t.other_fee.toLocaleString() : ''), h('td', {}, dutyPayLabel(t))]),
        h('td', {}, t.memo))))),
    // チップは表の列を増やさず、欄外にその日の合計を出す
    h('p', { class: 'dp-tip' }, `チップ合計：${yen(s.tip_total)}（売上・営業収入には含みません）`),
    h('footer', {}, `売上＝${s.defs.sales}　営業収入＝${s.defs.revenue}　指定：迎＝迎車料あり・時＝時間指定・車＝車種指定`));
  printNodes([page], { name: `営収メモ_${fileDate(x.work_date)}` });
}

// ---- 乗務記録：営業・目標を「スマホに保存」する設定（乗務員ごと） ----
// 営業（乗車地・降車地・金額・メモ）と月の目標を、この端末の IndexedDB にだけ置き、サーバーには送らない。
// 勤務（出庫・帰庫・休憩・オドメーター）は、帰庫前の通知のためサーバーに置く。
// 集計（その日・月）は、サーバーの勤務とスマホの営業を合わせて、この端末で計算する（サーバーの summary.php と同じ計算）。
const DUTY_WEATHER_LIST = ['晴れ', 'くもり', '雨', '雪'];
const DUTY_WEATHER_ICON = { 晴れ: '☀️', くもり: '☁️', 雨: '☔', 雪: '⛄' };
const dutyIsLocal = () => !!(state.session && state.session.nippou_storage === 'local');
const dutyLocal = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('この端末では、スマホへの保存が使えません')); return; }
    const r = indexedDB.open('cablink-duty', 2);
    r.onupgradeneeded = () => {
      const db = r.result;
      // v1 から上げたときは、すでにあるストア（trips・goals）は作り直さない（営業・目標の記録を壊さない）
      if (!db.objectStoreNames.contains('trips')) db.createObjectStore('trips', { keyPath: 'id', autoIncrement: true }).createIndex('user', 'user_id');
      if (!db.objectStoreNames.contains('goals')) db.createObjectStore('goals', { keyPath: 'key' }).createIndex('user', 'user_id');
      // v2：メモ（memos＝管理情報、memo_audio＝音声の本体。uid で結び付ける）。メモは保存設定にかかわらず、この端末の中だけに置く
      if (!db.objectStoreNames.contains('memos')) db.createObjectStore('memos', { keyPath: 'id', autoIncrement: true }).createIndex('user', 'user_id');
      if (!db.objectStoreNames.contains('memo_audio')) db.createObjectStore('memo_audio', { keyPath: 'uid' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => { dbp = null; reject(new Error('スマホの保存場所を開けませんでした')); };
  }));
  const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error || new Error('スマホに保存できませんでした')); });
  // 書き込みは、トランザクションが終わってから「保存できた」とする
  const write = async (stores, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, 'readwrite');
      let out;
      fn(t, (v) => { out = v; });
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error || new Error('スマホに保存できませんでした'));
      t.onabort = () => reject(t.error || new Error('スマホに保存できませんでした（空き容量を確認してください）'));
    });
  };
  const money = (v) => (v == null || v === '' ? null : Number(v));
  // 前の形（運賃＋支払い方法）で保存した営業は、料金＝運賃＋指定料他＋ETC＋その他、現金なら現収・ほかは未収として読む
  const legacy = (t) => {
    if (t.charge_cash !== undefined || t.charge_uncollected !== undefined) return t;
    const any = [t.fare, t.designation_fee, t.etc_fee, t.other_fee].some((v) => v != null && v !== '');
    if (!any) return { ...t, charge_cash: null, charge_uncollected: null };
    const sum = ['fare', 'designation_fee', 'etc_fee', 'other_fee'].reduce((s, k) => s + (Number(t[k]) || 0), 0);
    return t.payment === '現金' ? { ...t, charge_cash: sum, charge_uncollected: null, payment: '' } : { ...t, charge_cash: null, charge_uncollected: sum };
  };
  // 読み出した営業を、サーバーの trip_row() と同じ形にそろえる
  const norm = (t0) => { const t = legacy(t0); return {
    ...t,
    charge_cash: money(t.charge_cash), charge_uncollected: money(t.charge_uncollected),
    fare: money(t.fare), designation_fee: money(t.designation_fee), etc_fee: money(t.etc_fee), other_fee: money(t.other_fee), tip: money(t.tip),
    total: (Number(t.charge_cash) || 0) + (Number(t.charge_uncollected) || 0),
    outcome: t.outcome || '', misop_items: t.outcome === 'misop' && Array.isArray(t.misop_items) ? t.misop_items : [],
    open: !t.ended_at,
  }; };
  const byStart = (a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : a.id - b.id);
  // ---- メモの読み出し形（sales の memoRow と同じ。音声の本体は持たず、あるかどうかだけを付ける） ----
  const memoNorm = (m, audioUids) => {
    const type = m.type === 'voice' ? 'voice' : 'text';
    return {
      ...m, type,
      body: m.body || '', duration_sec: type === 'voice' && m.duration_sec != null ? Number(m.duration_sec) : null,
      mime: type === 'voice' ? (m.mime || '') : '', size: type === 'voice' && m.size != null ? Number(m.size) : null,
      trip_id: m.trip_id ?? null,
      // 音声メモなのに本体がない（バックアップから戻した）ときは true。再生・ファイル保存はできない
      audio_missing: type === 'voice' ? !(audioUids && audioUids.has(m.uid)) : false,
    };
  };
  const memoRowsOf = async (uid) => { const db = await open(); return req(db.transaction('memos').objectStore('memos').index('user').getAll(uid)); };
  const audioUidSetOf = async (uid) => { const db = await open(); const all = await req(db.transaction('memo_audio').objectStore('memo_audio').getAll()); return new Set(all.filter((a) => a.user_id === uid).map((a) => a.uid)); };
  const clean = (uid, t) => {
    const x = { ...t, user_id: uid };
    delete x.id; delete x.total; delete x.open;
    return x;
  };
  return {
    async trips(uid) { const db = await open(); return (await req(db.transaction('trips').objectStore('trips').index('user').getAll(uid))).map(norm).sort(byStart); },
    async trip(uid, id) { const db = await open(); const t = await req(db.transaction('trips').objectStore('trips').get(Number(id))); if (!t || t.user_id !== uid) throw new Error('営業の記録が見つかりません'); return norm(t); },
    putTrip: (uid, t) => write(['trips'], (tx, done) => { const x = clean(uid, t); if (t.id) x.id = Number(t.id); tx.objectStore('trips').put(x).onsuccess = (e) => done(e.target.result); }),
    deleteTrip: (uid, id) => write(['trips'], (tx) => { const s = tx.objectStore('trips'); s.get(Number(id)).onsuccess = (e) => { if (e.target.result && e.target.result.user_id === uid) s.delete(Number(id)); }; }),
    // 勤務を消したときは、その勤務の営業を勤務から外す（サーバーの duty_delete と同じ）
    detach: (uid, dutyId) => write(['trips'], (tx) => {
      const s = tx.objectStore('trips');
      s.index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => { const c = e.target.result; if (!c) return; if (c.value.duty_id === dutyId) c.update({ ...c.value, duty_id: null }); c.continue(); };
    }),
    // 乗務記録の削除（日ごと・月分ごと）：消した勤務の営業と、範囲の中の勤務に入っていない営業（実車中は残す）と、月分の目標
    purgeRange: (uid, dutyIds, from, to, ym) => write(['trips', 'goals', 'memos', 'memo_audio'], (tx, done) => {
      const ids = new Set(dutyIds);
      const end = `${to} 23:59:59`;
      let n = 0;
      tx.objectStore('trips').index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => {
        const c = e.target.result;
        if (!c) { done(n); return; }
        const t = c.value;
        // from が null（1回の勤務だけ消すとき）は、勤務に入っていない営業は消さない
        const inRange = from != null && t.duty_id == null && t.ended_at && t.started_at >= `${from} 00:00:00` && t.started_at <= end;
        if ((t.duty_id != null && ids.has(t.duty_id)) || inRange) { c.delete(); n++; }
        c.continue();
      };
      if (ym) tx.objectStore('goals').delete(`${uid}:${ym}`);
      // 消した勤務のメモと音声も一緒に消す
      tx.objectStore('memos').index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => {
        const c = e.target.result;
        if (!c) return;
        if (c.value.duty_id != null && ids.has(c.value.duty_id)) { if (c.value.uid) tx.objectStore('memo_audio').delete(c.value.uid); c.delete(); }
        c.continue();
      };
    }),
    // 勤務の営業に天気を入れる（onlyEmpty：まだ天気がない営業だけ）
    setWeather: (uid, dutyId, weather, onlyEmpty) => write(['trips'], (tx) => {
      tx.objectStore('trips').index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => {
        const c = e.target.result; if (!c) return;
        if (c.value.duty_id === dutyId && (!onlyEmpty || !c.value.weather)) c.update({ ...c.value, weather });
        c.continue();
      };
    }),
    async goals(uid) { const db = await open(); return req(db.transaction('goals').objectStore('goals').index('user').getAll(uid)); },
    async goal(uid, ym) { const db = await open(); return (await req(db.transaction('goals').objectStore('goals').get(`${uid}:${ym}`))) || null; },
    putGoal: (uid, ym, revenueGoal, planned) => write(['goals'], (tx) => {
      const s = tx.objectStore('goals');
      if (revenueGoal == null && planned == null) s.delete(`${uid}:${ym}`);
      else s.put({ key: `${uid}:${ym}`, user_id: uid, ym, revenue_goal: revenueGoal, planned_shifts: planned });
    }),
    // この乗務員のスマホの営業・目標を、渡したものでまるごと置き換える（切り替え・バックアップから戻す）
    replaceAll: (uid, trips, goals, memosOpt) => write(['trips', 'goals', 'memos', 'memo_audio'], (tx, done) => {
      const ts = tx.objectStore('trips');
      const gs = tx.objectStore('goals');
      let n = 0;
      ts.index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => {
        const c = e.target.result;
        if (c) { c.delete(); c.continue(); return; }
        (trips || []).forEach((t) => { ts.add(clean(uid, t)); n++; });
        done(n);
      };
      gs.index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => {
        const c = e.target.result;
        if (c) { c.delete(); c.continue(); return; }
        (goals || []).forEach((g) => { if (g && g.ym && (g.revenue_goal != null || g.planned_shifts != null)) gs.put({ key: `${uid}:${g.ym}`, user_id: uid, ym: g.ym, revenue_goal: g.revenue_goal ?? null, planned_shifts: g.planned_shifts ?? null }); });
      };
      // メモは、バックアップから戻すときだけ置き換える（memosOpt が配列のとき）。保存場所の切り替えではメモに触らない
      // （メモは保存設定にかかわらず端末の中だけにあり、勤務はサーバーにあるため、切り替えで消す理由がない）
      if (Array.isArray(memosOpt)) {
        const ms = tx.objectStore('memos');
        const as = tx.objectStore('memo_audio');
        ms.index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => {
          const c = e.target.result;
          if (c) { if (c.value.uid) as.delete(c.value.uid); c.delete(); c.continue(); return; }
          memosOpt.forEach((m) => { if (m && m.duty_id != null && m.started_at) { const x = { ...m, user_id: uid }; delete x.id; delete x.audio_missing; ms.add(x); } });
        };
      }
    }),
    // 1年より前の営業・目標を消す（サーバーと同じ保存期間）
    purge: (uid, before) => write(['trips', 'goals', 'memos', 'memo_audio'], (tx) => {
      tx.objectStore('trips').index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => { const c = e.target.result; if (!c) return; if (c.value.started_at < before) c.delete(); c.continue(); };
      tx.objectStore('goals').index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => { const c = e.target.result; if (!c) return; if (c.value.ym < before.slice(0, 7)) c.delete(); c.continue(); };
      tx.objectStore('memos').index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => { const c = e.target.result; if (!c) return; if (c.value.started_at < before) { if (c.value.uid) tx.objectStore('memo_audio').delete(c.value.uid); c.delete(); } c.continue(); };
    }),
    // ---- メモ（テキスト・音声）。保存先は保存設定にかかわらず、この端末の IndexedDB だけ（サーバーへは送らない） ----
    async memos(uid, dutyId) {
      const [rows, uids] = await Promise.all([memoRowsOf(uid), audioUidSetOf(uid)]);
      return rows.filter((m) => dutyId == null || m.duty_id === dutyId).map((m) => memoNorm(m, uids)).sort(byStart);
    },
    async memosAll(uid) { return this.memos(uid, null); },
    async memo(uid, id) {
      const db = await open();
      const m = await req(db.transaction('memos').objectStore('memos').get(Number(id)));
      if (!m || m.user_id !== uid) throw new Error('メモが見つかりません');
      return m;
    },
    async memoWithAudio(uid, id) {
      const m = await this.memo(uid, id);
      const db = await open();
      const a = m.uid ? await req(db.transaction('memo_audio').objectStore('memo_audio').get(m.uid)) : null;
      return { memo: memoNorm(m, a ? new Set([m.uid]) : new Set()), blob: a ? a.blob : null, mime: a ? (a.mime || m.mime || '') : (m.mime || '') };
    },
    putMemo: (uid, row, blob) => write(['memos', 'memo_audio'], (tx, done) => {
      const x = { ...row, user_id: uid };
      tx.objectStore('memos').put(x).onsuccess = (e) => done(e.target.result);
      if (blob) tx.objectStore('memo_audio').put({ uid: row.uid, user_id: uid, blob, mime: row.mime || blob.type || '' });
    }),
    updateMemoBody: async (uid, id, body) => {
      const db = await open();
      const m = await req(db.transaction('memos').objectStore('memos').get(Number(id)));
      if (!m || m.user_id !== uid) throw new Error('メモが見つかりません');
      return write(['memos'], (tx) => { tx.objectStore('memos').put({ ...m, body, updated_at: memoNowStr() }); });
    },
    deleteMemo: (uid, id) => write(['memos', 'memo_audio'], (tx) => {
      const s = tx.objectStore('memos');
      s.get(Number(id)).onsuccess = (e) => { const m = e.target.result; if (m && m.user_id === uid) { if (m.uid) tx.objectStore('memo_audio').delete(m.uid); s.delete(Number(id)); } };
    }),
    // 勤務の削除に合わせて、その勤務のメモと音声を消す（勤務単位で完結させる）
    deleteMemosForDuties: (uid, dutyIds) => write(['memos', 'memo_audio'], (tx) => {
      const ids = new Set((dutyIds || []).map(Number));
      if (!ids.size) return;
      tx.objectStore('memos').index('user').openCursor(IDBKeyRange.only(uid)).onsuccess = (e) => {
        const c = e.target.result;
        if (!c) return;
        if (c.value.duty_id != null && ids.has(Number(c.value.duty_id))) { if (c.value.uid) tx.objectStore('memo_audio').delete(c.value.uid); c.delete(); }
        c.continue();
      };
    }),
  };
})();

// サーバーの summary.php と同じ計算（スマホに保存する設定のときに、この端末で集計する）
function dutyCalcAmounts(t, defs) {
  const fare = (t.fare || 0) + (t.designation_fee || 0);
  const etc = t.etc_fee || 0;
  const other = t.other_fee || 0;
  const sales = fare + (defs.sales_etc ? etc : 0) + (defs.sales_other ? other : 0);
  let revenue = fare + (defs.revenue_etc ? etc : 0) + (defs.revenue_other ? other : 0);
  if (defs.revenue_tax === 'excl') revenue = Math.floor(revenue / 1.1);
  return { sales, revenue };
}
function dutyDefsLabel(defs) {
  const parts = (etc, other) => '運賃＋指定料他' + (etc ? '＋ETC' : '') + (other ? '＋その他' : '');
  return { sales: parts(defs.sales_etc, defs.sales_other), revenue: parts(defs.revenue_etc, defs.revenue_other) + (defs.revenue_tax === 'excl' ? '（税抜）' : '（税込）') };
}
const dutyMinutes = (a, b) => (a && b ? Math.max(0, Math.round((dutyDate(b).getTime() - dutyDate(a).getTime()) / 60000)) : 0);
function dutySummaryLocal(duty, trips, defs) {
  const done = trips.filter((t) => !t.open);
  // キャンセル・メーター誤操作は営業回数に1件として数えるが、金額・実車時間・平均単価には入れない
  const paid = done.filter((t) => !t.outcome);
  const x = { cancel_customer: 0, cancel_crew: 0, misop: 0, misop_pickup: 0, misop_time: 0, misop_car: 0 };
  for (const t of done) {
    if (!t.outcome || !(t.outcome in x)) continue;
    x[t.outcome]++;
    if (t.outcome === 'misop') {
      const items = t.misop_items || [];
      if (items.includes('迎車')) x.misop_pickup++;
      if (items.includes('時間指定(予約)')) x.misop_time++;
      if (items.includes('車種指定')) x.misop_car++;
    }
  }
  let sales = 0; let revenue = 0; let occupied = 0;
  const byPayment = new Map(); const byDispatch = new Map();
  const c = { pickup_fee: 0, time_designated: 0, car_designated: 0, unsettled: 0, fare: 0, designation: 0, etc: 0, other: 0, tip: 0, cash: 0, uncollected: 0 };
  for (const t of paid) {
    const a = dutyCalcAmounts(t, defs);
    sales += a.sales; revenue += a.revenue;
    occupied += dutyMinutes(t.started_at, t.ended_at);
    c.fare += t.fare || 0; c.designation += t.designation_fee || 0; c.etc += t.etc_fee || 0; c.other += t.other_fee || 0; c.tip += t.tip || 0;
    // 支払い方法別は、料金を 現収＝現金・未収＝選んだ支払い方法 に分けて数える
    const cash = t.charge_cash || 0;
    const unc = t.charge_uncollected || 0;
    c.cash += cash; c.uncollected += unc;
    if (cash > 0) { const p = byPayment.get('現金') || { name: '現金', count: 0, amount: 0 }; p.count++; p.amount += cash; byPayment.set('現金', p); }
    if (unc > 0) { const pay = t.payment || '（未選択）'; const p = byPayment.get(pay) || { name: pay, count: 0, amount: 0 }; p.count++; p.amount += unc; byPayment.set(pay, p); }
    const kind = t.dispatch_type || '（未選択）';
    const k = byDispatch.get(kind) || { name: kind, count: 0, revenue: 0 }; k.count++; k.revenue += a.revenue; byDispatch.set(kind, k);
    ['pickup_fee', 'time_designated', 'car_designated'].forEach((key) => { if (t[key]) c[key]++; });
    if (!t.settled) c.unsettled++;
  }
  const working = Math.max(0, (duty.worked_minutes || 0) - (duty.break_minutes || 0));
  const n = done.length;
  const km = duty.distance ?? null;
  return {
    defs: dutyDefsLabel(defs), restraint_minutes: duty.worked_minutes || 0, break_minutes: duty.break_minutes || 0, working_minutes: working,
    trips: n, paid_trips: paid.length,
    cancel_customer: x.cancel_customer, cancel_crew: x.cancel_crew, misop: x.misop,
    misop_pickup: x.misop_pickup, misop_time: x.misop_time, misop_car: x.misop_car,
    sales, revenue, charge_total: c.cash + c.uncollected, uncollected_total: c.uncollected,
    fare_total: c.fare, designation_total: c.designation, etc_total: c.etc, other_total: c.other, distance: km,
    revenue_per_km: km ? Math.round(revenue / km) : null,
    revenue_per_hour: working > 0 ? Math.round(revenue / (working / 60)) : null,
    average: paid.length ? Math.round(revenue / paid.length) : null,
    occupied_minutes: occupied,
    occupied_rate: working > 0 ? Math.round(Math.min(1, occupied / working) * 1000) / 10 : null,
    cash: c.cash,
    by_payment: [...byPayment.values()], by_dispatch: [...byDispatch.values()],
    pickup_fee: c.pickup_fee, time_designated: c.time_designated, car_designated: c.car_designated, unsettled: c.unsettled,
    tip_total: c.tip,
  };
}
// 月の集計（サーバーが返した、その月分の勤務の一覧 m.duties と、スマホの営業から）
function dutyMonthLocal(m, trips, defs) {
  const byDuty = new Map();
  trips.forEach((t) => { if (t.duty_id != null) { if (!byDuty.has(t.duty_id)) byDuty.set(t.duty_id, []); byDuty.get(t.duty_id).push(t); } });
  const tot = { shifts: 0, trips: 0, sales: 0, revenue: 0, distance: 0, working_minutes: 0, cash: 0, unsettled: 0, tips: 0, cancel_customer: 0, cancel_crew: 0, misop: 0 };
  let kmRevenue = 0;
  const days = new Map();
  const list = m.duties.map((x) => {
    const s = dutySummaryLocal({ worked_minutes: x.restraint_minutes, break_minutes: x.break_minutes, distance: x.distance }, byDuty.get(x.id) || [], defs);
    tot.shifts++;
    ['trips', 'sales', 'revenue', 'working_minutes', 'cash', 'unsettled', 'cancel_customer', 'cancel_crew', 'misop'].forEach((k) => { tot[k] += s[k]; });
    tot.tips += s.tip_total;
    if (x.distance) { tot.distance += x.distance; kmRevenue += s.revenue; }
    const d = days.get(x.work_date) || { date: x.work_date, revenue: 0, sales: 0, trips: 0, duty_ids: [] };
    d.revenue += s.revenue; d.sales += s.sales; d.trips += s.trips; d.duty_ids.push(x.id);
    days.set(x.work_date, d);
    return { ...x, trips: s.trips, sales: s.sales, revenue: s.revenue, cash: s.cash, unsettled: s.unsettled, tip: s.tip_total, cancel_customer: s.cancel_customer, cancel_crew: s.cancel_crew, misop: s.misop };
  });
  return {
    days: [...days.values()], duties: list,
    totals: {
      ...tot,
      revenue_per_km: tot.distance ? Math.round(kmRevenue / tot.distance) : null,
      revenue_per_hour: tot.working_minutes > 0 ? Math.round(tot.revenue / (tot.working_minutes / 60)) : null,
      revenue_per_shift: tot.shifts ? Math.round(tot.revenue / tot.shifts) : null,
    },
  };
}

// 運賃＝料金（現収＋未収）−指定料他−ETC−その他。全部空なら null。内訳が料金より大きいときは入力のまちがい
function dutyFareOf(cash, unc, desig, etc, other) {
  if ([cash, unc, desig, etc, other].every((v) => v == null)) return null;
  const fare = (cash || 0) + (unc || 0) - (desig || 0) - (etc || 0) - (other || 0);
  if (fare < 0) throw new Error('内訳（指定料他・ETC・その他）の合計が、料金より大きくなっています。料金を確かめてください');
  return fare;
}
// 入力のチェック（サーバーの trip_save と同じ決まり）
function dutyLocalMoney(v, label) {
  const s = String(v ?? '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[^0-9]/g, '');
  if (s === '') return null;
  if (s.length > 7 || Number(s) > 9999999) throw new Error(`${label}が大きすぎます`);
  return Number(s);
}
function dutyLocalDatetime(v, label) {
  const s = String(v || '').trim().replace('T', ' ').slice(0, 16);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s) || Number.isNaN(dutyDate(s + ':00').getTime())) throw new Error(`${label}の日時が正しくありません`);
  return s + ':00';
}

// ---- メモ（テキスト・音声）の操作。メモは保存設定（サーバー／local）にかかわらず端末内 IndexedDB のみで扱い、サーバーへは送らない ----
// メモは勤務（サーバー側の数値ID）に紐づける。営業への紐づけは任意項目（trip_id＋trip_storage）で、
// サーバー保存時は数値 trip id・local 保存時はローカル id と系統が違うため、表示・削除は勤務単位で完結させる。
const MEMO_TEXT_MAX = 2000;
const MEMO_VOICE_MAX_SEC = 180;
const memoNowStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad2d(d.getMonth() + 1)}-${pad2d(d.getDate())} ${pad2d(d.getHours())}:${pad2d(d.getMinutes())}:${pad2d(d.getSeconds())}`; };
const memoNewUid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
function memoParseDatetime(v) {
  const s = String(v || '').trim().replace('T', ' ').slice(0, 19);
  const full = s.length === 16 ? `${s}:00` : s;
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(full)) throw new Error('メモの日時が正しくありません');
  const d = dutyDate(full);
  if (Number.isNaN(d.getTime())) throw new Error('メモの日時が正しくありません');
  return full;
}
async function dutyMemoApi(action, opts = {}) {
  const uid = state.session.user.id;
  const body = opts.body || {};
  const params = opts.params || {};
  const withStatus = async (extra = {}) => ({ ...extra, ...(await dutyApi('duty_status')) });
  switch (action) {
    case 'memo_add': {
      const st = await api('duty_status');
      if (!st.open) throw new Error('出庫していません');
      const type = body.type === 'voice' ? 'voice' : 'text';
      const started = memoParseDatetime(body.started_at || memoNowStr());
      // 営業への紐づけ（任意）：実車中なら今の営業。local 保存時は端末内の営業 id、サーバー保存時はサーバーの trip id
      let tripId = null; let tripStorage = null;
      if (dutyIsLocal()) {
        const openLocal = (await dutyLocal.trips(uid)).filter((x) => x.open).pop();
        if (openLocal) { tripId = openLocal.id; tripStorage = 'local'; }
      } else if (st.trip) { tripId = st.trip.id; tripStorage = 'server'; }
      const now = memoNowStr();
      const base = { uid: memoNewUid(), duty_id: st.open.id, trip_id: tripId, trip_storage: tripStorage, type, started_at: started, created_at: now, updated_at: now };
      if (type === 'text') {
        const text = String(body.body ?? '').trim();
        if (!text) throw new Error('メモを入れてください');
        if (text.length > MEMO_TEXT_MAX) throw new Error(`メモは${MEMO_TEXT_MAX}文字以内にしてください`);
        const id = await dutyLocal.putMemo(uid, { ...base, body: text, duration_sec: null, mime: '', size: null }, null);
        const saved = (await dutyLocal.memos(uid, st.open.id)).find((m) => m.id === id) || null;
        return withStatus({ memo: saved });
      }
      const blob = body.blob;
      if (!blob || typeof blob.size !== 'number') throw new Error('音声を録音できませんでした');
      const mime = String(body.mime || blob.type || '').slice(0, 80);
      const dur = Number(body.duration_sec);
      const row = { ...base, body: '', mime, duration_sec: Number.isFinite(dur) ? Math.min(MEMO_VOICE_MAX_SEC, Math.max(0, Math.round(dur))) : null, size: blob.size };
      const id = await dutyLocal.putMemo(uid, row, blob);
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      const saved = (await dutyLocal.memos(uid, st.open.id)).find((m) => m.id === id) || null;
      return withStatus({ memo: saved });
    }
    case 'memo_list': {
      const dutyId = params.duty_id != null ? Number(params.duty_id) : (body.duty_id != null ? Number(body.duty_id) : null);
      return { memos: await dutyLocal.memos(uid, dutyId) };
    }
    case 'memo_update': {
      const m = await dutyLocal.memo(uid, body.id);
      if (m.type === 'voice') throw new Error('音声メモは直せません');
      const text = String(body.body ?? '').trim();
      if (!text) throw new Error('メモを入れてください');
      if (text.length > MEMO_TEXT_MAX) throw new Error(`メモは${MEMO_TEXT_MAX}文字以内にしてください`);
      await dutyLocal.updateMemoBody(uid, body.id, text);
      return withStatus({});
    }
    case 'memo_delete': await dutyLocal.deleteMemo(uid, body.id); return withStatus({});
    case 'memo_audio': return dutyLocal.memoWithAudio(uid, params.id != null ? params.id : body.id);
    default: throw new Error('この操作は使えません');
  }
}

let dutyLocalPurged = 0;
// 乗務記録の画面からの操作。スマホに保存する設定なら、営業・目標をこの端末で扱う（勤務はサーバー）
async function dutyApi(action, opts = {}) {
  // メモは保存設定にかかわらず端末内だけで扱う（サーバーへは送らない）
  if (action.startsWith('memo_')) return dutyMemoApi(action, opts);
  if (!dutyIsLocal()) {
    let r;
    try { r = await api(action, opts); } catch (e) {
      // 別の端末で「スマホに保存」に切り替えていたとき
      if (e.status === 409 && state.session) state.session.nippou_storage = 'local';
      throw e;
    }
    // サーバー保存でも、メモは端末内にあるので、勤務に合わせて付け足す／勤務の削除に合わせて消す
    const uid0 = state.session.user.id;
    const body0 = opts.body || {};
    if (r && r.open) {
      r.memos = await dutyLocal.memos(uid0, r.open.id).catch(() => []);
    }
    if (action === 'duty_detail' && r && r.duty) r.memos = await dutyLocal.memos(uid0, r.duty.id).catch(() => []);
    if (action === 'duty_purge' && r && r.purged && Array.isArray(r.purged.duty_ids)) await dutyLocal.deleteMemosForDuties(uid0, r.purged.duty_ids).catch(() => {});
    if (action === 'duty_start' && r && r.purged && Array.isArray(r.purged.duty_ids)) await dutyLocal.deleteMemosForDuties(uid0, r.purged.duty_ids).catch(() => {});
    if (action === 'duty_delete') await dutyLocal.deleteMemosForDuties(uid0, [Number(body0.id)]).catch(() => {});
    return r;
  }
  const uid = state.session.user.id;
  const body = opts.body || {};
  const status = () => api('duty_status');
  // 住所と、あとで集計に使うエリアを調べるときだけ、位置をサーバーへ送る（サーバーには残さない）
  const geo = async (b) => (b.lat != null ? ((await api('trip_geocode', { body: { lat: b.lat, lng: b.lng } }).catch(() => null)) || {}) : {});
  const dowHour = (at) => { const d = dutyDate(at); return [d.getDay(), d.getHours()]; };
  if (dutyLocalPurged !== uid) {
    dutyLocalPurged = uid;
    const before = new Date(Date.now() - 365 * 86400000);
    dutyLocal.purge(uid, `${before.getFullYear()}-${pad2d(before.getMonth() + 1)}-${pad2d(before.getDate())} 00:00:00`).catch(() => {});
  }
  // サーバーの返事に、スマホの営業と、それを使った集計を入れる
  const fill = async (s) => {
    if (s.storage === 'server') { state.session.nippou_storage = 'server'; throw new Error('保存場所が「サーバー」に変わっています。画面を開き直してください。'); }
    const all = await dutyLocal.trips(uid);
    const open = all.filter((t) => t.open);
    s.trip = open.length ? open[open.length - 1] : null;
    s.trips = s.open ? all.filter((t) => t.duty_id === s.open.id) : all.filter((t) => t.duty_id == null && t.started_at.slice(0, 10) === s.now.slice(0, 10));
    s.open_summary = s.open ? dutySummaryLocal(s.open, s.trips, s.calc_defs) : null;
    s.memos = s.open ? await dutyLocal.memos(uid, s.open.id).catch(() => []) : [];
    return s;
  };
  const month = async (ym) => {
    const m = await api('duty_month', { params: ym ? { ym } : {} });
    const [y, mo] = m.ym.split('-').map(Number);
    const pd = new Date(y, mo - 2, 1);
    const pm = await api('duty_month', { params: { ym: `${pd.getFullYear()}-${pad2d(pd.getMonth() + 1)}` } });
    const all = await dutyLocal.trips(uid);
    const cur = dutyMonthLocal(m, all, m.calc_defs);
    const prev = dutyMonthLocal(pm, all, m.calc_defs);
    const g = await dutyLocal.goal(uid, m.ym);
    const goal = g && g.revenue_goal != null ? g.revenue_goal : null;
    const planned = g && g.planned_shifts != null ? g.planned_shifts : null;
    const t = cur.totals;
    const remain = goal != null ? Math.max(0, goal - t.revenue) : null;
    const remainShifts = planned != null ? Math.max(0, planned - t.shifts) : null;
    return {
      ...m, days: cur.days, duties: cur.duties,
      totals: { ...t, prev_revenue: prev.totals.revenue },
      goal: {
        revenue_goal: goal, planned_shifts: planned,
        rate: goal ? Math.round((t.revenue / goal) * 1000) / 10 : null,
        remaining: remain, remaining_shifts: remainShifts,
        per_shift_needed: remain != null && remainShifts ? Math.ceil(remain / remainShifts) : null,
      },
    };
  };
  switch (action) {
    case 'duty_status': return fill(await status());
    case 'duty_break': case 'duty_save': case 'duty_alarm_save': return fill(await api(action, { body }));
    case 'duty_start': {
      // 同じ日の前の記録を消して出庫したときは、スマホの営業も消す（続きにしたときは、営業は同じ勤務のまま）
      const r = await api('duty_start', { body });
      if (r.purged) r.purged.trips += await dutyLocal.purgeRange(uid, r.purged.duty_ids, r.purged.from, r.purged.to, null);
      return fill(r);
    }
    case 'duty_delete': await dutyLocal.detach(uid, Number(body.id)); await dutyLocal.deleteMemosForDuties(uid, [Number(body.id)]); return fill(await api(action, { body }));
    case 'duty_end': {
      const r = await api('duty_end', { body });
      // 実車中のままの営業があれば、帰庫の時刻で営業終了にする（サーバーの duty_end と同じ）
      for (const t of (await dutyLocal.trips(uid)).filter((x) => x.open && x.duty_id === r.finished.id)) {
        await dutyLocal.putTrip(uid, { ...t, ended_at: r.finished.ended_at < t.started_at ? t.started_at : r.finished.ended_at });
      }
      const all = await dutyLocal.trips(uid);
      r.finished_summary = dutySummaryLocal(r.finished, all.filter((t) => t.duty_id === r.finished.id), r.calc_defs);
      return fill(r);
    }
    case 'duty_detail': {
      const r = await api('duty_detail', { params: opts.params });
      r.trips = (await dutyLocal.trips(uid)).filter((t) => t.duty_id === r.duty.id);
      r.summary = dutySummaryLocal(r.duty, r.trips, r.calc_defs);
      r.memos = await dutyLocal.memos(uid, r.duty.id).catch(() => []);
      return r;
    }
    case 'duty_month': return month(opts.params && opts.params.ym);
    case 'duty_goal_save': {
      const goal = dutyLocalMoney(body.revenue_goal, '目標の金額');
      const p = String(body.planned_shifts ?? '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[^0-9]/g, '');
      const planned = p === '' ? null : Number(p);
      if (planned != null && (planned < 1 || planned > 31)) throw new Error('出番の予定数は1〜31で入れてください');
      await dutyLocal.putGoal(uid, body.ym, goal, planned);
      return month(body.ym);
    }
    case 'trip_start': {
      const s = await status();
      if ((await dutyLocal.trips(uid)).some((t) => t.open)) throw new Error('営業中です（先に「営業終了」を押してください）');
      // 住所を調べるときだけ、位置をサーバーへ送る（サーバーには残さない）
      const g = await geo(body);
      const [dow, hour] = dowHour(s.now);
      await dutyLocal.putTrip(uid, {
        duty_id: s.open ? s.open.id : null, started_at: s.now, ended_at: null, start_address: g.address || '', end_address: '',
        has_start_location: body.lat != null, has_end_location: false, dispatch_type: '', pickup_fee: false, time_designated: false, car_designated: false,
        charge_cash: null, charge_uncollected: null, fare: null, designation_fee: null, etc_fee: null, other_fee: null, tip: null, payment: '', memo: '', settled: false, outcome: '', misop_items: [], created_at: s.now,
        // あとで「曜日・天気・時間帯・エリアごとの売上」を調べるための項目（スマホの中だけに置く）
        weather: s.open ? s.open.weather : null, start_dow: dow, start_hour: hour,
        start_muni_cd: g.muni_cd || null, start_city: g.city || null, start_town: g.town || null,
        start_lat: body.lat != null ? Math.round(body.lat * 10000) / 10000 : null, start_lng: body.lng != null ? Math.round(body.lng * 10000) / 10000 : null,
      });
      return fill(s);
    }
    case 'trip_end': {
      const s = await status();
      const open = (await dutyLocal.trips(uid)).filter((t) => t.open).pop();
      if (!open) throw new Error('営業中ではありません');
      const g = await geo(body);
      await dutyLocal.putTrip(uid, {
        ...open, ended_at: s.now < open.started_at ? open.started_at : s.now, end_address: g.address || '', has_end_location: body.lat != null,
        end_muni_cd: g.muni_cd || null, end_city: g.city || null, end_town: g.town || null,
        end_lat: body.lat != null ? Math.round(body.lat * 10000) / 10000 : null, end_lng: body.lng != null ? Math.round(body.lng * 10000) / 10000 : null,
      });
      return { ended_trip: await dutyLocal.trip(uid, open.id), ...(await fill(s)) };
    }
    case 'trip_save': {
      const t = await dutyLocal.trip(uid, body.id);
      const started = 'started_at' in body ? (dutyLocalDatetime(body.started_at, '営業開始') || t.started_at) : t.started_at;
      const ended = 'ended_at' in body ? dutyLocalDatetime(body.ended_at, '営業終了') : t.ended_at;
      if (t.ended_at && !ended) throw new Error('営業終了の日時を入れてください');
      if (ended && ended < started) throw new Error('営業終了が営業開始より前になっています');
      const memo = String(body.memo ?? t.memo ?? '').trim();
      if (memo.length > 400) throw new Error('メモは400文字以内にしてください');
      const txt = (k) => String(body[k] ?? t[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const flag = (k) => (k in body ? !!body[k] : !!t[k]);
      const m = (k, label) => (k in body ? dutyLocalMoney(body[k], label) : t[k]);
      const weather = 'weather' in body ? (body.weather || null) : (t.weather ?? null);
      if (weather && !DUTY_WEATHER_LIST.includes(weather)) throw new Error('天気を選び直してください');
      const [dow, hour] = dowHour(started);
      // キャンセル・メーター誤操作：金額・支払い方法・指定は入れず、コメント（メモ）だけを残す（サーバーと同じ決まり）
      const outcome = 'outcome' in body ? String(body.outcome ?? '').trim() : (t.outcome || '');
      if (outcome && !(outcome in TRIP_OUTCOMES)) throw new Error('記録の種類を選び直してください');
      if (outcome) {
        const raw = outcome === 'misop' ? ('misop_items' in body ? body.misop_items : t.misop_items) : [];
        const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
        const misop = TRIP_MISOP_ITEMS.filter((v) => list.map((s) => String(s).trim()).includes(v));
        if (outcome === 'misop' && !misop.length) throw new Error('間違って押したもの（迎車・時間指定(予約)・車種指定）を選んでください');
        await dutyLocal.putTrip(uid, {
          ...t, started_at: started, ended_at: ended, start_address: txt('start_address'), end_address: txt('end_address'),
          outcome, misop_items: misop, payment: '', pickup_fee: false, time_designated: false, car_designated: false,
          charge_cash: null, charge_uncollected: null, fare: null, designation_fee: null, etc_fee: null, other_fee: null, tip: null,
          memo, settled: true, weather, start_dow: dow, start_hour: hour,
        });
        return { saved_trip: await dutyLocal.trip(uid, t.id), ...(await fill(await status())) };
      }
      // 料金（現収・未収）と内訳。運賃＝料金−内訳（サーバーの trip_save・trip_fare_of と同じ決まり）
      const cash = m('charge_cash', '料金（現収）');
      const unc = m('charge_uncollected', '料金（未収）');
      const desig = m('designation_fee', '指定料他');
      const etcFee = m('etc_fee', 'ETC');
      const otherFee = m('other_fee', 'その他の金額');
      const fare = dutyFareOf(cash, unc, desig, etcFee, otherFee);
      let payment = String(body.payment ?? t.payment ?? '').trim();
      if ((unc || 0) > 0) {
        if (!payment || payment === '現金') throw new Error('料金（未収）の支払い方法を選んでください');
      } else payment = '';
      await dutyLocal.putTrip(uid, {
        ...t, started_at: started, ended_at: ended, start_address: txt('start_address'), end_address: txt('end_address'),
        dispatch_type: String(body.dispatch_type ?? t.dispatch_type ?? '').trim(), payment,
        pickup_fee: flag('pickup_fee'), time_designated: flag('time_designated'), car_designated: flag('car_designated'),
        charge_cash: cash, charge_uncollected: unc, fare, designation_fee: desig, etc_fee: etcFee, other_fee: otherFee,
        tip: m('tip', 'チップ'), weather, start_dow: dow, start_hour: hour,
        memo, settled: !!body.settled || !!t.settled, outcome: '', misop_items: [],
      });
      return { saved_trip: await dutyLocal.trip(uid, t.id), ...(await fill(await status())) };
    }
    case 'trip_delete': await dutyLocal.deleteTrip(uid, body.id); return fill(await status());
    case 'duty_purge': {
      const r = await api('duty_purge', { body });
      const p = r.purged;
      p.trips += await dutyLocal.purgeRange(uid, p.duty_ids, p.from, p.to, p.ym);
      return fill(r);
    }
    // 天気（勤務はサーバー）。スマホの営業にも同じように入れる
    case 'duty_weather': {
      const r = await api('duty_weather', { body });
      if (r.open && r.open.weather) await dutyLocal.setWeather(uid, r.open.id, r.open.weather, true);
      return fill(r);
    }
    case 'duty_weather_save': {
      const r = await api('duty_weather_save', { body });
      if (body.apply_trips) await dutyLocal.setWeather(uid, r.weather_duty.id, r.weather_duty.weather, false);
      return fill(r);
    }
    default: return api(action, opts);
  }
}

// ---- 乗務記録の保存場所（メニューから。乗務員が自分で選ぶ） ----
const DUTY_STORAGE_HELP = {
  server: {
    title: 'サーバーに保存',
    good: [
      'スマホを替えた・壊れた・なくした・アプリを入れ直したときも、記録が残ります。',
      'ほかのスマホやパソコンでログインしても、同じ記録を見られます。',
      'バックアップを自分でとる必要はありません。',
    ],
    bad: [
      '営業の記録（乗車地・降車地・金額・メモ）と月の目標が、会社の CabLink のサーバーに保存されます。',
      '運行管理者・オペレーターの画面からは見られない作りですが、サーバーの中には記録があります。',
    ],
  },
  local: {
    title: 'このスマホに保存',
    good: [
      '営業の記録（乗車地・降車地・金額・メモ）と月の目標は、このスマホの中だけに保存します。会社のサーバーには保存しません。',
      '集計（営業収入・キロ営収など）も、このスマホの中で計算します。',
    ],
    bad: [
      'スマホの機種変更・故障・紛失、アプリの削除、ブラウザのデータ（履歴・Cookie・サイトのデータ）の削除をすると、記録が消えます。ときどき「バックアップを保存」をしてください。',
      'ほかのスマホやパソコンからは見られません（このスマホだけ）。',
      '勤務の時刻（出庫・帰庫・休憩）・オドメーター・その日の天気は、帰庫前の通知などのため、サーバーに保存します。',
      '営業開始・営業終了の住所を出すときだけ、位置をサーバーに送って住所を調べます（位置・住所はサーバーに残しません）。',
      'iPhone は、ホーム画面に追加して使ってください（Safari で開いて長い間使わないと、記録が消えることがあります）。',
    ],
  },
};
function dutyStorageHelp(kind) {
  const x = DUTY_STORAGE_HELP[kind];
  openDialog(`「${x.title}」について`, h('div', { class: 'stack storage-help' },
    h('h3', { class: 'good' }, '👍 よいところ'), h('ul', {}, x.good.map((t) => h('li', {}, t))),
    h('h3', { class: 'bad' }, '⚠ 気をつけること'), h('ul', {}, x.bad.map((t) => h('li', {}, t)))),
  (c) => [h('button', { class: 'btn primary', type: 'button', onclick: c }, '閉じる')]);
}

const DUTY_BACKUP_KEY = 'cablink_duty_backup_at';
// ---- 金額を入力しない使い方（時間と位置だけ記録。メニューから。本人の設定） ----
function showDutyNoMoney() {
  const chk = h('input', { type: 'checkbox', checked: !!state.session.nippou_no_money });
  openDialog('営収メモの金額の記録', h('div', { class: 'stack' },
    h('label', { class: 'radio-line' }, chk, h('span', {}, h('b', {}, '金額を入力しない（時間と位置だけ記録）'), h('br'),
      h('small', { class: 'hint' }, 'オンにすると、営業の開始・終了で金額を聞かず、一覧・集計でも金額を出しません。勤務時間・営業回数と、出発地・到着地だけを記録したい人向けです。'))),
    h('p', { class: 'hint' }, '営業終了を押しても清算の入力は出ず、そのまま記録されます。営業の一覧・集計では金額を出さず、勤務時間・営業回数と出発地・到着地を中心に出します。'),
    h('p', { class: 'hint' }, 'この設定は本人のもので、記録した内容はそのまま残ります。オフに戻すと、金額の入力・表示が元に戻ります。帳票・CSVの形式は変わりません（金額の欄は空欄になります）。')), (close) => [
    h('button', { class: 'btn ghost', type: 'button', onclick: close }, '閉じる'),
    h('button', {
      class: 'btn primary', type: 'button',
      onclick: async () => {
        const r = await run(() => api('duty_no_money_save', { body: { no_money: chk.checked } }));
        if (r === undefined) return;
        state.session.nippou_no_money = !!r.no_money;
        close();
        toast(r.no_money ? '金額を入力しない使い方にしました' : '金額を入力する使い方に戻しました');
        if (state.view === 'duty') showView('duty');
      },
    }, '保存'),
  ], 'duty-dialog');
}

function showDutyStorage() {
  const cur = dutyIsLocal() ? 'local' : 'server';
  const uid = state.session.user.id;
  const radios = {};
  const option = (kind, desc) => {
    radios[kind] = h('input', { type: 'radio', name: 'duty-storage', value: kind, checked: kind === cur });
    return h('div', { class: 'storage-option' + (kind === cur ? ' current' : '') },
      h('label', { class: 'radio-line' }, radios[kind], h('span', {}, h('b', {}, DUTY_STORAGE_HELP[kind].title + (kind === cur ? '（今の設定）' : '')), h('br'), h('small', { class: 'hint' }, desc))),
      h('button', { class: 'help-q', type: 'button', 'aria-label': `「${DUTY_STORAGE_HELP[kind].title}」のよいところ・気をつけること`, title: 'よいところ・気をつけること', onclick: () => dutyStorageHelp(kind) }, '？'));
  };
  let lastBackup = null;
  try { lastBackup = localStorage.getItem(`${DUTY_BACKUP_KEY}_${uid}`); } catch { /* 使えなくてもよい */ }
  const backup = cur === 'local' ? h('div', { class: 'stack storage-backup' },
    h('h3', {}, 'バックアップ'),
    h('p', { class: 'hint' }, 'スマホの中の営業の記録と目標を、ファイルに保存しておけます。機種変更のときは、新しいスマホで「バックアップから戻す」を押してください。'
      + (lastBackup ? `（前回のバックアップ：${lastBackup.slice(0, 16).replace('T', ' ')}）` : '（まだバックアップしていません）')),
    h('div', { class: 'row-gap' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => run(() => dutyBackupSave(uid)) }, '💾 バックアップを保存'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => dutyBackupRestore(uid) }, '📂 バックアップから戻す'))) : null;
  openDialog('営収メモの保存場所', h('div', { class: 'stack' },
    h('p', { class: 'hint' }, '営業の記録（乗車地・降車地・金額・メモ）と月の目標を、どこに保存するか選べます。「？」を押すと、よいところ・気をつけることが出ます。'),
    h('p', { class: 'hint' }, '出庫中の「メモ（テキスト・音声）」は、この設定にかかわらず、いつもスマホの中だけに保存されます（サーバーへは送りません）。'),
    option('server', 'スマホを替えても記録が残ります（運行管理者・オペレーターは見られません）'),
    option('local', '会社のサーバーに営業の記録を置きません（スマホのデータが消えると記録も消えます）'),
    backup), (close) => [
    h('button', { class: 'btn ghost', type: 'button', onclick: close }, '閉じる'),
    h('button', {
      class: 'btn primary', type: 'button',
      onclick: async () => {
        const to = radios.local.checked ? 'local' : 'server';
        if (to === cur) { close(); return; }
        if (await dutySwitchStorage(to, uid)) { close(); if (state.view === 'duty') showView('duty'); }
      },
    }, 'この保存場所にする'),
  ], 'storage-dialog');
}

async function dutySwitchStorage(to, uid) {
  if (to === 'local') {
    if (!(await confirmDialog('このスマホに保存',
      'サーバーにある営業の記録と月の目標を、このスマホに移してから、サーバーから消します。これからの営業の記録は、このスマホだけに保存します。\n\nスマホのデータが消えると記録も消えるので、ときどき「バックアップを保存」をしてください。よろしいですか？', 'スマホに移す'))) return false;
    return !!(await run(async () => {
      const data = await api('duty_export');
      const n = await dutyLocal.replaceAll(uid, data.trips, data.goals);
      if (n !== data.trips.length) throw new Error('スマホに移せませんでした。サーバーの記録はそのまま残しています。');
      await api('duty_storage_save', { body: { storage: 'local' } });
      state.session.nippou_storage = 'local';
      // ブラウザが空き容量の都合で消さないよう頼む（できない端末もある）
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      toast(`このスマホに保存するようにしました（営業 ${n}件を移しました）`);
      return true;
    }));
  }
  if (!(await confirmDialog('サーバーに保存',
    'このスマホにある営業の記録と月の目標を、サーバーに移します。移したあと、このスマホの中の記録は消します。よろしいですか？', 'サーバーに移す'))) return false;
  return !!(await run(async () => {
    const trips = await dutyLocal.trips(uid);
    const goals = await dutyLocal.goals(uid);
    const r = await api('duty_storage_save', { body: { storage: 'server', trips, goals } });
    state.session.nippou_storage = 'server';
    await dutyLocal.replaceAll(uid, [], []).catch(() => {});
    toast(`サーバーに保存するようにしました（営業 ${trips.length}件を移しました）`);
    return r;
  }));
}

// バックアップのファイル（スマホの中の営業の記録と目標）を作る
async function dutyBackupFile(uid) {
  const trips = await dutyLocal.trips(uid);
  const goals = await dutyLocal.goals(uid);
  // メモは管理情報とテキスト本文だけを含める（音声の本体は含めない。戻した音声メモは「音声なし」になる）
  const memos = (await dutyLocal.memosAll(uid).catch(() => [])).map((m) => {
    const x = { ...m };
    delete x.audio_missing;
    return x;
  });
  const data = { app: 'CabLink', kind: 'duty-local-backup', version: 1, user_code: state.session.user.code, exported_at: new Date().toISOString(), trips, goals, memos };
  const d = new Date();
  const name = `営収メモバックアップ_${d.getFullYear()}${pad2d(d.getMonth() + 1)}${pad2d(d.getDate())}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  return { name, blob, trips: trips.length, goals: goals.length, memos: memos.length };
}
function dutyBackupDownload(uid, f) {
  const a = h('a', { href: URL.createObjectURL(f.blob), download: f.name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  dutyBackupMark(uid);
}
function dutyBackupMark(uid) {
  try { localStorage.setItem(`${DUTY_BACKUP_KEY}_${uid}`, new Date().toISOString()); } catch { /* 使えなくてもよい */ }
}
async function dutyBackupSave(uid) {
  const f = await dutyBackupFile(uid);
  dutyBackupDownload(uid, f);
  toast(`バックアップを保存しました（営業 ${f.trips}件・メモ ${f.memos}件）`);
}
// 帰庫のあと（スマホに保存しているときだけ）、バックアップの保存をすすめる。
// iPhone は、ボタンを押したその場で共有（navigator.share）を呼ばないと開かないので、先にファイルを作ってから押してもらう
async function dutyBackupPrompt(uid, lead) {
  const f = await run(() => dutyBackupFile(uid));
  if (!f) return;
  const file = typeof File === 'function' ? new File([f.blob], f.name, { type: 'application/json' }) : null;
  const mobile = env.ios || env.android;
  const canShare = !!(mobile && file && navigator.canShare && navigator.canShare({ files: [file] }));
  const done = (how) => toast(`バックアップを${how}（営業 ${f.trips}件・メモ ${f.memos}件）`);
  const download = (close) => { dutyBackupDownload(uid, f); done('保存しました'); close(); };
  openDialog('💾 バックアップを保存', h('div', { class: 'stack' },
    lead ? h('p', { class: 'same-day-prev' }, lead) : null,
    h('p', {}, `営業 ${f.trips}件・目標 ${f.goals}件・メモ ${f.memos}件をファイルにします。`),
    f.memos ? h('p', { class: 'hint' }, '音声メモの音声そのものはファイルに入りません（メモの時刻と長さだけが入ります）。音声を残したいときは、メモの「⬇ ファイルに保存」で別に保存してください。') : null,
    h('p', { class: 'hint' }, canShare
      ? '「共有して保存」を押し、「“ファイル”に保存」（iPhone）や「ドライブ」「メール」などを選んでください。スマホの外（クラウド・パソコンなど）にも置いておくと、スマホをなくしたときも安心です。'
      : '「ファイルに保存」を押すと、ダウンロードのフォルダに保存します。スマホの外（クラウド・パソコンなど）にも置いておくと安心です。'),
    h('p', { class: 'hint' }, `ファイル名：${f.name}`),
    h('p', { class: 'duty-hint' }, 'ファイルには、乗車地・降車地・金額・メモが入っています。人に渡さないよう、大切に保管してください。')), (close) => [
    h('button', { class: 'btn ghost', type: 'button', onclick: close }, '閉じる'),
    canShare ? h('button', { class: 'btn ghost', type: 'button', onclick: () => download(close) }, 'ファイルに保存') : null,
    canShare
      ? h('button', { class: 'btn primary', type: 'button', onclick: async () => {
        try { await navigator.share({ files: [file], title: f.name }); dutyBackupMark(uid); done('共有しました'); close(); } catch (e) { if (e.name !== 'AbortError') download(close); }
      } }, '📤 共有して保存')
      : h('button', { class: 'btn primary', type: 'button', onclick: () => download(close) }, '⬇ ファイルに保存'),
  ].filter(Boolean), 'duty-dialog');
}

function dutyBackupRestore(uid) {
  const input = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
  input.addEventListener('change', async () => {
    const file = input.files[0];
    input.remove();
    if (!file) return;
    let data = null;
    try { data = JSON.parse(await file.text()); } catch { /* 下で知らせる */ }
    if (!data || data.kind !== 'duty-local-backup' || !Array.isArray(data.trips)) { toast('営収メモのバックアップのファイルではありません', true); return; }
    if (data.user_code && data.user_code !== state.session.user.code) { toast('ほかの乗務員のバックアップです', true); return; }
    if (!(await confirmDialog('バックアップから戻す', `バックアップ（${String(data.exported_at || '').slice(0, 10)}・営業 ${data.trips.length}件${Array.isArray(data.memos) ? `・メモ ${data.memos.length}件` : ''}）で、このスマホの今の記録を置き換えます。よろしいですか？`, '置き換える'))) return;
    const n = await run(() => dutyLocal.replaceAll(uid, data.trips, data.goals || [], Array.isArray(data.memos) ? data.memos : undefined));
    if (n != null) { toast(`バックアップから戻しました（営業 ${n}件）`); document.querySelectorAll('dialog.storage-dialog[open]').forEach((x) => { x.close(); x.remove(); }); if (state.view === 'duty') showView('duty'); }
  });
  document.body.append(input);
  input.click();
}

function viewDuty(view) {
  clearInterval(dutyTimer);
  refreshHook = null;
  let data = null;
  let skew = 0; // サーバーの時計との差（端末の時計がずれていても、帰庫までの時間を正しく出す）
  const nowMs = () => Date.now() + skew;
  const box = h('div', { class: 'duty stack' });
  // 金額を入力しないモード（本人の設定。時間と位置だけを記録する人向け）
  const noMoney = () => !!(data && data.no_money);
  // 所属と勤務形態（会社の設定がどれかを、出庫ボタンの近くに控えめに出す。Lite のプロフィール名表示にあたるもの）
  const profileLine = () => {
    const parts = [];
    const office = state.session && state.session.office;
    if (office && office.name) parts.push(`所属：${office.name}`);
    if (data && data.work_type) parts.push(`勤務形態：${data.work_type}`);
    return parts.length ? h('p', { class: 'profile-line' }, parts.join('・')) : null;
  };
  const pushHint = h('p', { class: 'duty-hint', hidden: true }, '🔕 通知がオフです（帰庫前の通知が届きません）。「メニュー」からオンにしてください。');
  // 「きょう」と「月の集計」の切り替え（選んだほうを、この端末で覚えておく）
  let mode = 'today';
  try { if (sessionStorage.getItem('cablink_duty_mode') === 'month') mode = 'month'; } catch { /* 使えなくてもよい */ }
  let month = null;
  let ym = null;
  const modeBar = h('div', { class: 'duty-mode', role: 'group', 'aria-label': '表示の切り替え' });
  const drawModeBar = () => setKids(modeBar, [['today', 'きょう'], ['month', '月の集計']].map(([m, label]) =>
    h('button', { type: 'button', class: 'duty-mode-btn', 'aria-pressed': String(mode === m), onclick: () => setMode(m) }, label)));
  function setMode(m) {
    if (mode === m) return;
    mode = m;
    try { sessionStorage.setItem('cablink_duty_mode', m); } catch { /* 使えなくてもよい */ }
    drawModeBar();
    if (m === 'month') loadMonth(); else { box.replaceChildren(); load(); }
  }
  drawModeBar();
  // 保存場所（スマホに保存する設定のときだけ出す）
  // 保存場所（スマホに保存する設定のときだけ）。「本日の天気は？」の下に出す。
  // 文とリンクを1つの文として続けて流す（リンクだけが次の行に送られないよう、インラインで置く）
  const storageNote = () => (dutyIsLocal() ? h('p', { class: 'duty-storage' }, '📱 営業の記録と目標は、このスマホに保存しています。',
    h('a', { href: '#', class: 'duty-storage-link', onclick: (e) => { e.preventDefault(); showDutyStorage(); } }, '保存場所を変える')) : null);
  view.append(h('section', { class: 'panel duty-panel' }, pushHint, modeBar, box));
  push.status().then((st) => { pushHint.hidden = st === 'on'; }).catch(() => {});

  const load = async () => {
    const d = await run(() => dutyApi('duty_status'));
    if (!d) return;
    data = d;
    skew = dutyDate(d.now).getTime() - Date.now();
    draw();
  };
  const post = async (action, body) => {
    const d = await run(() => dutyApi(action, { body }));
    if (d) { data = d; skew = dutyDate(d.now).getTime() - Date.now(); if (mode === 'today') draw(); else loadMonth(); }
    return d;
  };

  // ---- メモ（テキスト・音声）。出庫中だけ、1タップで直接開く／録音を始める。メモはスマホの中だけに保存され、運行管理者にも見えません ----
  const memoUrls = new Set();
  const revokeMemoUrls = () => { memoUrls.forEach((u) => URL.revokeObjectURL(u)); memoUrls.clear(); };
  const memoExt = (mime) => ((mime || '').includes('mp4') ? 'm4a' : (mime || '').includes('ogg') ? 'ogg' : 'webm');
  const memoFileName = (m) => `営収メモ_${m.started_at.slice(0, 10)}_${m.started_at.slice(11, 19).replace(/:/g, '-')}.${memoExt(m.mime)}`;
  const memoDurText = (sec) => (sec == null ? '' : `${Math.floor(sec / 60)}:${pad2d(Math.round(sec % 60))}`);
  const downloadMemoBlob = (blob, name) => {
    const a = h('a', { href: URL.createObjectURL(blob), download: name });
    document.body.append(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  };
  function memoButtons() {
    return h('div', { class: 'duty-actions memo-actions' },
      h('button', { class: 'btn ghost duty-big memo-btn', type: 'button', onclick: textMemoDialog }, '✏️ テキストメモ'),
      h('button', { class: 'btn primary duty-big memo-btn', type: 'button', onclick: voiceMemoStart }, '🎤 音声メモ'));
  }
  function textMemoDialog() {
    const started = memoNowStr();
    const ta = h('textarea', { rows: 6, maxlength: 2000, placeholder: 'メモを入れてください', 'aria-label': 'メモ' });
    openDialog('✏️ テキストメモ', h('div', { class: 'stack' },
      h('p', { class: 'settle-when' }, `開始：${dutyMD(started)} ${started.slice(11)}（自動で記録されます）`),
      h('p', { class: 'hint' }, 'メモはスマホの中だけに保存され、運行管理者にも見えません。'),
      ta), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', { class: 'btn primary', type: 'button', onclick: async () => {
        if (!ta.value.trim()) { toast('メモを入れてください', true); ta.focus(); return; }
        const d = await post('memo_add', { type: 'text', body: ta.value, started_at: started });
        if (d) { close(); toast('メモを保存しました'); }
      } }, '保存'),
    ], 'duty-dialog');
    setTimeout(() => ta.focus(), 100);
  }
  async function voiceMemoStart() {
    const started = memoNowStr();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast('このブラウザでは音声メモを使えません', true);
      return;
    }
    let stream = null;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch {
      toast('マイクを使えませんでした。マイクの許可を確認してください', true);
      return;
    }
    // Apple系（Safari／iOS版Chrome等のWebKit）は mp4（.m4a）を優先する（sales v0.8.2 と同じ。変換はせず端末の形式のまま保存）
    const isApple = /Apple/.test(navigator.vendor || '');
    const mimeCandidates = isApple
      ? ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
      : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    const mime = mimeCandidates.find((x) => { try { return MediaRecorder.isTypeSupported(x); } catch { return false; } }) || '';
    let recorder = null;
    try { recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined); } catch {
      stream.getTracks().forEach((x) => x.stop());
      toast('録音を始められませんでした', true);
      return;
    }
    const chunks = [];
    recorder.addEventListener('dataavailable', (e) => { if (e.data && e.data.size) chunks.push(e.data); });
    const startedMs = Date.now();
    const elapsed = h('span', { class: 'memo-elapsed' }, '0:00');
    let settled = false;
    let discard = false;
    let timer = null;
    const stopTracks = () => stream.getTracks().forEach((x) => x.stop());
    const closeDlg = () => { if (dlg.isConnected) { dlg.close(); dlg.remove(); } };
    const stopRec = (drop) => {
      if (settled) return;
      discard = !!drop;
      if (recorder.state !== 'inactive') recorder.stop(); else { settled = true; clearInterval(timer); stopTracks(); }
    };
    recorder.addEventListener('stop', async () => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      stopTracks();
      if (discard) { closeDlg(); return; }
      const blob = new Blob(chunks, { type: recorder.mimeType || mime });
      const sec = Math.min(180, Math.round((Date.now() - startedMs) / 1000));
      if (!blob.size) { closeDlg(); toast('音声を録音できませんでした', true); return; }
      const d = await post('memo_add', { type: 'voice', started_at: started, blob, mime: blob.type, duration_sec: sec });
      closeDlg();
      if (d) toast('音声メモを保存しました');
    });
    const dlg = openDialog('🎤 音声メモ', h('div', { class: 'stack memo-rec' },
      h('p', { class: 'settle-when' }, `開始：${dutyMD(started)} ${started.slice(11)}（自動で記録されます）`),
      h('p', { class: 'memo-rec-state' }, '🔴 録音中 ', elapsed, h('span', { class: 'hint' }, ' ／ 3:00まで')),
      h('p', { class: 'hint' }, '⚠ 停車中に使ってください。走行中は操作しないでください。'),
      h('p', { class: 'hint' }, 'メモはスマホの中だけに保存され、運行管理者にも見えません。')), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: () => stopRec(true) }, 'キャンセル（破棄）'),
      h('button', { class: 'btn primary duty-big', type: 'button', onclick: () => stopRec(false) }, '⏹ 停止して保存'),
    ], 'duty-dialog');
    dlg.addEventListener('close', () => { if (!settled) stopRec(true); });
    timer = setInterval(() => {
      const sec = Math.floor((Date.now() - startedMs) / 1000);
      elapsed.textContent = `${Math.floor(sec / 60)}:${pad2d(sec % 60)}`;
      if (sec >= 180) stopRec(false);
    }, 250);
    recorder.start(250);
  }
  async function loadMemoAudio(m, container) {
    if (container.querySelector('audio')) return;
    const r = await run(() => dutyApi('memo_audio', { params: { id: m.id } }));
    if (!r || !r.blob) { toast('音声がありません', true); return; }
    const url = URL.createObjectURL(r.blob);
    memoUrls.add(url);
    const audio = h('audio', { controls: true, src: url, class: 'memo-audio', preload: 'metadata' });
    audio.addEventListener('error', () => toast('音声を再生できませんでした', true));
    container.replaceChildren(audio);
    audio.play().catch(() => { if (audio.error) toast('音声を再生できませんでした', true); });
  }
  async function downloadMemoAudio(m) {
    const r = await run(() => dutyApi('memo_audio', { params: { id: m.id } }));
    if (!r || !r.blob) { toast('音声がありません', true); return; }
    downloadMemoBlob(r.blob, memoFileName(m));
    toast('音声ファイルを保存しました');
  }
  function memoEditDialog(m, onChange) {
    const ta = h('textarea', { rows: 6, maxlength: 2000, 'aria-label': 'メモ' }, m.body || '');
    openDialog('✏️ メモを直す', h('div', { class: 'stack' },
      h('p', { class: 'settle-when' }, `${dutyMD(m.started_at)} ${m.started_at.slice(11)}`),
      ta), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', { class: 'btn primary', type: 'button', onclick: async () => {
        if (!ta.value.trim()) { toast('メモを入れてください', true); ta.focus(); return; }
        if (onChange) {
          const r = await run(() => dutyApi('memo_update', { body: { id: m.id, body: ta.value } }));
          if (!r) return;
          close(); toast('保存しました'); onChange();
        } else if (await post('memo_update', { id: m.id, body: ta.value })) { close(); toast('保存しました'); }
      } }, '保存'),
    ], 'duty-dialog');
    setTimeout(() => ta.focus(), 100);
  }
  async function memoDelete(m, onChange) {
    if (!(await confirmDialog('メモの削除', 'このメモを削除します。よろしいですか？', '削除する', true))) return;
    if (onChange) {
      const r = await run(() => dutyApi('memo_delete', { body: { id: m.id } }));
      if (!r) return;
      toast('削除しました'); onChange();
    } else if (await post('memo_delete', { id: m.id })) toast('削除しました');
  }
  function memoSection(memos, onChange = null) {
    if (!memos || !memos.length) return null;
    const row = (m) => {
      const player = h('div', { class: 'memo-player' });
      const ops = [];
      if (m.type === 'text') {
        ops.push(h('button', { class: 'btn ghost small', type: 'button', onclick: () => memoEditDialog(m, onChange) }, '✏ 編集'));
      } else if (!m.audio_missing) {
        ops.push(h('button', { class: 'btn ghost small', type: 'button', onclick: () => loadMemoAudio(m, player) }, '▶ 再生'));
        ops.push(h('button', { class: 'btn ghost small', type: 'button', onclick: () => downloadMemoAudio(m) }, '⬇ ファイルに保存'));
      }
      ops.push(h('button', { class: 'btn ghost small memo-del', type: 'button', onclick: () => memoDelete(m, onChange) }, '削除'));
      return h('div', { class: 'memo-row' },
        h('div', { class: 'memo-head' },
          h('span', { class: 'memo-time' }, m.started_at.slice(11, 19)),
          h('span', { class: 'tag' }, m.type === 'voice' ? '🎤 音声' : '✏️ テキスト'),
          m.trip_id != null ? h('span', { class: 'tag soft' }, '実車中') : null),
        m.type === 'text' ? h('p', { class: 'memo-body' }, m.body)
          : m.audio_missing ? h('p', { class: 'hint' }, '音声はありません（バックアップから戻したメモのため、再生・ファイル保存はできません）')
            : h('p', { class: 'memo-body' }, `音声メモ${m.duration_sec != null ? `（${memoDurText(m.duration_sec)}）` : ''}`),
        m.type === 'voice' && !m.audio_missing ? player : null,
        h('div', { class: 'memo-ops' }, ops));
    };
    return h('div', { class: 'stack' },
      h('h3', {}, `メモ（${memos.length}件）`),
      h('p', { class: 'hint' }, 'メモはスマホの中だけに保存され、運行管理者にも見えません。'),
      h('div', { class: 'duty-list memo-list' }, memos.map(row)));
  }
  const totalDeparturesLine = () => (data && data.total_departures != null
    ? h('p', { class: 'hint duty-total-departures' }, `みんなの通算出庫回数：${Number(data.total_departures).toLocaleString()}回`) : null);

  // ---- 月の集計・目標・カレンダー ----
  const ymShift = (v, n) => { const [y, m] = v.split('-').map(Number); const d = new Date(y, m - 1 + n, 1); return `${d.getFullYear()}-${pad2d(d.getMonth() + 1)}`; };
  const ymLabel = (v) => { const [y, m] = v.split('-').map(Number); return `${y}年${m}月`; };
  async function loadMonth(target) {
    if (target) ym = target;
    // 初めて開いたときは、今日が入る月分（締め日を過ぎていれば翌月分）をサーバーが決める
    const r = await run(() => dutyApi('duty_month', { params: ym ? { ym } : {} }));
    if (!r) return;
    month = r;
    ym = r.ym;
    if (mode === 'month') drawMonth();
  }
  // 金額をカレンダーの小さなマスに入る長さにする（1万円以上は「4.5万」）
  const calYen = (n) => (n >= 10000 ? `${(Math.floor(n / 1000) / 10).toFixed(1)}万` : n.toLocaleString());

  function drawMonth() {
    const m = month;
    const t = m.totals;
    const g = m.goal;
    const cell = (label, value, cls) => h('div', { class: 'sum-cell' + (cls ? ' ' + cls : '') }, h('span', { class: 'sum-label' }, label), h('span', { class: 'sum-value' }, value));
    const diff = t.revenue - t.prev_revenue;
    const isNow = m.ym >= m.current_ym;
    const md = (s) => `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
    const nm = noMoney();
    setKids(box,
      h('div', { class: 'month-nav' },
        h('button', { class: 'btn ghost', type: 'button', 'aria-label': '前の月', onclick: () => loadMonth(ymShift(m.ym, -1)) }, '◀'),
        h('div', { class: 'month-title' }, h('h2', {}, `${ymLabel(m.ym)}分`), h('span', { class: 'month-period' }, `${md(m.period_from)}〜${md(m.period_to)}`)),
        h('button', { class: 'btn ghost', type: 'button', 'aria-label': '次の月', disabled: isNow, onclick: () => loadMonth(ymShift(m.ym, 1)) }, '▶')),
      // 金額を入力しないモードでは、目標（金額）と金額の集計は出さず、勤務時間と回数を中心にする
      nm ? null : goalBlock(g, t),
      t.unsettled && !nm ? h('p', { class: 'duty-hint' }, `清算の入力がまだの営業が ${t.unsettled}件 あります。金額が集計に入っていません。`) : null,
      nm
        ? h('div', { class: 'sum-grid sum-main' },
          cell('出番数', `${t.shifts}回`, 'big'), cell('営業回数', `${t.trips}回`), cell('実働時間', dutyDur(t.working_minutes)))
        : h('div', { class: 'sum-grid sum-main' },
          cell('営業収入', yen(t.revenue), 'big'), cell('売上', yen(t.sales)), cell('出番数', `${t.shifts}回`)),
      nm
        ? h('div', { class: 'sum-grid' },
          cell('走行距離', t.distance ? `${t.distance.toLocaleString()}km` : '—'))
        : h('div', { class: 'sum-grid' },
          cell('営業回数', `${t.trips}回`),
          cell('走行距離', t.distance ? `${t.distance.toLocaleString()}km` : '—'),
          cell('キロ営収', t.revenue_per_km != null ? `${t.revenue_per_km.toLocaleString()}円/km` : '—'),
          cell('時間あたり営収', t.revenue_per_hour != null ? `${t.revenue_per_hour.toLocaleString()}円/時` : '—'),
          cell('1出番あたり', yen(t.revenue_per_shift)),
          cell('前月の営業収入', yen(t.prev_revenue) + (t.prev_revenue ? `（${diff >= 0 ? '+' : '−'}${Math.abs(diff).toLocaleString()}）` : '')),
          cell('チップ（売上外）', yen(t.tips))),
      outcomeBreakdown(t) ? h('p', { class: 'hint sum-outcome' }, `営業回数 ${t.trips}回の${outcomeBreakdown(t)}（金額なし）`) : null,
      calendar(m),
      t.shifts ? h('div', { class: 'export-row' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => downloadMonthCsv(m) }, '📄 月のCSVを保存')) : null,
      t.shifts || t.trips || m.goal.revenue_goal != null || m.goal.planned_shifts != null
        ? h('button', { class: 'link danger purge-link', type: 'button', onclick: () => purgeMonth(m) }, `🗑 ${ymLabel(m.ym)}分の記録をすべて削除`) : null,
      h('p', { class: 'hint sum-defs' }, nm
        ? '締め日で区切り、出庫した日で数えます（締め日は運行管理者が決めます）。この画面は本人だけが見られます（運行管理者・オペレーターには見えません）。'
        : `締め日で区切り、出庫した日で数えます（締め日は運行管理者が決めます）。売上＝${m.defs.sales}、営業収入＝${m.defs.revenue}。この画面は本人だけが見られます（運行管理者・オペレーターには見えません）。`));
  }

  function goalBlock(g, t) {
    const btn = h('button', { class: 'link', type: 'button', onclick: goalDialog }, g.revenue_goal != null || g.planned_shifts != null ? '目標を変更' : '目標を決める');
    if (g.revenue_goal == null) {
      return h('div', { class: 'goal' },
        h('p', { class: 'goal-line' }, '🎯 目標：まだ決めていません', btn),
        g.planned_shifts != null ? h('p', { class: 'goal-sub' }, `出番の予定 ${g.planned_shifts}回（あと ${g.remaining_shifts}回）`) : null);
    }
    const rate = Math.min(100, g.rate || 0);
    const done = t.revenue >= g.revenue_goal;
    return h('div', { class: 'goal' + (done ? ' done' : '') },
      h('p', { class: 'goal-line' }, `🎯 目標 ${yen(g.revenue_goal)}`, btn),
      h('div', { class: 'goal-bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(rate), 'aria-label': '目標の達成率' },
        h('div', { class: 'goal-fill', style: `width:${rate}%` })),
      h('p', { class: 'goal-rate' }, done ? `達成しました！（${g.rate}%）` : `${g.rate}%　あと ${yen(g.remaining)}`),
      g.planned_shifts != null ? h('p', { class: 'goal-sub' },
        `出番の予定 ${g.planned_shifts}回（あと ${g.remaining_shifts}回）` + (!done && g.per_shift_needed ? `　1出番あたり ${yen(g.per_shift_needed)} で達成` : '')) : null);
  }

  function goalDialog() {
    const g = month.goal;
    const amount = h('input', { type: 'text', inputmode: 'numeric', maxlength: 9, value: g.revenue_goal != null ? String(g.revenue_goal) : '', placeholder: '例：600000', 'aria-label': '営業収入の目標' });
    const shifts = h('input', { type: 'text', inputmode: 'numeric', maxlength: 2, value: g.planned_shifts != null ? String(g.planned_shifts) : '', placeholder: '例：12', 'aria-label': '出番の予定数' });
    const save = async (close, clear) => {
      const r = await run(() => dutyApi('duty_goal_save', { body: { ym: month.ym, revenue_goal: clear ? '' : amount.value, planned_shifts: clear ? '' : shifts.value } }));
      if (!r) return;
      month = r;
      close();
      drawMonth();
      toast(clear ? '目標を消しました' : '目標を保存しました');
    };
    openDialog(`${ymLabel(month.ym)}分の目標`, h('div', { class: 'stack' },
      h('label', {}, '営業収入の目標（円）'), withClear(amount),
      h('label', {}, '出番の予定数（回）'), withClear(shifts),
      h('p', { class: 'hint' }, '出番の予定数を入れると「残りの出番で、1出番あたりいくら必要か」を出します。目標は本人だけが見られます。')), (close) => [
      g.revenue_goal != null || g.planned_shifts != null ? h('button', { class: 'btn ghost', type: 'button', onclick: () => save(close, true) }, '目標を消す') : null,
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => save(close, false) }, '保存'),
    ].filter(Boolean), 'duty-dialog');
  }

  // カレンダー（日曜はじまり）。営業収入が多い日ほど濃い緑。押すとその日の勤務を開く
  // 締め日で区切った期間（例：10/21〜11/20）を並べる。期間の最初の日と、各月の1日は「11/1」のように月も出す
  function calendar(m) {
    const nm = noMoney();
    const ymd = (d) => `${d.getFullYear()}-${pad2d(d.getMonth() + 1)}-${pad2d(d.getDate())}`;
    const [fy, fm, fd] = m.period_from.split('-').map(Number);
    const start = new Date(fy, fm - 1, fd);
    const byDate = Object.fromEntries(m.days.map((d) => [d.date, d]));
    const max = Math.max(0, ...m.days.map((d) => (nm ? d.trips : d.revenue)));
    const cells = [];
    for (let i = 0; i < start.getDay(); i++) cells.push(h('span', { class: 'cal-cell blank' }));
    for (let cur = new Date(start); ymd(cur) <= m.period_to; cur.setDate(cur.getDate() + 1)) {
      const date = ymd(cur);
      const day = cur.getDate();
      const mo = cur.getMonth() + 1;
      const d = byDate[date];
      const dow = cur.getDay();
      const dayText = date === m.period_from || day === 1 ? `${mo}/${day}` : String(day);
      const val = d ? (nm ? d.trips : d.revenue) : 0;
      const level = d ? (max > 0 && val > 0 ? Math.max(1, Math.ceil((val / max) * 4)) : 1) : 0;
      const cls = 'cal-cell' + (level ? ` worked l${level}` : '') + (date === m.today ? ' today' : '') + (dow === 0 ? ' sun' : dow === 6 ? ' sat' : '');
      const label = `${mo}月${day}日` + (d ? (nm ? `　営業 ${d.trips}回` : `　営業収入 ${d.revenue.toLocaleString()}円・${d.trips}回`) : '　勤務なし');
      cells.push(d
        ? h('button', { class: cls, type: 'button', 'aria-label': label, onclick: () => openDay(d) },
          h('span', { class: 'cal-day' }, dayText), h('span', { class: 'cal-yen' }, nm ? `${d.trips}回` : d.revenue ? calYen(d.revenue) : '0'))
        : h('span', { class: cls, 'aria-label': label }, h('span', { class: 'cal-day' }, dayText)));
    }
    return h('div', { class: 'cal' },
      h('div', { class: 'cal-grid cal-head', 'aria-hidden': 'true' }, WEEK_JA.map((w, i) => h('span', { class: i === 0 ? 'sun' : i === 6 ? 'sat' : '' }, w))),
      h('div', { class: 'cal-grid' }, cells),
      h('p', { class: 'hint cal-note' }, nm ? '数字は営業回数。勤務した日を押すと、その日の内容を見られます。' : '数字は営業収入（4.5万＝45,000円台）。勤務した日を押すと、その日の内容を見られます。'));
  }

  // その日に勤務が2回以上あれば（日勤を2回など）、どれを開くか選ぶ
  function openDay(day) {
    const list = month.duties.filter((x) => x.work_date === day.date);
    if (list.length === 1) { detailDialog(list[0]); return; }
    openDialog(`${dutyMD(day.date + ' 00:00:00')}の勤務`, h('div', { class: 'duty-list' }, list.map((x) => h('button', {
      class: 'duty-row', type: 'button',
      onclick: (e) => { const dlg = e.currentTarget.closest('dialog'); dlg.close(); dlg.remove(); detailDialog(x); },
    }, h('span', { class: 'duty-row-date' }, `${dutyHM(x.started_at)}〜`),
    h('span', { class: 'duty-row-time' }, noMoney() ? `営業 ${x.trips}回` : yen(x.revenue)),
    h('span', { class: 'duty-row-sub' }, noMoney() ? `拘束 ${dutyDur(x.restraint_minutes)}・帰庫 ${x.ended_at ? dutyHM(x.ended_at) : '勤務中'}` : `${x.trips}回・帰庫 ${x.ended_at ? dutyHM(x.ended_at) : '勤務中'}`)))),
    (close) => [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')], 'duty-dialog');
  }

  // 帰庫までの残り（勤務中だけ）
  function remainingBlock(o) {
    const due = dutyDate(o.due_at);
    const left = Math.round((due.getTime() - nowMs()) / 60000);
    const cls = left < 0 ? 'over' : left <= 60 ? 'soon' : 'ok';
    const sameDay = due.toDateString() === new Date(nowMs()).toDateString();
    // 帰庫期限（会社の決まりで、この時刻までに帰庫する）。iPhoneSE でも「営業開始」まで見えるよう、見出しと時刻を1行にする
    return h('div', { class: `duty-due ${cls}` },
      h('div', { class: 'duty-due-row' },
        h('span', { class: 'duty-due-label' }, '帰庫期限'),
        h('span', { class: 'duty-due-time' }, (sameDay ? '' : `${dutyMD(o.due_at)} `) + dutyHM(o.due_at))),
      h('div', { class: 'duty-due-left' }, left < 0 ? `帰庫期限を ${dutyDur(-left)} 過ぎています` : `あと ${dutyDur(left)}`));
  }

  function draw() {
    if (!data || mode !== 'today') return;
    revokeMemoUrls();
    const o = data.open;
    const alarmText = data.alarms.length ? `帰庫の ${data.alarms.map(dutyDur).join('前・')}前 に通知` : '帰庫前の通知：なし';
    const alarmLine = h('p', { class: 'duty-alarm' }, `🔔 ${alarmText}`,
      h('button', { class: 'link', type: 'button', onclick: editAlarms }, '変更'));
    if (!o) {
      setKids(box,
        h('h2', {}, '今日の勤務'),
        profileLine(),
        h('button', { class: 'btn primary duty-big', type: 'button', onclick: startPress }, '🚕 出庫する'),
        h('p', { class: 'hint' }, `出庫時刻を入れると、帰庫期限を自動で出します（${data.work_type ? `${data.work_type}：` : ''}最大拘束時間 ${dutyDur(data.restraint_minutes)}）。オドメーターは入れなくてもかまいません。`),
        storageNote(),
        alarmLine,
        // 出庫していなくても営業は記録できる（出庫を忘れたときなど）
        data.trip || data.trips.length ? tripBlock() : null,
        tripList(),
        recentList(),
        totalDeparturesLine());
      return;
    }
    const lastBreak = o.breaks.length ? o.breaks[o.breaks.length - 1] : null;
    setKids(box,
      h('h2', { class: 'sr-only' }, '勤務中'),
      remainingBlock(o),
      h('div', { class: 'duty-facts' },
        h('span', {}, `出庫 ${dutyMD(o.started_at)} ${dutyHM(o.started_at)}`),
        o.odo_start != null ? h('span', {}, `メーター ${o.odo_start.toLocaleString()}km`) : null,
        h('span', {}, `拘束 ${dutyDur(o.worked_minutes)}`),
        h('span', {}, `休憩 ${dutyDur(o.break_minutes)}`)),
      profileLine(),
      o.on_break ? h('p', { class: 'duty-onbreak' }, `☕ 休憩中（${dutyHM(lastBreak.started_at)}から）`) : null,
      // いちばんよく押す「営業開始・営業終了」を上に置く（iPhoneSE でも開いてすぐ押せる位置）
      tripBlock(),
      // メモは出庫中だけ。どちらも1タップで直接開く／録音を始める
      memoButtons(),
      h('p', { class: 'hint memo-note' }, 'メモはスマホの中だけに保存され、運行管理者にも見えません。'),
      // 実車中は「休憩を始める」「帰庫する」を押せない（営業終了してから）
      h('div', { class: 'duty-actions' },
        h('button', {
          class: 'btn duty-big ' + (o.on_break ? 'primary' : 'ghost'), type: 'button', disabled: !!data.trip && !o.on_break,
          onclick: () => post('duty_break', { action: o.on_break ? 'end' : 'start' }).then((d) => { if (d) toast(o.on_break ? '休憩を終えました' : '休憩を始めました'); }),
        }, o.on_break ? '☕ 休憩を終える' : '☕ 休憩を始める'),
        h('button', { class: 'btn primary duty-big duty-end', type: 'button', disabled: !!data.trip, onclick: () => endDialog(o) }, '🏁 帰庫する')),
      data.trip ? h('p', { class: 'hint duty-trip-lock' }, '実車中は「休憩を始める」「帰庫する」は押せません。営業終了してから押してください。') : null,
      breakAlertLine(o),
      weatherLine(o),
      storageNote(),
      alarmLine,
      h('button', { class: 'link', type: 'button', onclick: () => editDialog(o) }, '出庫時刻・オドメーター・休憩を直す'),
      memoSection(data.memos),
      tripList(),
      recentList(),
      totalDeparturesLine());
  }

  // ---- 乗務記録の削除（日ごと・月分ごと）。元に戻せないので、確認のチェックを入れてから消す ----
  function purgeConfirm(title, target, items) {
    return new Promise((resolve) => {
      const ok = h('input', { type: 'checkbox' });
      let delBtn = null;
      ok.addEventListener('change', () => { delBtn.disabled = !ok.checked; });
      const d = openDialog(title, h('div', { class: 'stack purge-confirm' },
        h('p', { class: 'purge-target' }, target),
        h('p', {}, '次の記録を削除します。'),
        h('ul', {}, items.map((t) => h('li', {}, t))),
        h('p', { class: 'purge-warn' }, '⚠ 削除した記録は元に戻せません（復元できません）。'
          + (dutyIsLocal() ? '必要なら、先に「メニュー」→「営収メモの保存場所」→「バックアップを保存」をしてください。' : '必要なら、先に「CSVで保存」「月のCSVを保存」で控えをとってください。')),
        h('label', { class: 'radio-line' }, ok, h('span', {}, h('b', {}, '元に戻せないことを理解しました')))), (close) => [
        h('button', { class: 'btn ghost', type: 'button', onclick: () => { resolve(false); close(); } }, 'キャンセル'),
        delBtn = h('button', { class: 'btn danger', type: 'button', disabled: true, onclick: () => { resolve(true); close(); } }, '削除する'),
      ], 'duty-dialog');
      d.addEventListener('close', () => resolve(false));
    });
  }
  // x：開いている勤務。同じ日に勤務が2件以上あれば「この勤務だけ」か「この日をすべて」かを選んでもらう
  async function purgeDay(x, after) {
    const date = x.work_date;
    const label = dutyMD(`${date} 00:00:00`);
    const same = new Map();
    [...data.recent, ...(month ? month.duties : [])].forEach((d) => { if (d.work_date === date && !d.open && d.ended_at) same.set(d.id, d); });
    same.set(x.id, x);
    let scope = 'day';
    if (same.size > 1) {
      scope = await purgeScopeDialog(x, [...same.values()].sort((a, b) => (a.started_at < b.started_at ? -1 : 1)));
      if (!scope) return;
    }
    const span = `${dutyHM(x.started_at)}〜${dutyHM(x.ended_at)}`;
    const ok = scope === 'duty'
      ? await purgeConfirm('この勤務の記録を削除', `${label} ${span} の勤務`, [`この勤務（${span}）の出庫・帰庫・休憩・天気`, 'この勤務の営業（乗車地・降車地・金額・チップ・メモ）', `同じ日のほかの勤務（${same.size - 1}件）は残します`])
      : await purgeConfirm('この日の記録を削除', `${label}（出庫した日）`, [`この日の勤務${same.size > 1 ? ` ${same.size}件すべて` : ''}（出庫・帰庫・休憩・天気）`, 'この日の営業（乗車地・降車地・金額・チップ・メモ）']);
    if (!ok) return;
    const r = await run(() => dutyApi('duty_purge', { body: scope === 'duty' ? { scope: 'duty', id: x.id } : { scope: 'day', date } }));
    if (!r) return;
    data = r;
    toast(scope === 'duty' ? `${label} ${span} の勤務を削除しました（営業 ${r.purged.trips}件）` : `${label}の記録を削除しました（勤務 ${r.purged.duties}件・営業 ${r.purged.trips}件）`);
    if (after) after();
    if (mode === 'month') loadMonth(); else draw();
  }
  // 同じ日に勤務が2件以上あるとき：この勤務だけ／この日をすべて／やめる
  function purgeScopeDialog(x, list) {
    return new Promise((resolve) => {
      let done = false;
      let closeFn = () => {};
      const pick = (v) => { done = true; resolve(v); closeFn(); };
      const label = dutyMD(`${x.work_date} 00:00:00`);
      const dlg = openDialog('どの記録を削除しますか？', h('div', { class: 'stack same-day' },
        h('p', {}, `${label} には、勤務が ${list.length}件 あります。`),
        h('ul', { class: 'purge-day-list' }, list.map((d) => h('li', { class: d.id === x.id ? 'this' : '' },
          `${dutyHM(d.started_at)} 出庫 〜 ${dutyHM(d.ended_at)} 帰庫`, d.id === x.id ? h('b', {}, '（いま開いている勤務）') : null))),
        h('button', { class: 'btn danger wide same-day-btn', type: 'button', onclick: () => pick('duty') },
          'この勤務だけ削除する', h('small', {}, `${dutyHM(x.started_at)}〜${dutyHM(x.ended_at)} の勤務と、その営業だけを消します`)),
        h('button', { class: 'btn ghost wide same-day-btn purge-all', type: 'button', onclick: () => pick('day') },
          `この日の記録をすべて削除する（${list.length}件）`, h('small', {}, 'この日の勤務と営業を、すべて消します'))), (c) => {
        closeFn = c;
        return [h('button', { class: 'btn ghost', type: 'button', onclick: () => pick(null) }, 'やめる')];
      }, 'duty-dialog');
      dlg.addEventListener('close', () => { if (!done) resolve(null); });
    });
  }
  async function purgeMonth(m) {
    const md = (s) => `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
    if (!(await purgeConfirm('この月分の記録を削除', `${ymLabel(m.ym)}分（${md(m.period_from)}〜${md(m.period_to)}）`,
      [`この期間の勤務 ${m.totals.shifts}回分（出庫・帰庫・休憩・天気）`, `この期間の営業 ${m.totals.trips}回分（乗車地・降車地・金額・チップ・メモ）`, 'この月分の目標']))) return;
    const r = await run(() => dutyApi('duty_purge', { body: { scope: 'month', ym: m.ym } }));
    if (!r) return;
    data = r;
    toast(`${ymLabel(m.ym)}分の記録を削除しました（勤務 ${r.purged.duties}件・営業 ${r.purged.trips}件）`);
    loadMonth();
  }

  // ---- 休憩の目安（勤務形態で「休憩の通知」が決まっているときだけ。出庫・前の休憩からその時間で通知が来る） ----
  function breakAlertLine(o) {
    const b = data.break_alert;
    if (!b || !b.minutes || o.on_break || !b.next_at) return null;
    const left = Math.round((dutyDate(b.next_at).getTime() - nowMs()) / 60000);
    const from = o.breaks.length ? '前の休憩' : '出庫';
    return h('p', { class: 'duty-break-alert' + (left <= 0 ? ' over' : '') },
      `☕ 休憩の目安 ${dutyHM(b.next_at)}`,
      h('small', {}, left > 0 ? `（${from}から${dutyDur(b.minutes)}・あと${dutyDur(left)}）` : `（${from}から${dutyDur(b.minutes)}たちました。休憩をとりましょう）`));
  }

  // ---- 本日の天気（出庫したときに自動で入れる。あとから直せる） ----
  let weatherBusy = false;
  async function fetchWeather(quiet) {
    if (weatherBusy) return;
    weatherBusy = true;
    draw();
    try {
      const pos = await currentPosition();
      if (pos.lat == null) {
        if (!quiet) toast('位置が分からないため、天気を自動で入れられませんでした。「選ぶ」から選んでください', true);
        return;
      }
      const d = await post('duty_weather', pos);
      if (d && d.weather_found && d.open) toast(`本日の天気：${DUTY_WEATHER_ICON[d.open.weather] || ''} ${d.open.weather}（自動で入れました）`);
      else if (d && !quiet) toast('天気を自動で取得できませんでした。「選ぶ」から選んでください', true);
    } finally {
      weatherBusy = false;
      draw();
    }
  }
  function weatherLine(o) {
    const w = o.weather;
    const sub = w
      ? (o.weather_auto ? `気象庁の予報から自動で入れました${o.weather_text ? `（${o.weather_area ? `${o.weather_area}：` : ''}${o.weather_text}）` : ''}。` : '')
        + '違うとき・天気が変わったときは「変更」で直せます。'
      : (weatherBusy ? '今いる場所の天気を調べています…' : '「選ぶ」から入れてください。あとから変更できます。');
    return h('div', { class: 'duty-weather' + (w ? '' : ' is-empty') },
      h('div', { class: 'duty-weather-main' },
        h('span', { class: 'duty-weather-q' }, '本日の天気は？'),
        h('b', {}, w ? `${DUTY_WEATHER_ICON[w] || ''} ${w}` : (weatherBusy ? '取得中…' : '未入力')),
        h('button', { class: 'link', type: 'button', onclick: () => weatherDialog(o, false) }, w ? '変更' : '選ぶ')),
      h('p', { class: 'duty-weather-sub' }, sub));
  }
  // 天気を選ぶ。past：過去の勤務（そのときは、これまでの営業にも入れるのが初めの選択）
  function weatherDialog(d, past, after) {
    let value = d.weather || '';
    const btns = DUTY_WEATHER_LIST.map((w) => h('button', {
      class: 'chip-btn weather-chip' + (w === value ? ' on' : ''), type: 'button', 'aria-pressed': String(w === value),
      onclick: () => { value = w; btns.forEach((b) => { const on = b.dataset.w === value; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }); },
    }, `${DUTY_WEATHER_ICON[w]} ${w}`));
    btns.forEach((b, i) => { b.dataset.w = DUTY_WEATHER_LIST[i]; });
    const apply = h('input', { type: 'checkbox', checked: !!past });
    openDialog(past ? `天気（${dutyMD(d.started_at)}）` : '本日の天気', h('div', { class: 'stack' },
      h('div', { class: 'chip-group' }, btns),
      past ? null : h('button', { class: 'btn ghost', type: 'button', onclick: (e) => { e.currentTarget.closest('dialog').close(); e.currentTarget.closest('dialog')?.remove(); fetchWeather(false); } }, '📍 今いる場所の天気を取り直す'),
      h('label', { class: 'radio-line' }, apply, h('span', {}, 'この勤務のこれまでの営業も、この天気にする')),
      h('p', { class: 'hint' }, '営業ごとの天気は、営業を始めたときの天気を残します（あとで天気ごとの売上を見られるようにするため）。雨が降り出したときなどは、ここで変えると、それからの営業に入ります。')), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          if (!value) { toast('天気を選んでください', true); return; }
          const body = { id: d.id, weather: value, apply_trips: apply.checked };
          const r = past ? await run(() => dutyApi('duty_weather_save', { body })) : await post('duty_weather_save', body);
          if (!r) return;
          close();
          toast(`天気を「${value}」にしました`);
          if (after) after();
        },
      }, '保存'),
    ], 'duty-dialog');
  }

  // ---- 営業（実車）：営業開始・営業終了のボタン ----
  // 位置は押したときだけ取る（許可がない・取れないときは住所なしで記録し、あとから直せる）
  function currentPosition() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) { resolve({}); return; }
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      setTimeout(() => finish({}), 8000);
      navigator.geolocation.getCurrentPosition(
        (p) => finish({ lat: p.coords.latitude, lng: p.coords.longitude }),
        () => finish({}),
        { enableHighAccuracy: true, timeout: 7000, maximumAge: 30000 },
      );
    });
  }
  async function tripPress(action, btn, pickKind) {
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = '📍 位置を確認しています…';
    try {
      const pos = await currentPosition();
      btn.textContent = '記録しています…';
      const d = await post(action, pos);
      if (!d) return;
      if (action === 'trip_start') toast(d.trip && d.trip.start_address ? `営業開始：${shortAddr(d.trip.start_address)}` : '営業開始を記録しました');
      if (action === 'trip_end' && d.ended_trip) {
        // 金額を入力しないモードでは清算の入力は出さず、そのまま終了にする（キャンセル・誤操作の種類選びは従来どおり出す）
        if (pickKind || !d.no_money) settleDialog(d.ended_trip, true, null, !!pickKind);
        else toast('営業終了を記録しました');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }
  // 住所を短くする（都道府県と、市の後ろの区より前を省く。例：神奈川県横浜市鶴見区鶴見中央一丁目 → 鶴見区鶴見中央一丁目）
  const shortAddr = (a) => (a || '').replace(/^(東京都|北海道|(?:京都|大阪)府|.{2,3}県)/, '').replace(/^.+?市(?=.+?区)/, '');
  function tripBlock() {
    const t = data.trip;
    if (!t) {
      const b = h('button', { class: 'btn primary duty-big trip-start', type: 'button', onclick: () => tripPress('trip_start', b) }, '🚖 営業開始（実車）');
      return b;
    }
    const mins = Math.round((nowMs() - dutyDate(t.started_at).getTime()) / 60000);
    const endBtn = h('button', { class: 'btn primary duty-big trip-end', type: 'button', onclick: () => tripPress('trip_end', endBtn) }, noMoney() ? '🏁 営業終了' : '💴 営業終了（清算）');
    // 迎車のあとのキャンセル・メーターの押し間違い。営業を終えて、金額なしで記録する
    const cancelBtn = h('button', { class: 'btn ghost wide trip-cancel', type: 'button', onclick: () => tripPress('trip_end', cancelBtn, true) }, '🚫 キャンセル・メーター誤操作');
    return h('div', { class: 'trip-now' },
      h('div', { class: 'trip-now-head' }, h('b', {}, '🚖 実車中'), h('span', {}, `${dutyHM(t.started_at)}から（${dutyDur(mins)}）`)),
      t.start_address ? h('div', { class: 'trip-now-addr' }, `📍 ${shortAddr(t.start_address)}`) : null,
      endBtn,
      cancelBtn,
      h('button', {
        class: 'link', type: 'button',
        onclick: async () => { if (await confirmDialog('営業開始の取り消し', '押し間違えた営業開始を取り消します（記録を消します）。よろしいですか？', '取り消す')) { if (await post('trip_delete', { id: t.id })) toast('取り消しました'); } },
      }, '押し間違えたので取り消す'));
  }

  // 今の勤務（出庫していなければ今日）の営業の一覧。見出しに回数と営業収入（集計があれば）を出す
  function tripList(trips = data.trips, onChange = null, sum = data.open_summary) {
    const done = trips.filter((t) => !t.open);
    if (!done.length) return null;
    const nm = noMoney();
    const head = sum ? `営業収入 ${sum.revenue.toLocaleString()}円` : `運賃 ${done.reduce((s, t) => s + (t.fare || 0), 0).toLocaleString()}円`;
    // 並び順（新しい順／古い順）はボタンで切り替え、この端末で覚えておく。番号は営業した順の通し番号のまま
    const list = h('div', { class: 'duty-list trip-list' });
    const orderBtn = h('button', { class: 'btn ghost small trip-order', type: 'button', onclick: () => { tripOrder = tripOrder === 'asc' ? 'desc' : 'asc'; try { localStorage.setItem('cablink_trip_order', tripOrder); } catch { /* 使えなくてもよい */ } drawRows(); } });
    const drawRows = () => {
      const rows = done.map((t, i) => [t, i + 1]);
      if (tripOrder !== 'asc') rows.reverse();
      orderBtn.textContent = tripOrder === 'asc' ? '⇅ 古い順' : '⇅ 新しい順';
      orderBtn.title = tripOrder === 'asc' ? '押すと新しい順に並べます' : '押すと古い順に並べます';
      setKids(list, rows.map(([t, no]) => tripRow(t, no)));
    };
    const tripRow = (t, no) => h('button', { class: 'duty-row trip-row', type: 'button', onclick: () => settleDialog(t, false, onChange) },
        h('span', { class: 'trip-no', title: `${no}番目の営業` }, no > 99 ? '99+' : String(no)),
        h('span', { class: 'duty-row-date' }, dutyHM(t.started_at)),
        t.outcome ? h('span', { class: 'duty-row-time' }, h('span', { class: 'tag trip-outcome' }, tripOutcomeLabel(t)))
          : nm ? h('span', { class: 'duty-row-time' }, `${dutyHM(t.started_at)}〜${dutyHM(t.ended_at)}`,
            t.dispatch_type ? h('span', { class: 'tag soft' }, t.dispatch_type) : null)
          : h('span', { class: 'duty-row-time' },
            t.charge_cash != null || t.charge_uncollected != null ? `${t.total.toLocaleString()}円` : h('span', { class: 'trip-unset' }, '未入力'),
            t.dispatch_type ? h('span', { class: 'tag soft' }, t.dispatch_type) : null,
            dutyPayLabel(t) ? h('span', { class: 'tag soft' }, dutyPayLabel(t)) : null),
        h('span', { class: 'duty-row-sub' }, [shortAddr(t.start_address), shortAddr(t.end_address)].filter(Boolean).join(' → ') || (nm ? dutyDur(Math.round((dutyDate(t.ended_at).getTime() - dutyDate(t.started_at).getTime()) / 60000)) : `${dutyHM(t.started_at)}〜${dutyHM(t.ended_at)}`)));
    drawRows();
    return h('div', { class: 'stack' },
      h('div', { class: 'trip-list-head' }, h('h3', {}, nm ? `営業の記録（${done.length}回）` : `営業の記録（${done.length}回・${head}）`), done.length > 1 ? orderBtn : null),
      list);
  }

  // 清算の入力（営業終了のすぐあと）・あとからの修正
  // pickKind：キャンセル・誤操作のボタンから来たとき。記録の種類を選ぶまで保存できない
  function settleDialog(t, justEnded, onChange, pickKind) {
    const opts = (data && data.trip_options) || { dispatch_types: [], payments: [] };
    const chipGroup = (list, current) => {
      let value = current || '';
      const btns = list.map((v) => h('button', {
        class: 'chip-btn' + (v === value ? ' on' : ''), type: 'button', 'aria-pressed': v === value ? 'true' : 'false',
        onclick: () => { value = value === v ? '' : v; btns.forEach((b) => { const on = b.textContent === value; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }); },
      }, v));
      return { el: h('div', { class: 'chip-group' }, btns), get: () => value };
    };
    const toggle = (label, on) => {
      const b = h('button', { class: 'chip-btn' + (on ? ' on' : ''), type: 'button', 'aria-pressed': on ? 'true' : 'false', onclick: () => { b.classList.toggle('on'); b.setAttribute('aria-pressed', b.classList.contains('on') ? 'true' : 'false'); applyFees(); } }, label);
      return b;
    };
    const money = (v, label) => h('input', { type: 'text', inputmode: 'numeric', maxlength: 9, value: v ?? '', placeholder: '0', 'aria-label': label, class: 'money-input' });
    const dispatch = chipGroup(opts.dispatch_types, t.dispatch_type);
    const fees = opts.fees || { pickup: 0, time: 0, car: 0, time_car_single: true };
    const feeText = (n) => (n ? `（+${n.toLocaleString()}円）` : '');
    const fPickup = toggle(`迎車料あり${feeText(fees.pickup)}`, t.pickup_fee);
    const fTime = toggle(`時間指定あり${feeText(fees.time)}`, t.time_designated);
    const fCar = toggle(`車種指定あり${feeText(fees.car)}`, t.car_designated);
    // 料金（お客様から頂く総額）を、現収（現金）と未収に分けて入れる。未収があるときは支払い方法を1つ選ぶ（現金以外）
    const cashIn = money(t.charge_cash, '料金（現収）');
    const uncIn = money(t.charge_uncollected, '料金（未収）');
    const payment = chipGroup(opts.payments.filter((p) => p !== '現金'), t.charge_uncollected ? t.payment : '');
    const payBox = h('div', { class: 'stack unc-pay' }, h('label', {}, '未収の支払い方法（1つ選ぶ）'), payment.el);
    const chargeTotal = h('b', {});
    const fareOut = h('b', {});
    const fareNote = h('p', { class: 'settle-fare-warn', hidden: true }, '内訳の合計が料金より大きくなっています。料金を確かめてください。');
    const desig = money(t.designation_fee, '指定料他');
    // 迎車・時間指定・車種指定を押すと、設定の額を「指定料他」に足す（外すと引く）。手で足した分はそのまま残す。
    // 時間指定と車種指定が両方のときは、設定により一方（高いほう）だけ足す（サーバーの trip_designation_amount と同じ計算）
    const feeAmount = () => {
      const on = (b) => b.classList.contains('on');
      let sum = on(fPickup) ? fees.pickup : 0;
      if (on(fTime) && on(fCar) && fees.time_car_single) sum += Math.max(fees.time, fees.car);
      else sum += (on(fTime) ? fees.time : 0) + (on(fCar) ? fees.car : 0);
      return sum;
    };
    let lastFee = feeAmount();
    function applyFees() {
      const now = feeAmount();
      if (now === lastFee) return;
      const cur = Number(String(desig.value).replace(/[^0-9０-９]/g, '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))) || 0;
      const next = Math.max(0, cur - lastFee + now);
      desig.value = next ? String(next) : '';
      lastFee = now;
      recalc();
    }
    const etc = money(t.etc_fee, 'ETC');
    const other = money(t.other_fee, 'その他の金額');
    const tip = money(t.tip, 'チップ');
    // 料金の合計と、運賃（料金−指定料他−ETC−その他）をその場で出す
    const num = (el) => Number(String(el.value).replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/[^0-9]/g, '')) || 0;
    const recalc = () => {
      const total = num(cashIn) + num(uncIn);
      const fareV = total - num(desig) - num(etc) - num(other);
      chargeTotal.textContent = yen(total);
      fareOut.textContent = fareV < 0 ? '—' : yen(fareV);
      fareNote.hidden = fareV >= 0;
      payBox.hidden = num(uncIn) === 0;
    };
    [cashIn, uncIn, desig, etc, other].forEach((el) => el.addEventListener('input', recalc));
    // 営業の天気（営業を始めたときの勤務の天気が入っている。違えば直せる）
    const weatherPick = chipGroup(DUTY_WEATHER_LIST, t.weather);
    const memo = h('textarea', { rows: 2, maxlength: 400, placeholder: '顧客名・行き先など（任意）', 'aria-label': 'メモ' }, t.memo || '');
    const toInput = (s) => (s ? s.slice(0, 16).replace(' ', 'T') : '');
    const st = h('input', { type: 'datetime-local', value: toInput(t.started_at) });
    const en = h('input', { type: 'datetime-local', value: toInput(t.ended_at) });
    const sa = h('input', { type: 'text', maxlength: 120, value: t.start_address || '', placeholder: '住所（分からなければ空欄）' });
    const ea = h('input', { type: 'text', maxlength: 120, value: t.end_address || '', placeholder: '住所（分からなければ空欄）' });
    const moneyRow = (label, input) => h('label', { class: 'money-row' }, h('span', {}, label), input, h('span', {}, '円'));
    // 記録の種類：通常の営業／お客様都合迎車キャンセル／乗務員都合迎車キャンセル／メーター誤操作
    let kind = pickKind ? null : (t.outcome || '');
    const kindList = [['', '💴 通常の営業（清算する）'], ...Object.entries(TRIP_OUTCOMES).map(([k, v]) => [k, `${TRIP_OUTCOME_ICON[k]} ${v}`])];
    const kindBtns = kindList.map(([k, label]) => h('button', {
      class: 'chip-btn kind-btn', type: 'button', 'data-kind': k,
      onclick: () => { kind = k; drawKind(); },
    }, label));
    const misopBtns = TRIP_MISOP_ITEMS.map((v) => h('button', {
      class: 'chip-btn' + (t.misop_items && t.misop_items.includes(v) ? ' on' : ''), type: 'button', 'aria-pressed': t.misop_items && t.misop_items.includes(v) ? 'true' : 'false',
      onclick: (e) => { const b = e.currentTarget; b.classList.toggle('on'); b.setAttribute('aria-pressed', b.classList.contains('on') ? 'true' : 'false'); },
    }, v));
    const misopBox = h('div', { class: 'stack' }, h('h3', {}, '間違って押したもの（いくつでも）'), h('div', { class: 'chip-group' }, misopBtns));
    const memoHead = h('h3', {}, 'メモ');
    const kindNote = h('p', { class: 'hint' }, '');
    const paidPart = h('div', { class: 'stack' });
    function drawKind() {
      kindBtns.forEach((b) => { const on = b.dataset.kind === kind; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      const special = kind !== '' && kind != null;
      paidPart.hidden = kind !== '';
      misopBox.hidden = kind !== 'misop';
      memoHead.textContent = special ? 'コメント' : 'メモ';
      memo.placeholder = special ? '理由・状況など（任意）' : '顧客名・行き先など（任意）';
      kindNote.textContent = kind == null ? '記録の種類を選んでください。' : special ? '金額・支払い方法は入れません。営業回数に1件として数えます（売上・営業収入・実車時間には入りません）。' : '';
      kindNote.hidden = !kindNote.textContent;
    }
    // 金額を入力しないモードでは、金額の入力欄（料金・内訳・チップ・指定料のトグル）は出さない。配車の種類は出す
    const nmSettle = noMoney();
    setKids(paidPart, [
      h('h3', {}, '配車の種類'), dispatch.el,
      ...(nmSettle ? [] : [
        h('div', { class: 'chip-group' }, fPickup, fTime, fCar),
        h('h3', {}, '料金（お客様から頂いた総額）'),
        h('label', { class: 'money-row charge-row' }, h('span', {}, '現収', h('small', {}, '💴 現金')), cashIn, h('span', {}, '円')),
        h('label', { class: 'money-row charge-row' }, h('span', {}, '未収', h('small', {}, 'カード・券など')), uncIn, h('span', {}, '円')),
        payBox,
        h('p', { class: 'settle-total' }, '料金 合計 ', chargeTotal),
        h('h3', {}, '料金の内訳'),
        moneyRow('指定料他', desig), moneyRow('ETC', etc), moneyRow('その他', other),
        h('p', { class: 'settle-fare' }, '運賃（自動計算） ', fareOut, h('small', {}, '＝料金−指定料他−ETC−その他')),
        fareNote,
        fees.pickup || fees.time || fees.car ? h('p', { class: 'hint settle-fee-note' }, '迎車・時間指定・車種指定を押すと、決められた額が「指定料他」に入ります。' + (fees.time_car_single && fees.time && fees.car ? '時間指定と車種指定が両方のときは、一方の料金だけ入ります。' : '')) : null,
        h('h3', {}, 'チップ'),
        moneyRow('チップ', tip),
        h('p', { class: 'hint settle-fee-note' }, 'チップは料金・売上・営業収入には入れず、合計だけを集計・帳票に出します。'),
      ]),
    ]);
    const content = h('div', { class: 'stack settle' },
      h('p', { class: 'settle-when' }, `${dutyMD(t.started_at)} ${dutyHM(t.started_at)}〜${dutyHM(t.ended_at)}`,
        t.start_address || t.end_address ? h('br') : null, [shortAddr(t.start_address), shortAddr(t.end_address)].filter(Boolean).join(' → ')),
      h('h3', {}, '記録の種類'), h('div', { class: 'chip-group kind-group' }, kindBtns), kindNote,
      misopBox,
      paidPart,
      memoHead, memo,
      h('details', { class: 'settle-more' }, h('summary', {}, '日時・住所・天気を直す'),
        h('div', { class: 'stack' }, h('label', {}, '営業開始'), st, sa, h('label', {}, '営業終了'), en, ea, h('label', {}, '天気'), weatherPick.el)),
      justEnded ? null : h('button', {
        class: 'link danger', type: 'button',
        onclick: async () => {
          if (!(await confirmDialog('営業の削除', 'この営業の記録を削除します。よろしいですか？', '削除する', true))) return;
          const d = await post('trip_delete', { id: t.id });
          if (d) { document.querySelectorAll('dialog.settle-dialog[open]').forEach((x) => { x.close(); x.remove(); }); toast('削除しました'); if (onChange) onChange(); }
        },
      }, 'この営業の記録を削除'));
    drawKind();
    openDialog(pickKind ? '🚫 キャンセル・メーター誤操作' : justEnded ? '💴 清算の入力' : '営業の記録', content, (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: () => { close(); if (justEnded) window.scrollTo({ top: 0, behavior: 'smooth' }); } }, justEnded ? 'あとで入力' : 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          if (kind == null) { toast('記録の種類を選んでください', true); return; }
          if (kind) {
            const items = misopBtns.filter((b) => b.classList.contains('on')).map((b) => b.textContent);
            if (kind === 'misop' && !items.length) { toast('間違って押したものを選んでください', true); misopBox.scrollIntoView({ block: 'center' }); return; }
            const d = await post('trip_save', {
              id: t.id, outcome: kind, misop_items: items, memo: memo.value, weather: weatherPick.get(),
              started_at: st.value, ended_at: en.value, start_address: sa.value, end_address: ea.value,
            });
            if (d) { close(); toast(`${TRIP_OUTCOMES[kind]}として保存しました`); if (onChange) onChange(); else window.scrollTo({ top: 0, behavior: 'smooth' }); }
            return;
          }
          if (num(uncIn) > 0 && !payment.get()) { toast('料金（未収）の支払い方法を選んでください', true); payBox.scrollIntoView({ block: 'center' }); return; }
          if (num(cashIn) + num(uncIn) - num(desig) - num(etc) - num(other) < 0) { toast('内訳の合計が料金より大きくなっています', true); return; }
          const d = await post('trip_save', {
            id: t.id, settled: 1, outcome: '', dispatch_type: dispatch.get(), payment: num(uncIn) > 0 ? payment.get() : '',
            pickup_fee: fPickup.classList.contains('on'), time_designated: fTime.classList.contains('on'), car_designated: fCar.classList.contains('on'),
            charge_cash: cashIn.value, charge_uncollected: uncIn.value,
            designation_fee: desig.value, etc_fee: etc.value, other_fee: other.value, tip: tip.value, weather: weatherPick.get(), memo: memo.value,
            started_at: st.value, ended_at: en.value, start_address: sa.value, end_address: ea.value,
          });
          if (d) {
            close();
            toast('保存しました');
            if (onChange) onChange();
            // 次の「営業開始」をすぐ押せるよう、画面のいちばん上に戻る
            else window.scrollTo({ top: 0, behavior: 'smooth' });
          }
        },
      }, '保存'),
    ], 'duty-dialog settle-dialog');
    recalc();
    if (justEnded && !pickKind && !nmSettle) setTimeout(() => cashIn.focus(), 100);
  }

  // 過去の勤務：勤務の内容と、その勤務の営業の一覧（営業はここから直せる）
  async function detailDialog(d) {
    const box2 = h('div', { class: 'stack' });
    let closeFn = () => {};
    const fill = async () => {
      const r = await run(() => dutyApi('duty_detail', { params: { id: d.id } }));
      if (!r) return;
      const x = r.duty;
      setKids(box2,
        h('p', { class: 'settle-when' }, `${dutyMD(x.started_at)} ${dutyHM(x.started_at)} 〜 ${dutyMD(x.ended_at)} ${dutyHM(x.ended_at)}`),
        h('p', { class: 'duty-weather-past' }, `天気：${x.weather ? `${DUTY_WEATHER_ICON[x.weather] || ''} ${x.weather}` : '未入力'}`,
          h('button', { class: 'link', type: 'button', onclick: () => weatherDialog(x, true, fill) }, x.weather ? '変更' : '選ぶ')),
        summaryView(r.summary, noMoney()),
        exportButtons(r),
        h('button', { class: 'btn ghost small', type: 'button', onclick: () => { closeFn(); editDialog(x); } }, '出庫・帰庫・休憩を直す'),
        memoSection(r.memos, fill),
        tripList(r.trips, fill, r.summary) || h('p', { class: 'hint' }, 'この勤務の営業の記録はありません。'),
        x.open ? null : h('button', { class: 'link danger purge-link', type: 'button', onclick: () => purgeDay(x, closeFn) }, `🗑 この日（${dutyMD(x.started_at)}）の記録を削除`));
    };
    const dlg = openDialog(`勤務（${dutyMD(d.started_at)}）`, box2, (close) => { closeFn = close; return [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')]; }, 'duty-dialog');
    // 営業を直したかもしれないので、閉じたら月の集計を読み直す
    dlg.addEventListener('close', () => { if (mode === 'month') loadMonth(); });
    fill();
  }

  function recentList() {
    if (!data.recent.length) return null;
    return h('div', { class: 'stack' },
      h('h3', {}, 'これまでの勤務'),
      // 番号は、並んでいる勤務の古い順の通し番号（営業の記録と同じく、枠の左上に出す）
      h('div', { class: 'duty-list trip-list' }, data.recent.map((d, i) => h('button', { class: 'duty-row numbered', type: 'button', onclick: () => detailDialog(d) },
        h('span', { class: 'trip-no', title: `${data.recent.length - i}番目の勤務` }, String(data.recent.length - i)),
        h('span', { class: 'duty-row-date' }, dutyMD(d.started_at)),
        h('span', { class: 'duty-row-time' }, `${dutyHM(d.started_at)}〜${dutyMD(d.ended_at) === dutyMD(d.started_at) ? '' : dutyMD(d.ended_at) + ' '}${dutyHM(d.ended_at)}`),
        h('span', { class: 'duty-row-sub' }, `拘束 ${dutyDur(d.worked_minutes)}・休憩 ${dutyDur(d.break_minutes)}${d.distance != null ? `・${d.distance.toLocaleString()}km` : ''}`)))));
  }

  // 出庫
  // 「出庫する」を押したとき：勤務はスマホごとではなく乗務員ごとなので、まずサーバーの最新の状態を確かめる。
  // ほかのスマホで出庫していたら（この画面が古いままなら）、出庫中の勤務をどうするかを選んでもらう
  async function startPress() {
    const fresh = await run(() => dutyApi('duty_status'));
    if (!fresh) return;
    data = fresh;
    skew = dutyDate(fresh.now).getTime() - Date.now();
    if (fresh.open) { draw(); alreadyOpenDialog(fresh.open); return; }
    startDialog();
  }
  function alreadyOpenDialog(o) {
    const today = data.now.slice(0, 10);
    const oldDay = o.work_date !== today;   // 前の日に帰庫を押し忘れていたとき
    openDialog('すでに出庫中です', h('div', { class: 'stack same-day' },
      h('p', {}, 'ほかのスマホで出庫中です（または、この画面が古いままでした）。勤務はスマホごとではなく、乗務員ごとに記録しています。'),
      h('p', { class: 'same-day-prev' }, `${dutyMD(o.started_at)} ${dutyHM(o.started_at)} 出庫（勤務中）`, h('br'),
        data.trip ? '🚖 実車中の営業があります' : `営業 ${data.trips.filter((t) => !t.open).length}回`),
      h('button', { class: 'btn primary wide same-day-btn', type: 'button', onclick: (e) => { e.currentTarget.closest('dialog').close(); e.currentTarget.closest('dialog')?.remove(); window.scrollTo({ top: 0, behavior: 'smooth' }); toast('出庫中の勤務を表示しました。このスマホで続けられます'); } },
        'このスマホで勤務を続ける', h('small', {}, 'いまの勤務をこのスマホに表示します。ほかのスマホと同じ勤務なので、どちらで押しても記録されます')),
      oldDay ? h('button', { class: 'btn ghost wide same-day-btn', type: 'button', onclick: async (e) => {
        const dlg = e.currentTarget.closest('dialog');
        if (!(await confirmDialog('前の勤務を帰庫する', `${dutyMD(o.started_at)} ${dutyHM(o.started_at)} から出庫中の勤務を、いまの時刻で帰庫にします。${data.trip ? '実車中の営業は、営業終了にします（清算はあとから入れられます）。' : ''}\n帰庫の時刻は、あとから「これまでの勤務」→「出庫・帰庫・休憩を直す」で直せます。`, '帰庫して出庫へ進む'))) return;
        const r = await post('duty_end', {});
        if (!r) return;
        dlg.close(); dlg.remove();
        toast('前の勤務を帰庫にしました');
        startDialog();
      } }, '前の勤務を帰庫して、新しく出庫する', h('small', {}, `${dutyMD(o.started_at)} の帰庫を押し忘れていたとき`)) : null,
      oldDay ? null : h('p', { class: 'hint' }, '同じ日の勤務なので、このスマホで続けてください。仕事を終えるときは「帰庫する」を押してください。')), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, '閉じる'),
    ], 'duty-dialog');
  }

  function startDialog() {
    const at = h('input', { type: 'datetime-local', value: dutyInputValue(new Date(nowMs())), 'aria-label': '出庫時刻' });
    const odo = h('input', { type: 'text', inputmode: 'numeric', maxlength: 7, placeholder: '例：123456', 'aria-label': 'オドメーター' });
    const preview = h('p', { class: 'duty-preview' });
    const update = () => {
      const d = at.value ? new Date(at.value) : null;
      if (!d || Number.isNaN(d.getTime())) { preview.textContent = ''; return; }
      const due = new Date(d.getTime() + data.restraint_minutes * 60000);
      preview.textContent = `帰庫期限：${dutyMD(dutyInputValue(due).replace('T', ' '))} ${pad2d(due.getHours())}:${pad2d(due.getMinutes())}`;
    };
    at.addEventListener('input', update);
    update();
    openDialog('出庫', h('div', { class: 'stack' },
      h('label', {}, '出庫時刻'), at,
      h('label', {}, 'オドメーター（km・任意）'), withClear(odo),
      h('p', { class: 'hint odo-note' }, '※オドメーターを入力するとキロ営収を計算します'),
      preview), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', { class: 'btn primary', type: 'button', onclick: async () => {
        const body = { started_at: at.value, odo_start: odo.value };
        // 同じ日に帰庫済みの勤務があれば、続きにするか・消して新しく始めるかを選んでもらう
        const date = (at.value || dutyInputValue(new Date(nowMs()))).slice(0, 10);
        const prev = data.recent.find((d) => d.work_date === date && d.ended_at);
        if (prev) {
          const choice = await sameDayDialog(prev);
          if (!choice) return;
          if (choice === 'replace') {
            const md = dutyMD(prev.started_at);
            if (!(await purgeConfirm('前回の記録を削除して出庫', `${md}（出庫した日）の記録`,
              [`${md}の勤務（出庫・帰庫・休憩・天気）`, `${md}の営業（乗車地・降車地・金額・チップ・メモ）`]))) return;
            body.mode = 'replace';
          } else {
            body.mode = 'continue';
            body.continue_id = prev.id;
          }
        }
        const d = await post('duty_start', body);
        if (!d) {
          // 出庫画面を開いている間に、ほかのスマホで出庫されていたとき
          const fresh = await dutyApi('duty_status').catch(() => null);
          if (fresh && fresh.open) { data = fresh; close(); draw(); alreadyOpenDialog(fresh.open); }
          return;
        }
        if (d) {
          close();
          toast(d.continued ? '前回の勤務の続きとして出庫しました' : d.purged ? `前回の記録を削除して出庫しました（営業 ${d.purged.trips}件を削除）` : '出庫しました');
          // 今いる場所の今日の天気を、気象庁の予報から自動で入れる（取れなければ「本日の天気は？」から選んでもらう）
          if (!(d.open && d.open.weather)) fetchWeather(true);
        }
      } }, '出庫する'),
    ], 'duty-dialog');
  }

  // 同じ日に帰庫済みの勤務があるときの選択（続きにする／消して新しく始める／やめる）
  async function sameDayDialog(prev) {
    const r = await run(() => dutyApi('duty_detail', { params: { id: prev.id } }));
    const s = r && r.summary;
    const md = dutyMD(prev.started_at);
    return new Promise((resolve) => {
      let done = false;
      let close = () => {};
      const pick = (v, closeFn) => { done = true; resolve(v); closeFn(); };
      const dlg = openDialog('同じ日の勤務があります', h('div', { class: 'stack same-day' },
        h('p', {}, `${md} は、すでに次の勤務を記録しています。`),
        h('p', { class: 'same-day-prev' }, `${dutyHM(prev.started_at)} 出庫 〜 ${dutyHM(prev.ended_at)} 帰庫`, h('br'),
          s ? (noMoney() ? `営業 ${s.trips}回` : `営業 ${s.trips}回・営業収入 ${yen(s.revenue)}`) : ''),
        h('p', {}, '今回の出庫をどうしますか？'),
        h('button', { class: 'btn primary wide same-day-btn', type: 'button', onclick: () => pick('continue', () => close()) },
          '前回の続きとして記録する', h('small', {}, '前回の営業はそのまま。今回の営業を同じ日の記録に足していきます（帰庫から今回の出庫までは休憩として残します）')),
        h('button', { class: 'btn danger wide same-day-btn', type: 'button', onclick: () => pick('replace', () => close()) },
          '前回の記録を削除して新しく始める', h('small', {}, '前回の勤務と営業を消してから出庫します（消した記録は元に戻せません）'))), (c) => {
        close = c;
        return [h('button', { class: 'btn ghost', type: 'button', onclick: () => pick(null, c) }, 'やめる')];
      }, 'duty-dialog');
      dlg.addEventListener('close', () => { if (!done) resolve(null); });
    });
  }

  // 帰庫（出庫のときにオドメーターを入れていたら、帰庫のときの値も入れてもらう）
  function endDialog(o) {
    const at = h('input', { type: 'datetime-local', value: dutyInputValue(new Date(nowMs())), 'aria-label': '帰庫時刻' });
    const odo = h('input', { type: 'text', inputmode: 'numeric', maxlength: 7, placeholder: o.odo_start != null ? `出庫時 ${o.odo_start}km` : '入れなくてもよい', 'aria-label': 'オドメーター' });
    openDialog('帰庫', h('div', { class: 'stack' },
      h('label', {}, '帰庫時刻'), at,
      h('label', {}, 'オドメーター（km' + (o.odo_start != null ? '' : '・任意') + '）'), withClear(odo),
      o.odo_start != null ? h('p', { class: 'duty-hint' }, `出庫のときにオドメーター（${o.odo_start.toLocaleString()}km）を入れています。いまの値を入れてください。`) : null,
      o.on_break ? h('p', { class: 'hint' }, '休憩中です。帰庫すると休憩も終わります。') : null), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          if (o.odo_start != null && !odo.value.trim() && !(await confirmDialog('オドメーター', '帰庫のときのオドメーターが入っていません。入れずに帰庫しますか？（あとから「これまでの勤務」で直せます）', '入れずに帰庫'))) return;
          const d = await post('duty_end', { ended_at: at.value, odo_end: odo.value });
          if (!d) return;
          close();
          const f = d.finished;
          // その日のまとめ（営業の一覧は、過去の勤務の画面で見られる）。
          // スマホに保存しているときは、まとめを閉じたら（「×」で閉じたときも）、その日の営業を含めたバックアップの保存へ進む
          const local = dutyIsLocal();
          const sumDlg = openDialog('おつかれさまでした', h('div', { class: 'stack' },
            h('p', { class: 'settle-when' }, `${dutyMD(f.started_at)} ${dutyHM(f.started_at)} 〜 ${dutyMD(f.ended_at)} ${dutyHM(f.ended_at)}`),
            summaryView(d.finished_summary, noMoney()),
            exportButtons({ duty: f, id: f.id }),
            local ? h('p', { class: 'hint' }, '閉じると、きょうの営業を含めたバックアップの保存に進みます。') : null),
          (c2) => [h('button', { class: 'btn primary', type: 'button', onclick: c2 }, local ? '閉じてバックアップへ' : '閉じる')], 'duty-dialog');
          sumDlg.addEventListener('close', () => {
            window.scrollTo({ top: 0, behavior: 'smooth' });
            if (local) dutyBackupPrompt(state.session.user.id, `${dutyMD(f.started_at)} の勤務（営業 ${d.finished_summary.trips}回・営業収入 ${yen(d.finished_summary.revenue)}）を記録しました。スマホの故障・機種変更に備えて、バックアップを保存しておきましょう。`);
          });
        },
      }, '帰庫する'),
    ], 'duty-dialog');
  }

  // 帰庫前の通知の設定（最大2つ）
  function editAlarms() {
    const sel = (v) => h('select', {}, DUTY_ALARM_CHOICES.map((m) => h('option', { value: m, selected: m === v }, m ? `${dutyDur(m)}前` : 'なし')));
    const a1 = sel(data.alarms[0] || 0);
    const a2 = sel(data.alarms[1] || 0);
    openDialog('帰庫前の通知', h('div', { class: 'stack' },
      h('p', { class: 'hint' }, '帰庫期限の何分前に通知するかを、2つまで選べます。帰庫期限になったときにも通知します。'),
      h('label', {}, '1つめ'), a1, h('label', {}, '2つめ'), a2,
      h('p', { class: 'hint' }, '通知は少し遅れることがあります（数分）。スマホの通知がオンになっている必要があります。')), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', { class: 'btn primary', type: 'button', onclick: async () => { if (await post('duty_alarm_save', { minutes: [a1.value, a2.value].map(Number).filter(Boolean) })) { close(); toast('通知の設定を保存しました'); } } }, '保存'),
    ], 'duty-dialog');
  }

  // あとからの修正（出庫・帰庫・オドメーター・休憩）・削除
  function editDialog(d) {
    const toInput = (s) => (s ? s.slice(0, 16).replace(' ', 'T') : '');
    const st = h('input', { type: 'datetime-local', value: toInput(d.started_at) });
    const en = d.open ? null : h('input', { type: 'datetime-local', value: toInput(d.ended_at) });
    const o1 = h('input', { type: 'text', inputmode: 'numeric', maxlength: 7, value: d.odo_start ?? '' });
    const o2 = d.open ? null : h('input', { type: 'text', inputmode: 'numeric', maxlength: 7, value: d.odo_end ?? '' });
    const breaksBox = h('div', { class: 'stack' });
    const rows = [];
    const addRow = (b) => {
      const bs = h('input', { type: 'datetime-local', value: toInput(b && b.started_at), 'aria-label': '休憩の開始' });
      const be = h('input', { type: 'datetime-local', value: toInput(b && b.ended_at), 'aria-label': '休憩の終了' });
      const row = h('div', { class: 'duty-break-row' }, bs, h('span', {}, '〜'), be,
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'この休憩を消す', title: 'この休憩を消す', onclick: () => { row.remove(); rows.splice(rows.indexOf(item), 1); } }, svgIcon('trash')));
      const item = { bs, be };
      rows.push(item);
      breaksBox.append(row);
    };
    d.breaks.forEach(addRow);
    openDialog(`勤務の修正（${dutyMD(d.started_at)}）`, h('div', { class: 'stack' },
      h('label', {}, '出庫時刻'), st,
      en ? [h('label', {}, '帰庫時刻'), en] : null,
      h('label', {}, '出庫時のオドメーター（km）'), o1,
      o2 ? [h('label', {}, '帰庫時のオドメーター（km）'), o2] : null,
      h('label', {}, '休憩'), breaksBox,
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => addRow(null) }, '＋ 休憩を足す'),
      d.open ? null : h('button', {
        class: 'link danger', type: 'button',
        onclick: async () => {
          if (!(await confirmDialog('勤務の削除', `${dutyMD(d.started_at)} の勤務の記録を削除します。よろしいですか？`, '削除する', true))) return;
          if (await post('duty_delete', { id: d.id })) { document.querySelectorAll('dialog[open]').forEach((x) => { x.close(); x.remove(); }); toast('削除しました'); }
        },
      }, 'この勤務の記録を削除')), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          const body = { id: d.id, started_at: st.value, odo_start: o1.value, breaks: rows.map((r) => ({ started_at: r.bs.value, ended_at: r.be.value })) };
          if (en) { body.ended_at = en.value; body.odo_end = o2.value; }
          if (await post('duty_save', body)) { close(); toast('保存しました'); }
        },
      }, '保存'),
    ], 'duty-dialog');
  }

  load();
  if (mode === 'month') loadMonth();
  // ほかのスマホで出庫・帰庫・営業をしたときに、この画面が古いままにならないよう、サーバーから読み直す
  // （入力の途中で変わらないよう、画面に何か開いているときは読み直さない。通信が切れていてもエラーは出さない）
  const quietReload = async () => {
    if (state.view !== 'duty' || mode !== 'today' || document.querySelector('dialog[open]') || document.visibilityState !== 'visible') return;
    try {
      const d = await dutyApi('duty_status');
      if (state.view !== 'duty' || document.querySelector('dialog[open]')) return;
      data = d;
      skew = dutyDate(d.now).getTime() - Date.now();
      draw();
    } catch { /* 次の回にまた読み直す */ }
  };
  if (dutyVisHandler) document.removeEventListener('visibilitychange', dutyVisHandler);
  dutyVisHandler = () => { if (document.visibilityState === 'visible') quietReload(); };
  document.addEventListener('visibilitychange', dutyVisHandler);
  // 帰庫までの残りを30秒ごとに書き直し、1分ごとにサーバーから読み直す（ほかの画面へ移ったら止める）
  let tick = 0;
  dutyTimer = setInterval(() => {
    if (state.view !== 'duty' || !state.session) { clearInterval(dutyTimer); return; }
    tick++;
    if (tick % 2 === 0) { quietReload(); return; }
    if (mode === 'today' && data && data.open && !document.querySelector('dialog[open]')) draw();
  }, 30000);
}

function viewCrew(view) {
  const list = h('section', { class: 'msg-list', 'aria-live': 'polite' });
  const note = h('p', { class: 'hint' },
    '運行管理者グループとのやり取りです。ここでのやり取りは他の乗務員からは見えません。',
    `メッセージと添付は${state.session.retention_days}日後に自動で削除されます。`);
  const load = () => run(async () => {
    const d = await api('timeline');
    drawMessages(list, d.messages, 'crew', 'メッセージはまだありません。');
    if (d.messages.some((m) => !m.is_mine && !m.read_at) && document.visibilityState === 'visible') {
      await api('mark_read', { method: 'POST', body: {} });
      state.unread = 0;
      document.title = BASE_TITLE;
    }
  });
  refreshHook = load;
  const banner = h('div', {});
  // 送信先：画面を開き直すと「標準設定」に戻る。続けて送る間は選んだままにする。
  const targets = state.session.send_targets || [{ value: 'default', label: '標準設定' }];
  if (!targets.some((t) => t.value === state.crewSendTo)) state.crewSendTo = 'default';
  const sendTo = h('select', {
    id: 'send-to', class: 'send-to-select',
    onchange: () => { state.crewSendTo = sendTo.value; },
  }, targets.map((t) => h('option', { value: t.value, selected: t.value === state.crewSendTo }, t.label)));
  const sendToTool = targets.length > 1
    ? h('div', { class: 'send-to' }, h('label', { for: 'send-to' }, '送信先：'), sendTo)
    : null;
  view.append(banner, note, list, composer('運行管理者へのメッセージ', async (fd) => {
    fd.append('to', state.crewSendTo || 'default');
    const r = await api('send_to_admins', { form: fd });
    await load();
    return r;
  }, sendToTool));
  setupBanner().then((b) => banner.replaceWith(b));
  load();
}

// ---- 小さなポップアップメニュー（一覧の「⋮」など） ----
function closeFloatingMenu() {
  document.querySelectorAll('.floating-menu').forEach((m) => m.remove());
  document.removeEventListener('keydown', onMenuKey);
}

function onMenuKey(e) {
  if (e.key === 'Escape') closeFloatingMenu();
}

// ---- トーク画面の幅の調整（横長の画面） ----
// ・中央の分け目をドラッグ：一覧の幅を変える（矢印キーでも。ダブルクリックで元に戻す）
// ・一覧の見出しの境目をドラッグ：列の幅を変える（ダブルクリックで全部の列を元に戻す）
// どちらもこの端末のブラウザに記憶する（LocalStorage。使えなければ記憶しないだけ）
const LIST_W_KEY = 'cablink.threadListW';
const COLS_KEY = 'cablink.threadCols';
let onThreadLayoutResize = null;
window.addEventListener('resize', () => { if (onThreadLayoutResize) onThreadLayoutResize(); });

function storeGet(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
}
function storeSet(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (e) { /* 記憶できなくても動く */ }
}

// ドラッグの共通処理：押した位置からの横の移動量を onMove(dx) に渡す
function dragX(e, handle, onMove, onEnd) {
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const startX = e.clientX;
  handle.classList.add('dragging');
  document.body.classList.add('resizing');
  const move = (ev) => onMove(ev.clientX - startX);
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    handle.classList.remove('dragging');
    document.body.classList.remove('resizing');
    onEnd();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

function threadSplitter(view, side, onResize) {
  const MIN_LIST = 300;   // 一覧の最小幅
  const MIN_PANE = 320;   // 内容の最小幅
  const clamp = (w) => Math.round(Math.max(MIN_LIST, Math.min(w, view.clientWidth - MIN_PANE)));
  const set = (w) => {
    if (w === null) side.style.removeProperty('--thread-list-w');
    else side.style.setProperty('--thread-list-w', `${clamp(w)}px`);
    el.setAttribute('aria-valuenow', String(Math.round(side.getBoundingClientRect().width)));
    onResize();
  };
  const save = () => storeSet(LIST_W_KEY, side.style.getPropertyValue('--thread-list-w') ? Math.round(side.getBoundingClientRect().width) : null);
  const el = h('div', {
    class: 'thread-splitter', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical',
    'aria-label': '一覧と内容の境目（左右の矢印キーで幅を変更）',
    title: 'ドラッグで一覧の幅を変更（ダブルクリックで元に戻す）',
    onpointerdown: (e) => {
      const startW = side.getBoundingClientRect().width;
      dragX(e, el, (dx) => set(startW + dx), save);
    },
    ondblclick: () => { set(null); storeSet(LIST_W_KEY, null); },
    onkeydown: (e) => {
      const step = e.shiftKey ? 60 : 20;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      set(side.getBoundingClientRect().width + (e.key === 'ArrowRight' ? step : -step));
      save();
    },
  });
  // 記憶した幅を当てはめる（画面の幅 view は表示済みなので、すぐ計算できる）
  const saved = Number(storeGet(LIST_W_KEY)) || 0;
  if (saved) set(saved);
  onThreadLayoutResize = () => {
    const w = Number(storeGet(LIST_W_KEY)) || 0;
    if (w && view.isConnected) set(w);
    else onResize();
  };
  return el;
}

// 列：乗務員CD・氏名・無線・勤務・状態・最終 の6列。先頭の●（8px）と、右端の余り（残りの幅）は変えない
function threadColumnResizer(side, colHead) {
  const DOT = 8;
  const GAP = 6;
  const MIN = 36;
  const COLS = 6;
  const cells = () => [...colHead.querySelectorAll('.col-cell')];
  // 列に使える幅：見出しの中身の幅から、●・列の間・行との差（行は左右の余白が8px多い）を引く
  const budget = () => colHead.clientWidth - 8 - 34 - 8 - DOT - GAP * (COLS + 1);
  const setVar = (ws) => side.style.setProperty('--thread-cols', `${DOT}px ${ws.map((w) => `${Math.round(w)}px`).join(' ')} minmax(0, 1fr)`);
  // 一覧が狭くなって入りきらないときは、広い列から順に縮めて収める（記憶した幅は変えない）
  const fit = (ws) => {
    const out = ws.slice();
    const room = budget();
    if (room <= 0) return out;
    let over = out.reduce((a, b) => a + b, 0) - room;
    while (over > 0.5) {
      const i = out.indexOf(Math.max(...out));
      if (out[i] <= MIN) break;
      const cut = Math.min(over, out[i] - MIN, Math.max(4, over / 2));
      out[i] -= cut;
      over -= cut;
    }
    return out;
  };
  return {
    apply() {
      const ws = storeGet(COLS_KEY);
      if (!Array.isArray(ws) || ws.length !== COLS || ws.some((w) => !(w >= MIN))) {
        side.style.removeProperty('--thread-cols');
        return;
      }
      if (colHead.clientWidth) setVar(fit(ws));
    },
    reset() {
      storeSet(COLS_KEY, null);
      side.style.removeProperty('--thread-cols');
    },
    start(e, index) {
      const handle = e.currentTarget;
      const ws = cells().map((c) => c.getBoundingClientRect().width);
      if (ws.length !== COLS) return;
      const start = ws[index];
      const room = budget();
      dragX(e, handle, (dx) => {
        const others = ws.reduce((a, b) => a + b, 0) - ws[index];
        ws[index] = Math.max(MIN, Math.min(start + dx, room - others));
        setVar(ws);
      }, () => storeSet(COLS_KEY, ws.map((w) => Math.round(w))));
    },
  };
}

// ---- 管理者：やり取り ----
function viewThreads(view) {
  const search = searchBox(() => drawList(), '乗務員を検索');
  const filters = h('div', { class: 'filter-chips', role: 'group', 'aria-label': '絞り込み' });
  const items = h('div', { class: 'thread-items' });
  const banner = h('div', {});
  const colHead = h('div', { class: 'thread-cols thread-colhead', role: 'row' });
  // 「ログイン中を上にまとめる」：どの列で並べ替えても、ログイン中の乗務員を先に出す（この端末に記憶。最初はオン）
  let onlineFirst = storeGet('cablink.onlineFirst') !== false;
  const onlineToggle = h('label', { class: 'online-first', title: 'オンにすると、ログイン中の乗務員を一覧の上にまとめます（ピン留めはさらにその上）' },
    h('input', { type: 'checkbox', class: 'switch', checked: onlineFirst, onchange: (e) => { onlineFirst = e.target.checked; storeSet('cablink.onlineFirst', onlineFirst); drawList(); } }),
    h('span', { class: 'lbl-full' }, 'ログイン中を上にまとめる'), h('span', { class: 'lbl-short' }, 'ログイン中を上に'));
  // 狭い・低い画面（運行ナビの枠の中など）では、絞り込みのボタンの代わりに選択欄を出して、検索と同じ行に並べる
  const filterSel = h('select', { class: 'thread-filter-select', 'aria-label': '絞り込み', onchange: () => { state.threadFilter = filterSel.value; drawList(); } });
  // 「ログイン中を上に」は検索欄と同じ行の右端に置く（1行分、一覧を広く見せる）
  const side = h('aside', { class: 'thread-list' }, banner,
    h('div', { class: 'thread-tools' }, search, filterSel, onlineToggle),
    h('div', { class: 'thread-filter-row' }, filters),
    colHead, items);
  // 並べ替え：最初は「未対応のある人 → 新しいやり取り順」（サーバーの並び）。見出しを押すと切り替わる
  const threadSort = { key: null, dir: 1 };
  const THREAD_COLS = [
    { key: 'code', label: '乗務員CD', value: (t) => t.code },
    { key: 'name', label: '氏名', value: (t) => t.name },
    { key: 'radio', label: '無線', value: (t) => t.radio_no || '' },
    { key: 'work', label: '勤務', value: (t) => t.work_type || '' },
    { key: 'status', label: '状態', value: (t) => -(t.pending * 1000 + t.unread * 10 + (t.online ? 1 : 0)) },
    { key: 'last', label: '最終', value: (t) => t.last_at || '', desc: true },
  ];
  // 並び順：①ピン留め ②（スイッチがオンなら）ログイン中 ③選んだ列（選んでいなければ、未対応のある人 → 新しいやり取り順）
  function sortThreads(list) {
    const col = THREAD_COLS.find((c) => c.key === threadSort.key);
    const empty = (v) => v === '' || v === null || v === undefined;
    const base = !col ? list.slice() : list.slice().sort((a, b) => {
      const x = col.value(a);
      const y = col.value(b);
      if (empty(x) || empty(y)) return empty(x) === empty(y) ? 0 : (empty(x) ? 1 : -1);
      const r = typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y));
      return r * threadSort.dir;
    });
    const rank = (t) => (t.pinned ? 0 : 2) + (onlineFirst && !t.online ? 1 : 0);
    return base.map((t, i) => [t, i]).sort((a, b) => (rank(a[0]) - rank(b[0])) || (a[1] - b[1])).map(([t]) => t);
  }
  function drawColHead() {
    colHead.replaceChildren(h('span', {}), ...THREAD_COLS.map((c, i) => {
      const active = threadSort.key === c.key;
      return h('span', { class: 'col-cell' }, h('button', {
        type: 'button', class: 'sort' + (active ? ' active' : ''), 'aria-sort': active ? (threadSort.dir > 0 ? 'ascending' : 'descending') : 'none',
        onclick: () => {
          if (active) threadSort.dir *= -1;
          else { threadSort.key = c.key; threadSort.dir = c.desc ? -1 : 1; }
          drawList();
        },
      }, c.label, h('span', { class: 'arrow', 'aria-hidden': 'true' }, active ? (threadSort.dir > 0 ? '▲' : '▼') : '')),
      h('span', {
        class: 'col-resizer', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': `「${c.label}」の列の幅`,
        title: 'ドラッグで列の幅を変更（ダブルクリックで全部の列を元の幅に戻す）',
        onpointerdown: (e) => colResize.start(e, i),
        ondblclick: () => colResize.reset(),
      }));
    }), h('span', {}));
    colResize.apply();
  }
  const pane = h('section', { class: 'thread-pane' }, h('p', { class: 'empty' }, '左の一覧から乗務員を選択してください。'));
  const colResize = threadColumnResizer(side, colHead);
  view.append(side, threadSplitter(view, side, () => colResize.apply()), pane);
  view.classList.toggle('open', !!state.threadId);
  setupBanner().then((b) => banner.replaceWith(b));
  let threads = [];
  let workTypes = [];
  let msgList = null;

  const FILTERS = () => [
    ['all', 'すべて', () => true],
    ['pinned', '📌 ピン留め', (t) => t.pinned],
    ['pending', '未対応', (t) => t.pending > 0],
    ['online', 'ログイン中', (t) => t.online],
    ...workTypes.map((w) => ['wt' + w.id, w.name, (t) => t.work_type_id === w.id]),
    // 全営業所が見える人は、営業所でも絞り込める（営業所が2つ以上のとき）
    ...(showOffice() ? (state.session.offices || []).map((o) => ['of' + o.id, `🏢${o.name}`, (t) => t.office_id === o.id]) : []),
  ];

  function drawList() {
    const q = search.value.trim();
    const defs = FILTERS();
    if (!defs.some(([k]) => k === state.threadFilter)) state.threadFilter = 'all';
    filters.replaceChildren(...defs.map(([key, label, fn]) => h('button', {
      type: 'button', class: key === state.threadFilter ? 'active' : '', 'aria-pressed': key === state.threadFilter ? 'true' : 'false',
      onclick: () => { state.threadFilter = key; drawList(); },
    }, `${label} ${threads.filter(fn).length}`)));
    filterSel.replaceChildren(...defs.map(([key, label, fn]) => h('option', { value: key }, `${label} ${threads.filter(fn).length}`)));
    filterSel.value = state.threadFilter;
    const test = defs.find(([k]) => k === state.threadFilter)[2];
    const rows = sortThreads(threads.filter((t) => test(t) && matchesSearch(t, q)));
    drawColHead();
    drawBackBadge();
    items.replaceChildren(...(rows.length ? rows.map((t) => h('div', { class: 'thread-row' + (t.id === state.threadId ? ' active' : '') + (t.pinned ? ' pinned' : ''), 'data-id': t.id },
      h('button', {
        type: 'button', class: 'thread-item thread-cols',
        onclick: () => { state.threadId = t.id; openThread(); },
      },
      h('span', { class: 'dot' + (t.online ? ' on' : ''), title: t.online ? 'ログイン中' : '未ログイン' }),
      h('span', { class: 'crew-code' }, t.pinned ? h('span', { class: 'pin-mark', title: 'ピン留め中', 'aria-label': 'ピン留め中' }, '📌') : null, t.code),
      h('span', { class: 'crew-name' }, t.name),
      h('span', {}, radioTag(t)),
      h('span', { class: 'col-work', title: showOffice() && t.office ? `${t.work_type || ''}・${t.office}` : null }, (t.work_type || '—') + (showOffice() && t.office ? `・${t.office}` : '')),
      h('span', { class: 'col-status' },
        t.unread ? h('span', { class: 'badge' }, t.unread) : null,
        t.pending ? h('span', { class: 'tag warn' }, '未対応') : null),
      h('small', { class: 'col-last' }, t.last_at ? fmtTime(t.last_at) : '')),
      h('button', {
        type: 'button', class: 'kebab-btn', title: 'トークのメニュー', 'aria-label': `${t.name}のトークのメニュー`, 'aria-haspopup': 'menu',
        onclick: (e) => { e.stopPropagation(); openThreadMenu(e.currentTarget, t, e); },
      }, '⋮')))
      : [h('p', { class: 'empty' }, '該当する乗務員はいません。')]));
  }

  // 一覧の「⋮」メニュー：ピン留め／既読にする／対応済みにする／トークを保存／トークを削除
  async function menuAction(fn, message) {
    const r = await run(fn);
    if (r === undefined) return;
    toast(message);
    await loadList();
    if (state.threadId) await loadThread();
  }
  function openThreadMenu(anchor, t, ev) {
    closeFloatingMenu();
    // 一覧の自動更新でボタンが作り直された直後は位置が取れないので、押した位置を使う
    let r = anchor.getBoundingClientRect();
    if (!r.width && ev) r = { right: ev.clientX, bottom: ev.clientY };
    const menu = h('div', { class: 'floating-menu', role: 'menu' },
      h('button', {
        type: 'button', role: 'menuitem',
        onclick: () => { closeFloatingMenu(); menuAction(() => api('thread_pin', { body: { user_id: t.id, pinned: !t.pinned } }), t.pinned ? 'ピン留めを外しました' : `${t.name} さんをピン留めしました（一覧のいちばん上に出ます）`); },
      }, t.pinned ? '📌 ピン留めを外す' : '📌 ピン留め'),
      h('button', {
        type: 'button', role: 'menuitem', disabled: !t.unread, title: '開かずに自分の未読の数字を消します（乗務員の画面には「既読」と出ません）',
        onclick: () => { closeFloatingMenu(); menuAction(() => api('thread_mark_read', { body: { user_id: t.id } }), '既読にしました（乗務員の画面には「既読」と出ません）'); },
      }, t.unread ? `✓ 既読にする（${t.unread}件）` : '✓ 既読にする（未読なし）'),
      h('button', {
        type: 'button', role: 'menuitem', disabled: !t.pending, title: '返信しなくてよいときに「未対応」の印を消します',
        onclick: () => { closeFloatingMenu(); menuAction(() => api('handle_thread', { body: { user_id: t.id } }), '対応済みにしました'); },
      }, t.pending ? '🙆 対応済みにする' : '🙆 対応済みにする（未対応なし）'),
      h('hr', { class: 'menu-sep' }),
      h('button', { type: 'button', role: 'menuitem', onclick: () => { closeFloatingMenu(); saveThread(t); } }, '💾 トークを保存'),
      h('button', { type: 'button', role: 'menuitem', class: 'danger', onclick: () => { closeFloatingMenu(); deleteThread(t); } }, '🗑 トークを削除'));
    document.body.append(menu);
    const top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8);
    menu.style.top = `${Math.max(8, top)}px`;
    menu.style.left = `${Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.querySelector('button').focus();
    setTimeout(() => {
      document.addEventListener('click', closeFloatingMenu, { once: true });
      document.addEventListener('keydown', onMenuKey);
    }, 0);
  }

  async function saveThread(t) {
    const d = await run(() => api('thread', { params: { user_id: t.id } }));
    if (!d) return;
    const crew = d.crew;
    const lines = [
      'CabLink トークの記録',
      `乗務員CD：${crew.code}　氏名：${crew.name}${crew.work_type ? '　勤務形態：' + crew.work_type : ''}`,
      '（各メッセージの送信者名のかっこ内は、送信したときの無線番号です）',
      `保存日時：${new Date().toLocaleString('ja-JP')}`,
      `件数：${d.messages.length}件（保存期間が過ぎて削除されたメッセージは含みません）`,
      '',
    ];
    for (const m of d.messages) {
      const from = m.sender_role === 'crew' ? m.sender_name : `${ROLE_LABEL[m.sender_role] || '運行管理者'}・${m.sender_name}`;
      const to = m.sender_role === 'crew' ? m.target_label : ({ all: '全乗務員', online: m.target_label, group: m.target_label, multi: m.target_label, user: crewLabel(crew) }[m.target_type] || m.target_label);
      lines.push('------------------------------------------------------------');
      lines.push(`${m.created_at}　${from} → ${to}${m.is_quick ? '　［定型文］' : ''}`);
      if (m.retracted_at) {
        lines.push('（このメッセージは取り消されました）');
      } else {
        if (m.body) lines.push(m.body);
        if (m.attachments.length) lines.push(`添付：${m.attachments.map((a) => a.name).join('、')}`);
      }
      if (m.sender_role === 'crew' && m.handled_at) lines.push(`（対応：${m.handled_by_name}）`);
    }
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n') + '\r\n'], { type: 'text/plain;charset=utf-8' }));
    const a = h('a', { href: url, download: `トーク_${crew.code}_${crew.name.replace(/[\\/:*?"<>|\s]/g, '')}_${stamp}.txt` });
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast('トークを保存しました（添付ファイルの中身は含みません）');
  }

  async function deleteThread(t) {
    const ok = await confirmDialog('トークの削除',
      `${t.code} ${t.name} さんとのトークを削除します。この乗務員が送ったメッセージと、この乗務員あての個別メッセージが、添付ファイルごと完全に消えます（乗務員の画面からも消えます）。全員・グループあての連絡は消えません。削除すると元に戻せません。よろしいですか？`,
      '削除する', true);
    if (!ok) return;
    const r = await run(() => api('thread_delete', { body: { user_id: t.id } }));
    if (!r) return;
    toast(`トークを削除しました（${r.deleted}件）`);
    if (state.threadId === t.id) await loadThread();
    await loadList();
  }

  async function loadList() {
    const d = await run(() => api('threads'));
    if (d) { threads = d.threads; drawList(); }
  }

  async function loadThread() {
    if (!state.threadId) return undefined;
    const d = await run(() => api('thread', { params: { user_id: state.threadId } }));
    if (d && msgList) drawMessages(msgList, d.messages, 'admin', 'この乗務員とのメッセージはありません。');
    return d;
  }

  // 「一覧へ戻る」ボタン：ほかの乗務員からの未読があれば件数を添える
  const backBadge = h('span', { class: 'back-badge', hidden: true });
  const backBtn = h('button', {
    class: 'back', type: 'button', 'aria-label': '乗務員の一覧へ戻る', title: '一覧へ戻る（端末の戻るボタン・左端から右へスワイプでも戻れます）',
    onclick: () => closeThread(),
  }, h('span', { class: 'back-arrow', 'aria-hidden': 'true' }, '‹'), '一覧へ戻る', backBadge);
  function drawBackBadge() {
    const others = threads.reduce((n, t) => n + (t.id === state.threadId ? 0 : (t.unread || 0)), 0);
    backBadge.hidden = others === 0;
    backBadge.textContent = others > 99 ? '99+' : String(others);
    backBtn.setAttribute('aria-label', others ? `乗務員の一覧へ戻る（ほかに未読${others}件）` : '乗務員の一覧へ戻る');
  }

  // fromPop：端末の戻るボタンで呼ばれたとき（履歴はもう戻っている）
  function closeThread(fromPop) {
    if (!fromPop && history.state && history.state.cablinkThread) { history.back(); return; } // popstate から閉じる
    const was = state.threadId;
    state.threadId = null;
    view.classList.remove('open');
    pane.replaceChildren(h('p', { class: 'empty' }, '左の一覧から乗務員を選択してください。'));
    msgList = null;
    drawList();
    // 戻ったら、さっきまで見ていた乗務員の行が見えるようにする
    const row = items.querySelector(`[data-id="${was}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }
  closeOpenThread = closeThread;

  // 画面の左端から右へスワイプしても戻る
  let swipe = null;
  pane.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    swipe = (e.touches.length === 1 && t.clientX < 40 && narrowScreen()) ? { x: t.clientX, y: t.clientY } : null;
  }, { passive: true });
  pane.addEventListener('touchend', (e) => {
    if (!swipe) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - swipe.x;
    const dy = Math.abs(t.clientY - swipe.y);
    swipe = null;
    if (dx > 80 && dy < 60) closeThread();
  }, { passive: true });

  async function openThread() {
    view.classList.add('open');
    // スマホでは、端末の戻るボタンで一覧へ戻れるよう履歴を1つ足す
    if (narrowScreen() && !(history.state && history.state.cablinkThread)) history.pushState({ cablinkThread: 1 }, '');
    msgList = h('section', { class: 'msg-list' });
    const title = h('h2', {});
    const id = state.threadId;
    drawBackBadge();
    pane.replaceChildren(
      h('div', { class: 'thread-head' },
        backBtn,
        title,
        h('button', {
          class: 'btn ghost small', type: 'button',
          onclick: () => run(async () => { await api('handle_thread', { body: { user_id: id } }); await loadThread(); await loadList(); }),
        }, '対応済みにする')),
      msgList,
      composer('この乗務員へのメッセージ', async (fd) => {
        fd.append('target_type', 'user');
        fd.append('target_id', id);
        const r = await api('send', { form: fd });
        await loadThread();
        await loadList();
        return r;
      }));
    const d = await loadThread();
    if (d) {
      title.classList.add('thread-title');
      title.replaceChildren(...crewHeading(d.crew), h('small', {}, d.crew.work_type || ''));
    }
    await loadList();
    schedulePoll(0);
  }

  refreshHook = () => { loadList(); loadThread(); };
  run(async () => { workTypes = (await api('work_types')).work_types; drawList(); });
  loadList();
  if (state.threadId) openThread();
}

// ---- 管理者：一斉・グループ送信 ----
// 送信する乗務員を選ぶ一覧（絞り込み・検索・まとめて選択）
function crewPicker() {
  const selected = new Set();
  let crew = [];
  let workTypes = [];
  let filter = 'all';
  const search = searchBox(() => draw(), '乗務員を検索');
  const chips = h('div', { class: 'filter-chips', role: 'group', 'aria-label': '絞り込み' });
  const count = h('strong', { class: 'pick-count', 'aria-live': 'polite' });
  const list = h('div', { class: 'pick-list' });
  const defs = () => [
    ['all', 'すべて', () => true],
    ['online', 'ログイン中', (t) => t.online],
    ...workTypes.map((w) => ['wt' + w.id, w.name, (t) => t.work_type_id === w.id]),
  ];
  // 並べ替え：見出しを押すとその列で並べ替え（もう一度押すと逆順）。最初は乗務員CDの順
  const sort = { key: 'code', dir: 1 };
  const workOrder = (t) => { const i = workTypes.findIndex((w) => w.id === t.work_type_id); return i === -1 ? 999 : i; };
  const PICK_COLS = [
    { key: 'sel', label: '選択', short: '✓', value: (t) => (selected.has(t.id) ? 0 : 1) },
    { key: 'online', label: 'ログイン', short: '●', value: (t) => (t.online ? 0 : 1) },
    { key: 'code', label: '乗務員CD', value: (t) => t.code },
    { key: 'name', label: '氏名', value: (t) => t.name },
    { key: 'radio', label: '無線', value: (t) => t.radio_no || '' },
    { key: 'work', label: '勤務', value: workOrder },
  ];
  const sortRows = (rows) => {
    const col = PICK_COLS.find((c) => c.key === sort.key);
    const empty = (v) => v === '' || v === null || v === undefined;
    return rows.slice().sort((a, b) => {
      const x = col.value(a);
      const y = col.value(b);
      let r;
      if (empty(x) || empty(y)) r = empty(x) === empty(y) ? 0 : (empty(x) ? 1 : -1); // 空欄（無線 未入力）は常に後ろ
      else r = (typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y))) * sort.dir;
      return r || collator.compare(a.code, b.code); // 同じ値の中は乗務員CDの順
    });
  };
  const head = h('div', { class: 'pick-cols pick-head', role: 'row' });
  const visible = () => {
    const test = defs().find(([k]) => k === filter)[2];
    return sortRows(crew.filter((t) => test(t) && matchesSearch(t, search.value.trim())));
  };
  function drawHead() {
    head.replaceChildren(...PICK_COLS.map((c) => {
      const active = sort.key === c.key;
      return h('button', {
        type: 'button', class: 'sort' + (active ? ' active' : ''), 'aria-sort': active ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none',
        title: `${c.label}で並べ替え`,
        onclick: () => {
          if (active) sort.dir *= -1;
          else { sort.key = c.key; sort.dir = 1; }
          draw();
        },
      }, c.short ? [h('span', { class: 'lbl-full' }, c.label), h('span', { class: 'lbl-short', 'aria-hidden': 'true' }, c.short)] : c.label,
      h('span', { class: 'arrow', 'aria-hidden': 'true' }, active ? (sort.dir > 0 ? '▲' : '▼') : ''));
    }));
  }
  function draw() {
    chips.replaceChildren(...defs().map(([key, label, fn]) => h('button', {
      type: 'button', class: key === filter ? 'active' : '', 'aria-pressed': key === filter ? 'true' : 'false',
      onclick: () => { filter = key; draw(); },
    }, `${label} ${crew.filter(fn).length}`)));
    drawHead();
    const rows = visible();
    list.replaceChildren(...(rows.length ? rows.map((t) => {
      const id = 'pick-' + t.id;
      return h('label', { class: 'pick-item pick-cols', for: id },
        h('input', {
          type: 'checkbox', id, checked: selected.has(t.id),
          onchange: (e) => { if (e.target.checked) selected.add(t.id); else selected.delete(t.id); drawCount(); },
        }),
        h('span', { class: 'pick-online' + (t.online ? ' on' : '') },
          h('span', { class: 'dot' + (t.online ? ' on' : '') }), t.online ? 'ログイン中' : '未ログイン'),
        h('b', { class: 'crew-code' }, t.code),
        h('span', { class: 'crew-name' }, t.name),
        h('span', {}, radioTag(t)),
        h('small', { class: 'pick-work' }, t.work_type || '—'));
    }) : [h('p', { class: 'empty' }, '該当する乗務員はいません。')]));
    // 一覧にスクロールバーが出ると列がずれるので、見出しの右側も同じだけ空ける
    requestAnimationFrame(() => { head.style.paddingRight = `${10 + (list.offsetWidth - list.clientWidth)}px`; });
    drawCount();
  }
  function drawCount() { count.textContent = `選択中 ${selected.size}人`; }
  const el = h('div', { class: 'picker stack' },
    h('div', { class: 'picker-head' }, count,
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => { visible().forEach((t) => selected.add(t.id)); draw(); } }, '表示中をすべて選択'),
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => { selected.clear(); draw(); } }, '選択をすべて解除')),
    search, chips, h('div', { class: 'pick-table' }, head, list),
    h('p', { class: 'hint' }, '見出しを押すと並べ替えられます（もう一度押すと逆順）。未ログインの乗務員にも送れます。次にログインしたときに表示されます。'));
  async function load() {
    const [t, w] = await Promise.all([api('threads'), api('work_types')]);
    crew = t.threads.slice().sort((a, b) => collator.compare(a.code, b.code));
    workTypes = w.work_types;
    const ids = new Set(crew.map((c) => c.id));
    [...selected].forEach((id) => { if (!ids.has(id)) selected.delete(id); });
    draw();
  }
  return { el, selected, load };
}

function viewBroadcast(view) {
  const target = h('select', { id: 'b-target', onchange: () => togglePicker() });
  const history = h('div', { class: 'cards' });
  const picker = crewPicker();
  picker.el.hidden = true;
  let pickerLoaded = false;
  function togglePicker() {
    picker.el.hidden = target.value !== 'multi';
    if (!picker.el.hidden && !pickerLoaded) { pickerLoaded = true; run(picker.load); }
  }
  const panel = h('section', { class: 'panel' }, h('h2', {}, '新規送信'),
    h('label', { for: 'b-target' }, '送信先'), target, picker.el,
    composer('全員・グループ・選択した乗務員へのメッセージ', async (fd) => {
      const [type, id] = target.value.split(':');
      let label = target.selectedOptions[0].textContent;
      let note = '';
      if (type === 'multi') {
        if (!picker.selected.size) throw new Error('送信する乗務員を選択してください');
        label = `選択した乗務員 ${picker.selected.size}人`;
        picker.selected.forEach((uid) => fd.append('user_ids[]', uid));
      } else if (type === 'online') {
        // 送る前に、いまログインしている人数を確かめる（0人なら送らない）
        const n = (await api('threads')).threads.filter((t) => t.online).length;
        if (!n) throw new Error('いまログインしている乗務員はいません');
        label = `ログイン中の乗務員（いま${n}人）`;
        note = '\nログインしていない乗務員には届きません（あとでログインしても表示されません）。';
      } else if (type === 'all') {
        note = '\nログインしていない乗務員には、次にログインしたときに表示されます。';
      }
      if (!(await confirmDialog('送信の確認', `${label} に送信します。よろしいですか？${note}`, '送信する'))) return undefined;
      fd.append('target_type', type);
      fd.append('target_id', id || 0);
      const r = await api('send', { form: fd });
      toast('送信しました');
      await loadHistory();
      return r;
    }, null, { quick: (put, sendNow) => openBroadcastQuick(put, sendNow) }));
  view.append(panel, h('section', { class: 'panel' }, h('h2', {}, '送信履歴と既読'), history));

  // 送信先の並び：ログイン中の乗務員 → 勤務形態ごと（隔勤早・隔勤遅・日勤・夜勤の順。設定の並び順） → 全乗務員 → 乗務員を選んで送信
  run(async () => {
    const d = await api('work_types');
    target.replaceChildren(h('option', { value: 'online' }, 'ログイン中の乗務員'),
      ...d.work_types.map((w) => h('option', { value: 'group:' + w.id }, `${w.name}グループ（${w.crew_count}人）`)),
      h('option', { value: 'all' }, '全乗務員'),
      h('option', { value: 'multi' }, '乗務員を選んで送信'));
    togglePicker();
  });

  async function showReaders(b) {
    const d = await run(() => api('readers', { params: { id: b.id } }));
    if (!d) return;
    const unread = d.readers.filter((r) => !r.read_at);
    const read = d.readers.filter((r) => r.read_at);
    const content = h('div', { class: 'scroll-box' },
      h('h3', {}, `未読 ${unread.length}人`), h('p', {}, unread.map((r) => `${r.name}（${r.code}）`).join('、') || 'なし'),
      h('h3', {}, `既読 ${read.length}人`), h('p', {}, read.map((r) => `${r.name}（${fmtTime(r.read_at)}）`).join('、') || 'なし'));
    openDialog(b.target_label, content, (close) => [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')]);
  }

  // 再送：送信履歴の本文と送信先を、新規送信の入力欄に入れる（添付は入らない。送るのは「送信」を押したとき）
  function resend(b) {
    const area = panel.querySelector('textarea');
    if (!area) return;
    let note = '';
    const want = b.target_type === 'group' ? (b.target_id ? `group:${b.target_id}` : '') : b.target_type;
    if (want && [...target.options].some((o) => o.value === want)) {
      target.value = want;
    } else {
      note = '（送信先の勤務形態が見つからないため、送信先は選び直してください）';
    }
    if (target.value === 'multi') {
      picker.selected.clear();
      (b.user_ids || []).forEach((id) => picker.selected.add(id));
      pickerLoaded = true;
      run(picker.load);
    }
    togglePicker();
    area.value = b.body;
    area.dispatchEvent(new Event('input', { bubbles: true }));
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    area.focus({ preventScroll: true });
    toast(`送信履歴の内容を新規送信に入れました。送信先と内容を確かめて「送信」を押してください${b.attachment_count ? '（添付ファイルは入りません）' : ''}${note}`);
  }

  async function loadHistory() {
    const d = await run(() => api('broadcasts'));
    if (!d) return;
    history.replaceChildren(...(d.broadcasts.length ? d.broadcasts.map((b) => h('article', { class: 'card' + (b.retracted_at ? ' retracted' : '') },
      h('div', { class: 'msg-head' }, h('span', { class: 'tag' }, b.target_label), h('span', { class: 'msg-name' }, b.sender_name), h('time', {}, fmtTime(b.created_at)),
        b.can_retract ? h('button', {
          class: 'icon-btn', type: 'button', title: 'この連絡を削除（相手の画面からも消えます）', 'aria-label': 'この連絡を削除（相手の画面からも消えます）',
          onclick: async () => { await retractMessage(b); await loadHistory(); },
        }, svgIcon('trash')) : null),
      h('div', { class: 'msg-body' }, b.retracted_at ? '送信を取り消しました' : (b.body ? linkify(b.body) : '（本文なし）')),
      h('div', { class: 'msg-foot' }, h('span', {}, b.attachment_count ? `添付${b.attachment_count}件` : ''),
        h('span', { class: 'row-actions' },
          b.retracted_at || !b.body ? null : h('button', { class: 'btn ghost small', type: 'button', title: 'この内容と送信先を、上の新規送信に入れます（すぐには送りません）', onclick: () => resend(b) }, '再送'),
          h('button', { class: 'link', type: 'button', onclick: () => showReaders(b) }, `既読 ${b.read_count}/${b.total}`)))))
      : [h('p', { class: 'empty' }, '送信履歴はありません。')]));
  }
  refreshHook = loadHistory;
  loadHistory();
}

// ---- 管理者：定期送信 ----
// 決めた時刻・曜日に、まとめて送信と同じ送信先へ確認なしで自動送信する（サーバーの cron が5分ごとに送る）
const WEEKDAY_NAMES = ['', '月', '火', '水', '木', '金', '土', '日'];
function weekdaysLabel(days) {
  const k = days.join('');
  if (k === '1234567') return '毎日';
  if (k === '12345') return '平日';
  if (k === '67') return '土日';
  return days.map((d) => WEEKDAY_NAMES[d]).join('・');
}
const pad2 = (n) => String(n).padStart(2, '0');
// "2026-11-11 07:05:00" → "11/11(水) 07:05"
function fmtWhen(s) {
  if (!s) return '—';
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return s;
  const wd = '日月火水木金土'[new Date(+m[1], +m[2] - 1, +m[3]).getDay()];
  return `${+m[2]}/${+m[3]}(${wd}) ${m[4]}:${m[5]}`;
}
const RUN_STATUS = { sent: ['送信', 'ok'], skipped: ['送らず', 'warn'], failed: ['エラー', 'danger'] };

function viewSchedule(view) {
  const list = h('div', { class: 'cards' });
  const runs = h('div', { class: 'cards' });
  let workTypes = [];
  let step = 5;
  const panel = h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, '定期送信'),
      h('button', { class: 'btn primary small', type: 'button', onclick: () => openEditor(null) }, '＋ 新しい定期送信')),
    h('p', { class: 'hint' }, '登録した時刻・曜日に、確認なしで自動送信します（サーバーが5分ごとに確認して送ります）。送ったメッセージは「まとめて送信」の送信履歴にも「定期送信」として残ります。'),
    list);
  view.append(panel, h('section', { class: 'panel' }, h('h2', {}, '実行の記録'),
    h('p', { class: 'hint' }, `送った・送らなかった結果の記録です（${state.session.retention_days}日間残ります）。`), runs));

  function card(s) {
    const toggle = h('input', {
      type: 'checkbox', class: 'switch', checked: s.is_active, 'aria-label': s.is_active ? '送信する（オン）' : '停止中（オフ）',
      title: s.is_active ? 'オフにすると一時停止します' : 'オンにすると送信を再開します',
      onchange: async (e) => {
        const ok = await run(() => api('schedule_set_active', { body: { id: s.id, active: e.target.checked } }));
        if (ok === undefined) e.target.checked = !e.target.checked;
        else toast(e.target.checked ? '送信を再開しました' : '一時停止しました');
        load();
      },
    });
    const last = s.last_run;
    const lastText = last
      ? `${fmtWhen(last.run_at)} ${RUN_STATUS[last.status][0]}${last.status === 'sent' ? ` ${last.count}人` : ''}${last.note ? `（${last.note}）` : ''}`
      : 'まだ送っていません';
    return h('article', { class: 'card sched-card' + (s.is_active ? '' : ' paused') },
      h('div', { class: 'sched-top' },
        h('label', { class: 'switch-wrap' }, toggle, h('span', { class: 'switch-label' }, s.is_active ? 'オン' : '停止中')),
        h('span', { class: 'sched-time' }, `${pad2(s.hour)}:${pad2(s.minute)}`),
        h('span', { class: 'tag' }, weekdaysLabel(s.weekdays)),
        h('span', { class: 'tag' }, s.target_label),
        s.name ? h('b', { class: 'sched-name' }, s.name) : null,
        h('span', { class: 'row-actions sched-actions' },
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => openEditor(s) }, '編集'),
          h('button', { class: 'btn ghost small danger-text', type: 'button', onclick: () => remove(s) }, '削除'))),
      h('div', { class: 'msg-body sched-body' }, s.body),
      h('div', { class: 'msg-foot' },
        h('span', {}, s.is_active ? `次回 ${fmtWhen(s.next_run_at)}` : '停止中（送りません）'),
        h('span', { class: last && last.status !== 'sent' ? 'warn-text' : '' }, `前回 ${lastText}`)));
  }

  async function remove(s) {
    const label = s.name || `${pad2(s.hour)}:${pad2(s.minute)} の定期送信`;
    if (!(await confirmDialog('定期送信の削除', `「${label}」を削除します。元に戻せません（一時停止なら、スイッチをオフにします）。よろしいですか？`, '削除する', true))) return;
    if (await run(() => api('schedule_delete', { body: { id: s.id } })) !== undefined) { toast('削除しました'); load(); }
  }

  function openEditor(s) {
    const isNew = !s;
    const name = h('input', { type: 'text', maxlength: 50, placeholder: '例：朝の点呼（なくても可）', value: s ? s.name : '' });
    const hour = h('select', { 'aria-label': '時' }, Array.from({ length: 24 }, (_, i) => h('option', { value: i, selected: s ? s.hour === i : i === 7 }, `${pad2(i)}時`)));
    const minute = h('select', { 'aria-label': '分' }, Array.from({ length: 60 / step }, (_, i) => i * step).map((m) => h('option', { value: m, selected: s ? s.minute === m : m === 0 }, `${pad2(m)}分`)));
    const days = new Set(s ? s.weekdays : [1, 2, 3, 4, 5, 6, 7]);
    const dayBox = h('div', { class: 'filter-chips', role: 'group', 'aria-label': '曜日' });
    const drawDays = () => dayBox.replaceChildren(
      ...[1, 2, 3, 4, 5, 6, 7].map((d) => h('button', {
        type: 'button', class: days.has(d) ? 'active' : '', 'aria-pressed': days.has(d) ? 'true' : 'false',
        onclick: () => { if (days.has(d)) days.delete(d); else days.add(d); drawDays(); },
      }, WEEKDAY_NAMES[d])),
      h('span', { class: 'chip-sep' }),
      ...[['毎日', [1, 2, 3, 4, 5, 6, 7]], ['平日', [1, 2, 3, 4, 5]], ['土日', [6, 7]]].map(([label, set]) => h('button', {
        type: 'button', class: 'ghost-chip', onclick: () => { days.clear(); set.forEach((d) => days.add(d)); drawDays(); },
      }, label)));
    drawDays();
    const target = h('select', { 'aria-label': '送信先', onchange: () => togglePicker() },
      h('option', { value: 'online' }, 'ログイン中の乗務員'),
      ...workTypes.map((w) => h('option', { value: 'group:' + w.id }, `${w.name}グループ（${w.crew_count}人）`)),
      h('option', { value: 'all' }, '全乗務員'),
      h('option', { value: 'multi' }, '乗務員を選んで送信'));
    if (s) target.value = s.target_type === 'group' ? `group:${s.target_id}` : s.target_type;
    if (s && s.target_type === 'group' && target.value !== `group:${s.target_id}`) {
      target.prepend(h('option', { value: '', selected: true, disabled: true }, '（削除された勤務形態。送信先を選び直してください）'));
    }
    const picker = crewPicker();
    if (s) s.user_ids.forEach((id) => picker.selected.add(id));
    let pickerLoaded = false;
    function togglePicker() {
      picker.el.hidden = target.value !== 'multi';
      if (!picker.el.hidden && !pickerLoaded) { pickerLoaded = true; run(picker.load); }
    }
    togglePicker();
    const body = h('textarea', { rows: 4, maxlength: 2000, placeholder: '送信するメッセージ' });
    body.value = s ? s.body : '';
    const put = (v) => { body.value = v; body.focus(); };
    const content = h('div', { class: 'stack sched-form' },
      h('label', {}, '名前（メモ）', name),
      h('div', {}, h('label', {}, '時刻'), h('div', { class: 'time-row' }, hour, minute)),
      h('div', {}, h('label', {}, '曜日'), dayBox),
      h('div', { class: 'stack' }, h('label', {}, '送信先'), target, picker.el),
      h('div', {}, h('div', { class: 'label-row' }, h('label', {}, 'メッセージ'),
        h('span', { class: 'row-actions' },
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => openBroadcastQuick(put, put) }, '定型文から入れる'),
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => pickBulletin((v) => insertText(body, v)) }, '資料のリンク'))), body),
      h('p', { class: 'hint' }, '保存した時刻が今日もう過ぎている場合は、次の該当日から送ります（保存した瞬間には送りません）。'));
    openDialog(isNew ? '新しい定期送信' : '定期送信の編集', content, (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          const [type, gid] = target.value.split(':');
          if (!type) { toast('送信先を選んでください', true); return; }
          if (type === 'multi' && !picker.selected.size) { toast('送信する乗務員を選んでください', true); return; }
          const payload = {
            id: s ? s.id : 0, name: name.value, hour: +hour.value, minute: +minute.value,
            weekdays: [...days].sort(), target_type: type, target_id: gid ? +gid : 0,
            user_ids: [...picker.selected], body: body.value,
          };
          const r = await run(() => api('schedule_save', { body: payload }));
          if (!r) return;
          close();
          toast(isNew ? '定期送信を登録しました' : '定期送信を保存しました');
          load();
        },
      }, '保存'),
    ], 'wide-dialog sched-dialog');
  }

  async function load() {
    const [d, w, r] = await Promise.all([api('schedules'), api('work_types'), api('schedule_runs')]);
    workTypes = w.work_types;
    step = d.minute_step || 5;
    list.replaceChildren(...(d.schedules.length ? d.schedules.map(card)
      : [h('p', { class: 'empty' }, '定期送信はまだありません。「＋ 新しい定期送信」から登録できます。')]));
    runs.replaceChildren(...(r.runs.length ? r.runs.map((x) => {
      const [label, cls] = RUN_STATUS[x.status] || [x.status, ''];
      return h('div', { class: 'run-row' },
        h('span', { class: 'run-status ' + cls }, label),
        h('span', { class: 'run-when' }, fmtWhen(x.scheduled_for)),
        h('b', {}, x.schedule_name),
        h('span', { class: 'tag' }, x.target_label),
        h('span', { class: 'run-note' }, x.status === 'sent' ? `${x.recipient_count}人に送信` : (x.note || '')));
    }) : [h('p', { class: 'empty' }, '記録はまだありません。')]));
  }
  refreshHook = () => run(load);
  run(load);
}

// ---- 掲示資料 ----
// 点呼場などで掲示した画像・PDFを、あとから見返す。乗務員・オペレーターは公開中のものを見る・ダウンロードするだけ。
// 運行管理者は登録・編集・削除（確認なし。ファイルはごみ箱フォルダへ）・元に戻す・リンクのコピーができる
const isBulletinAdmin = () => state.session && state.session.user.role === 'admin' && !limitedUi();
const bulletinUrl = (id, download, token) => `api.php?action=bulletin_file&id=${id}${download ? '&download=1' : ''}${token ? `&t=${encodeURIComponent(token)}` : ''}`;
const BULLETIN_PW_TRIES = 3;
// 種類の表示：PDF／画像／PDFを画像にしたもの（パスワード付きで登録したPDF。ページ数も）
const bulletinKindLabel = (b) => (b.from_pdf ? `PDF→画像${b.pages > 1 ? ` ${b.pages}ページ` : ''}` : (b.kind === 'pdf' ? 'PDF' : '画像'));

// パスワード付きの資料を開く：入力欄にパスワードを入れ、合っていれば表示する（3回まで。閉じればまたすぐ入力できる）
function openProtectedBulletin(b) {
  let tries = 0;
  const input = h('input', { type: 'password', autocomplete: 'off', 'aria-label': 'パスワード', placeholder: 'パスワード' });
  const show = h('label', { class: 'inline-check' }, h('input', { type: 'checkbox', onchange: (e) => { input.type = e.target.checked ? 'text' : 'password'; } }), ' パスワードを表示');
  const msg = h('p', { class: 'pw-msg', 'aria-live': 'polite' });
  const body = h('div', { class: 'stack' },
    h('p', {}, '🔒 この資料はパスワードで保護されています。パスワードを入力してください。'),
    input, show, msg);
  let close = () => {};
  const okBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => submit() }, '開く');
  async function submit() {
    if (!input.value) { msg.textContent = 'パスワードを入力してください。'; input.focus(); return; }
    okBtn.disabled = true;
    try {
      const r = await api('bulletin_unlock', { body: { id: b.id, password: input.value } });
      close();
      openBulletin(b, false, r.token);
    } catch (e) {
      okBtn.disabled = false;
      if (e.status !== 400) { msg.textContent = e.message; return; }
      tries++;
      input.value = '';
      if (tries >= BULLETIN_PW_TRIES) {
        body.replaceChildren(h('div', { class: 'box-warn' },
          h('b', {}, `パスワードが${BULLETIN_PW_TRIES}回違いました。`),
          h('p', {}, 'パスワードが分からないときは、運行管理者にお問い合わせください。')));
        okBtn.remove();
        return;
      }
      msg.textContent = `パスワードが違います（あと${BULLETIN_PW_TRIES - tries}回入力できます）。`;
      input.focus();
    }
  }
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  openDialog(bulletinName(b), body, (c) => { close = c; return [h('button', { class: 'btn ghost', type: 'button', onclick: c }, '閉じる'), okBtn]; });
  setTimeout(() => input.focus(), 50);
}
// 登録・編集で使うパスワードの入力欄（文字数・種類の制限なし。「表示」で確かめられる）
function passwordFields() {
  const input = h('input', { type: 'password', autocomplete: 'new-password', 'aria-label': 'パスワード', placeholder: 'パスワード（文字数・種類の制限はありません）' });
  const el = h('div', { class: 'stack pw-fields' }, input,
    h('label', { class: 'inline-check' }, h('input', { type: 'checkbox', onchange: (e) => { input.type = e.target.checked ? 'text' : 'password'; } }), ' パスワードを表示'),
    h('p', { class: 'hint' }, '・パスワードは元に戻せない形で保存するため、あとから確認できません。控えを残してください（忘れたら設定し直します）。'),
    h('p', { class: 'hint' }, '・パスワード付きにできるのは画像（jpg・png・webp）です。PDFはページごとの画像に変換して保存します（元のPDFは残しません）。'),
    h('p', { class: 'hint' }, '・乗務員・オペレーターは、開くたびにパスワードの入力が必要です（運行管理者は不要）。見るだけで、保存・まとめてダウンロードはできません。表示する画像には、見ている人の乗務員CD・氏名・日時を透かしで入れ、3分で自動的に閉じます（画面の撮影そのものは防げません）。'),
    h('p', { class: 'hint' }, '・タイトルはパスワードなしで一覧に出ます。タイトルに個人名などを入れないでください。'),
    h('p', { class: 'hint' }, '・削除・期限切れのときは、ごみ箱に残さずファイルを完全に削除します。'));
  return { el, input };
}

// 一覧・リンクから開く入口：パスワード付き（運行管理者以外）は、まずパスワードを聞く
function openBulletinEntry(b, direct) {
  if (b.protected && !isBulletinAdmin()) openProtectedBulletin(b);
  else openBulletin(b, direct);
}
const bulletinLink = (id) => `${appBaseUrl()}#doc=${id}`;
const fmtDT = (s) => (s ? fmtWhen(s) : '無期限');
const BULLETIN_STATUS = { scheduled: ['公開前', 'warn'], published: ['公開中', 'ok'], paused: ['一時停止中', 'off'], ended: ['期限切れ', 'off'], deleted: ['削除済み', 'off'] };

// 資料を開く：画像はアプリの中で表示、PDFは別のタブ（スマホのホーム画面アプリでも「完了」で戻れる）
// direct：一覧のタイトルを押したとき（そのまま別のタブで開ける）。リンクから開くときは、ブラウザに止められないよう「開く」ボタンを出す
// token：パスワード付きの資料を開くための合い言葉（パスワードが合ったときに受け取る）。パスワード付きは「見るだけ」で、ダウンロードのボタンを出さない
function openBulletin(b, direct, token) {
  const viewOnly = b.protected && !isBulletinAdmin();
  const dl = viewOnly ? null : h('a', { class: 'btn ghost', href: bulletinUrl(b.id, true), download: '' }, 'ダウンロード');
  const note = viewOnly ? h('p', { class: 'hint' }, '🔒 パスワード付きの資料です（見るだけ。保存はできません）。') : null;
  if (b.kind === 'pdf' && direct && !token) {
    window.open(bulletinUrl(b.id), '_blank', 'noopener');
    return;
  }
  if (b.kind === 'pdf') {
    openDialog(bulletinName(b), h('div', { class: 'stack' },
      h('p', {}, h('span', { class: 'bulletin-kind pdf' }, 'PDF'), ` ${b.title}（${fmtSize(b.size)}）`),
      b.memo ? h('p', { class: 'hint bulletin-memo' }, b.memo) : null,
      note,
      h('p', { class: 'hint' }, '「開く」を押すと別の画面で表示します。閉じるとこの画面に戻ります。')),
    (close) => [
      dl,
      h('a', { class: 'btn primary', href: bulletinUrl(b.id, false, token), target: '_blank', rel: 'noopener', onclick: () => setTimeout(close, 300) }, '開く'),
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, '閉じる'),
    ].filter(Boolean));
    return;
  }
  if (viewOnly) {
    openProtectedViewer(b, token);
    return;
  }
  const pages = Array.from({ length: b.pages || 1 }, (_, i) => i + 1);
  openDialog(bulletinName(b), h('div', { class: 'bulletin-view' },
    pages.map((p) => h('img', { src: `${bulletinUrl(b.id, false, token)}${p > 1 ? `&page=${p}` : ''}`, alt: `${b.title}${pages.length > 1 ? `（${p}ページ）` : ''}`, loading: 'lazy' })),
    b.memo ? h('p', { class: 'hint bulletin-memo' }, b.memo) : null),
  (close) => [
    dl,
    h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる'),
  ].filter(Boolean), 'wide-dialog bulletin-dialog');
}

// パスワード付きの資料の表示（乗務員・オペレーター）
// ・サーバーが透かし（見ている人の乗務員CD・氏名・日時）を焼き込んだ画像を、<img> ではなく canvas に描く（長押し・右クリックで保存させない）
// ・アプリを切り替えた・画面から離れたときはぼかす（最近使ったアプリの一覧の縮小画面に映さない）
// ・BULLETIN_VIEW_SECONDS 秒で自動的に閉じる
const BULLETIN_VIEW_SECONDS = 180;
function openProtectedViewer(b, token) {
  const pages = Array.from({ length: b.pages || 1 }, (_, i) => i + 1);
  const stage = h('div', { class: 'bulletin-view protected-view', oncontextmenu: (e) => e.preventDefault() });
  const timer = h('span', { class: 'pv-timer' });
  const status = h('p', { class: 'hint' }, '読み込んでいます…');
  let close = () => {};
  let left = BULLETIN_VIEW_SECONDS;
  const blur = () => stage.classList.add('blurred');
  const unblur = () => { if (document.visibilityState === 'visible') stage.classList.remove('blurred'); };
  const onVis = () => (document.visibilityState === 'visible' ? unblur() : blur());
  const tick = setInterval(() => {
    left--;
    timer.textContent = `あと ${Math.floor(left / 60)}:${pad2(left % 60)} で閉じます`;
    if (left <= 0) { close(); toast('表示時間が過ぎたため閉じました。もう一度見るときは、パスワードを入れ直してください'); }
  }, 1000);
  timer.textContent = `あと ${Math.floor(left / 60)}:${pad2(left % 60)} で閉じます`;
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('blur', blur);
  window.addEventListener('focus', unblur);
  const cleanup = () => {
    clearInterval(tick);
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('blur', blur);
    window.removeEventListener('focus', unblur);
    stage.querySelectorAll('canvas').forEach((c) => { c.width = 0; c.height = 0; });
  };
  const dlg = openDialog(bulletinName(b), h('div', { class: 'stack pv-body' },
    h('div', { class: 'pv-head' }, h('span', {}, '🔒 パスワード付き（見るだけ）'), timer),
    status, stage,
    b.memo ? h('p', { class: 'hint bulletin-memo' }, b.memo) : null,
    h('p', { class: 'hint' }, '画像には、見ている人の乗務員CD・氏名・日時が入っています。撮影・スクリーンショット・持ち出しはしないでください。')),
  (c) => { close = () => { cleanup(); c(); }; return [h('button', { class: 'btn primary', type: 'button', onclick: () => close() }, '閉じる')]; },
  'wide-dialog bulletin-dialog');
  dlg.addEventListener('close', cleanup);
  (async () => {
    try {
      for (const p of pages) {
        const res = await fetch(`${bulletinUrl(b.id, false, token)}${p > 1 ? `&page=${p}` : ''}`, { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || '表示できませんでした');
        const bmp = await createImageBitmap(await res.blob());
        const canvas = h('canvas', { class: 'pv-canvas', 'aria-label': `${b.title}${pages.length > 1 ? `（${p}ページ）` : ''}` });
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext('2d').drawImage(bmp, 0, 0);
        bmp.close();
        if (!dlg.isConnected) return;
        stage.append(canvas);
        if (pages.length > 1) stage.append(h('p', { class: 'hint pv-page' }, `${p} / ${pages.length} ページ`));
      }
      status.remove();
    } catch (e) {
      status.textContent = e.message;
    }
  })();
}

// リンク（…/cablink/#doc=123）から開く。公開前・終了したものは理由を出す
async function openBulletinById(id) {
  try {
    const d = await api('bulletin_info', { params: { id } });
    openBulletinEntry(d.bulletin, false);
  } catch (e) {
    openDialog('資料', h('p', {}, e.message || '資料を開けませんでした'),
      (close) => [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')]);
  }
}

function docIdFromHash() {
  const m = location.hash.match(/^#doc=(\d+)$/);
  return m ? +m[1] : 0;
}
// ログイン後（または起動時）に、URLの #doc=番号 の資料を開く
function openDocFromHash() {
  const id = docIdFromHash();
  if (!id) return;
  history.replaceState(history.state, '', location.pathname + location.search);
  openBulletinById(id);
}
window.addEventListener('hashchange', () => { if (state.session && docIdFromHash()) openDocFromHash(); });
// メッセージの中の資料リンクは、新しいタブではなくアプリの中で開く
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a || !state.session) return;
  const m = a.href.match(/#doc=(\d+)$/);
  if (!m || !a.href.startsWith(appBaseUrl())) return;
  e.preventDefault();
  openBulletinById(+m[1]);
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('リンクをコピーしました。メッセージに貼り付けて使えます');
  } catch (e) {
    openDialog('リンク', h('div', { class: 'stack' }, h('p', { class: 'hint' }, '下のリンクを選んでコピーしてください。'), h('input', { type: 'text', value: text, readonly: true })),
      (close) => [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')]);
  }
}

// 入力欄に入れる文：「📄 タイトル」＋リンク
// 資料番号は4桁（0001〜9999）で表示する
const fmtNo = (b) => String(b.no || 0).padStart(4, '0');
const bulletinSnippet = (b) => `📄 No.${fmtNo(b)} ${b.protected ? '🔒' : ''}${b.title}\n${bulletinLink(b.id)}`;
const bulletinName = (b) => `No.${fmtNo(b)} ${b.title}`;

// メッセージの入力欄から使う「資料」ボタン：一覧から選ぶと、タイトルとリンクを入れる（運行管理者・オペレーター）
async function pickBulletin(put) {
  const d = await run(() => api('bulletins'));
  if (!d) return;
  const items = d.bulletins;
  const search = searchBox(() => draw(), '資料を検索');
  search.placeholder = 'タイトル・番号で検索';
  const list = h('div', { class: 'bq-list' });
  let close = () => {};
  function draw() {
    const key = normalizeSearch(search.value);
    const noKey = key.replace(/^no\.?/, '');
    const rows = items.filter((b) => !key || normalizeSearch(b.title).includes(key) || (/^\d+$/.test(noKey) && +noKey === b.no));
    list.replaceChildren(...(rows.length ? rows.map((b) => h('button', {
      class: 'bq-text bulletin-pick', type: 'button',
      onclick: () => { close(); put(bulletinSnippet(b)); },
    }, h('b', { class: 'bl-no' }, fmtNo(b)), ' ', h('span', { class: 'bulletin-kind ' + b.kind }, bulletinKindLabel(b)), ' ', b.protected ? '🔒 ' : '', b.title,
    b.status === 'scheduled' ? h('span', { class: 'tag warn-tag' }, `公開前 ${fmtWhen(b.publish_at)}`) : null,
    b.status === 'paused' ? h('span', { class: 'tag warn-tag', title: '乗務員はリンクを押しても開けません（再開するまで）' }, '一時停止中') : null,
    h('small', { class: 'hint' }, ` 公開 ${fmtWhen(b.publish_at)}`)))
      : [h('p', { class: 'empty' }, items.length ? '該当する資料はありません。' : '公開中の資料はありません。')]));
  }
  draw();
  openDialog('資料のリンクを入れる', h('div', { class: 'bq-body' },
    h('p', { class: 'hint' }, '選ぶと、入力欄に「📄 タイトル」とリンクが入ります。乗務員はリンクを押すとアプリの中で資料を開けます（公開日時より前は開けません）。'),
    search, list),
  (c) => { close = c; return [h('button', { class: 'btn ghost', type: 'button', onclick: c }, 'キャンセル')]; }, 'quick-dialog bq-dialog');
}

// 削除予定の選択肢（登録・変更で共通）
const EXPIRE_PRESETS = [['7d', '1週間後', 7], ['14d', '2週間後', 14], ['1m', '1か月後', 30], ['3m', '3か月後', 91], ['6m', '6か月後', 182], ['1y', '1年後', 365], ['none', '無期限', 0], ['custom', '日時を指定', -1]];
const toLocalInput = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const fromDbDate = (s) => { const m = s && s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/); return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null; };
// 削除予定の入力部品。base（公開日時）から何日後かで計算する。value() は "YYYY-MM-DDTHH:MM" か ''（無期限）
function expireField(current, baseFn) {
  const select = h('select', { 'aria-label': '削除予定' }, EXPIRE_PRESETS.map(([v, label]) => h('option', { value: v }, label)));
  const custom = h('input', { type: 'datetime-local', 'aria-label': '削除予定の日時' });
  if (current === undefined) select.value = '1m';
  else if (current === null) select.value = 'none';
  else { select.value = 'custom'; custom.value = toLocalInput(fromDbDate(current)); }
  const sync = () => {
    custom.hidden = select.value !== 'custom';
    if (select.value === 'custom' && !custom.value) {
      const d = new Date(baseFn());
      d.setDate(d.getDate() + 30);
      custom.value = toLocalInput(d);
    }
  };
  select.addEventListener('change', sync);
  sync();
  return {
    el: h('div', { class: 'time-row' }, select, custom),
    value() {
      const p = EXPIRE_PRESETS.find(([v]) => v === select.value);
      if (p[2] === 0) return '';
      if (p[2] === -1) return custom.value;
      const d = new Date(baseFn());
      d.setDate(d.getDate() + p[2]);
      d.setHours(23, 59, 0, 0); // その日の終わりまで
      return toLocalInput(d);
    },
  };
}

// 一覧の日時は2段（上：26/11/14(土)、下：07:00）。null は「無期限」
function bulletinDtParts(s) {
  const d = fromDbDate(s);
  if (!d) return [h('span', { class: 'dt-d' }, s ? s : '無期限')];
  return [
    h('span', { class: 'dt-d' }, `${String(d.getFullYear()).slice(2)}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}(${'日月火水木金土'[d.getDay()]})`),
    h('span', { class: 'dt-t' }, `${pad2(d.getHours())}:${pad2(d.getMinutes())}`),
  ];
}

// ---- 掲示資料のグループ（資料の種類） ----
const groupChip = (g) => h('span', { class: `grp grp-c${(g.color || 0) % 8}`, title: `グループ：${g.name}` }, g.name);

// グループを選ぶ部品（登録・編集で共通）。ctx = { groups, max, perDoc }（groups は追加したら増える）
// ・押して選ぶ／外す。perDoc 個を超えて選ぼうとしたら警告して止める
// ・「＋ 新しいグループ」で名前を入れて追加（すぐ保存され、選んだ状態になる）
function groupPicker(selectedIds, ctx) {
  const chosen = new Set(selectedIds);
  const chips = h('div', { class: 'grp-pick', role: 'group', 'aria-label': 'グループ' });
  const note = h('small', { class: 'hint' });
  const name = h('input', { type: 'text', maxlength: 20, placeholder: '新しいグループ名（20文字まで）', 'aria-label': '新しいグループ名' });
  const addRow = h('div', { class: 'grp-add', hidden: true }, name,
    h('button', { class: 'btn primary small', type: 'button', onclick: () => add() }, '追加'),
    h('button', { class: 'btn ghost small', type: 'button', onclick: () => { addRow.hidden = true; name.value = ''; } }, 'やめる'));
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  function draw() {
    chips.replaceChildren(...ctx.groups.map((g) => h('button', {
      type: 'button', class: `grp grp-c${g.color % 8} grp-toggle` + (chosen.has(g.id) ? ' on' : ''), 'aria-pressed': chosen.has(g.id) ? 'true' : 'false',
      onclick: () => {
        if (chosen.has(g.id)) chosen.delete(g.id);
        else if (chosen.size >= ctx.perDoc) { toast(`グループは1つの資料に${ctx.perDoc}つまでです。先にほかのグループを外してください`, true); return; }
        else chosen.add(g.id);
        draw();
      },
    }, chosen.has(g.id) ? '✓ ' : '', g.name)),
    h('button', {
      class: 'btn ghost small', type: 'button',
      onclick: () => {
        if (ctx.groups.length >= ctx.max) { toast(`グループは${ctx.max}個までです。使っていないグループを「グループ」から削除してください`, true); return; }
        addRow.hidden = false; name.focus();
      },
    }, '＋ 新しいグループ'));
    note.textContent = `選べるのは${ctx.perDoc}つまで（${chosen.size}/${ctx.perDoc}）。グループなしでも登録できます。`;
  }
  async function add() {
    const v = name.value.trim();
    if (!v) { toast('グループ名を入力してください', true); name.focus(); return; }
    const r = await run(() => api('bulletin_group_create', { body: { name: v } }));
    if (!r) return;
    ctx.groups.push(r.group);
    if (ctx.onAdd) ctx.onAdd();
    if (chosen.size < ctx.perDoc) chosen.add(r.group.id);
    else toast(`「${r.group.name}」を追加しました（この資料に付けられるのは${ctx.perDoc}つまでなので、選んでいません）`);
    name.value = '';
    addRow.hidden = true;
    draw();
  }
  draw();
  return { el: h('div', { class: 'stack grp-field' }, chips, addRow, note), value: () => ctx.groups.filter((g) => chosen.has(g.id)).map((g) => g.id) };
}

// グループの管理（運行管理者）：追加と削除。削除しても資料は消さず、グループだけ外す
function openGroupManager(ctx, onChange) {
  const list = h('div', { class: 'grp-manage' });
  const name = h('input', { type: 'text', maxlength: 20, placeholder: '新しいグループ名（20文字まで）', 'aria-label': '新しいグループ名' });
  const count = h('small', { class: 'hint' });
  function draw() {
    count.textContent = `${ctx.groups.length} / ${ctx.max}個`;
    list.replaceChildren(...(ctx.groups.length ? ctx.groups.map((g) => h('div', { class: 'grp-manage-row' },
      groupChip(g), h('small', { class: 'hint' }, `${g.count || 0}件の資料`),
      h('button', { class: 'btn ghost small danger-text', type: 'button', onclick: () => remove(g) }, '削除')))
      : [h('p', { class: 'hint' }, 'グループはまだありません。')]));
  }
  async function add() {
    const v = name.value.trim();
    if (!v) { toast('グループ名を入力してください', true); name.focus(); return; }
    if (ctx.groups.length >= ctx.max) { toast(`グループは${ctx.max}個までです。使っていないグループを削除してください`, true); return; }
    const r = await run(() => api('bulletin_group_create', { body: { name: v } }));
    if (!r) return;
    ctx.groups.push(r.group);
    name.value = '';
    draw();
    onChange();
  }
  async function remove(g) {
    const n = g.count || 0;
    if (!(await confirmDialog('グループの削除', `グループ「${g.name}」を削除します。${n ? `\n付いている${n}件の資料から、このグループが外れます（資料は削除されません）。` : ''}\n元に戻せません。よろしいですか？`, '削除する', true))) return;
    const r = await run(() => api('bulletin_group_delete', { body: { id: g.id } }));
    if (r === undefined) return;
    ctx.groups = ctx.groups.filter((x) => x.id !== g.id);
    toast(`グループ「${g.name}」を削除しました`);
    draw();
    onChange();
  }
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  draw();
  openDialog('資料のグループ', h('div', { class: 'stack' },
    h('p', { class: 'hint' }, `資料の種類（点呼・安全・お知らせなど）です。1つの資料に${ctx.perDoc}つまで付けられます。資料に付けるのは「＋ 資料を登録」「編集」で行います。グループ名は変えられないので、変えたいときは新しく作って付け替えてください。`),
    list,
    h('div', { class: 'grp-add' }, name, h('button', { class: 'btn primary small', type: 'button', onclick: add }, '追加')),
    count),
  (close) => [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')], 'wide-dialog');
}

function viewBulletins(view) {
  const admin = isBulletinAdmin();
  let items = [];
  // グループの一覧と上限（一覧を読み込むたびに更新）
  const gctx = { groups: [], max: 30, perDoc: 2, onAdd: () => drawGroupSel() };
  let scope = 'active';
  // フォルダ（3段まで）。curFolder：開いているフォルダ（null はいちばん上）。この画面を開いている間は覚えておく
  let folders = [];
  let folderDepth = 3;
  let curFolder = null;
  try { const v = Number(sessionStorage.getItem('cablink_bl_folder')); if (v > 0) curFolder = v; } catch { /* 使えなくてもよい */ }
  const crumbs = h('nav', { class: 'bl-crumbs', 'aria-label': 'いまいるフォルダ' });
  const newFolderBtn = admin ? h('button', { class: 'btn ghost small', type: 'button', title: 'いま開いているフォルダの中に、フォルダを作ります', onclick: () => openFolderName(null) }, '＋ フォルダ') : null;
  const moveBtn = admin ? h('button', { class: 'btn ghost small', type: 'button', onclick: () => openMove() }, '選んだ資料をフォルダへ移動') : null;
  const selected = new Set();
  const sort = { key: 'publish_at', dir: -1 };
  const search = searchBox(() => draw(), '資料を検索');
  search.placeholder = 'タイトル・番号で検索';
  const head = h('div', { class: 'bl-cols bl-head', role: 'row' });
  const list = h('div', { class: 'bl-list' });
  const count = h('span', { class: 'hint' });
  const zipBtn = h('button', { class: 'btn ghost small', type: 'button', onclick: downloadZip }, '選んだ資料をまとめてダウンロード');
  const scopeSel = admin ? h('select', { 'aria-label': '表示する資料', class: 'scope-select', onchange: () => { scope = scopeSel.value; selected.clear(); load(); } },
    h('option', { value: 'active' }, '公開中・公開前'), h('option', { value: 'ended' }, '終了・削除済み')) : null;
  const lockSel = h('select', { 'aria-label': 'パスワードの有無', class: 'scope-select', onchange: () => draw() },
    h('option', { value: 'all' }, 'すべての資料'), h('option', { value: 'locked' }, '🔒 パスワード付き'), h('option', { value: 'open' }, 'パスワードなし'));
  const groupSel = h('select', { 'aria-label': 'グループで絞り込む', class: 'scope-select', onchange: () => draw() });
  function drawGroupSel() {
    const cur = groupSel.value || 'all';
    groupSel.replaceChildren(h('option', { value: 'all' }, 'グループ：すべて'), h('option', { value: 'none' }, 'グループなし'),
      ...gctx.groups.map((g) => h('option', { value: String(g.id) }, g.name)));
    groupSel.value = [...groupSel.options].some((o) => o.value === cur) ? cur : 'all';
  }
  drawGroupSel();
  // 列の幅：見出しの境目をドラッグで変える（ダブルクリックで元に戻す）。この端末に記憶する。
  // ・つまんだ境目がマウスについて動き、その両どなりの列の幅だけが変わる（タイトルの列は残りの幅を使う）
  // ・中身（番号・日時・ボタン）より狭くはしない。動かしていない列は中身にちょうど合う幅にする
  const COLW_KEY = admin ? 'cablink.bulletinCols.admin' : 'cablink.bulletinCols.crew';
  const COLW_KEYS = ['no', 'group', 'publish_at', 'expire_at', 'tail'];
  const GROUP_DEF = 96;
  const COLW_MIN = 40;
  const TITLE_MIN = 120;
  const savedW = storeGet(COLW_KEY) || {};
  const colW = Object.fromEntries(COLW_KEYS.map((k) => [k, savedW[k] >= COLW_MIN ? Math.round(savedW[k]) : null])); // null：動かしていない
  let colMin = { no: COLW_MIN, group: COLW_MIN, publish_at: COLW_MIN, expire_at: COLW_MIN, tail: COLW_MIN };
  const eff = {}; // 実際に使っている幅
  const table = h('div', { class: 'bl-table' + (admin ? ' admin' : '') }, head, list);
  // 中身の幅（番号・日時・操作のセルは CSS で width: max-content にしてあるので、要素の幅＝中身の幅）
  const contentW = (el) => el.getBoundingClientRect().width;
  const widest = (sel) => Math.max(0, ...[...table.querySelectorAll(sel)].map(contentW));
  function measureCols() {
    colMin = {
      no: Math.ceil(Math.max(COLW_MIN, widest('.bl-row > .bl-no'), widest('.bl-hcell[data-key="no"] .sort') + 6)),
      group: COLW_MIN,
      publish_at: Math.ceil(Math.max(COLW_MIN, widest('.bl-row > .bl-date'), widest('.bl-hcell[data-key="publish_at"] .sort') + 6)),
      expire_at: Math.ceil(Math.max(COLW_MIN, widest('.bl-row > .bl-expire'), widest('.bl-hcell[data-key="expire_at"] .sort') + 6)),
      tail: Math.ceil(Math.max(COLW_MIN, widest('.bl-row > .bl-tail'), widest('.bl-hcell[data-key="tail"] .bl-admin-head') + 6)),
    };
  }
  function applyCols() {
    // 動かしていない列は、中身に少しゆとりを足した幅（境目を左右どちらにも動かせるように）
    const def = (k) => (k === 'group' ? GROUP_DEF : colMin[k] + (k === 'tail' ? 8 : 16));
    COLW_KEYS.forEach((k) => { eff[k] = Math.max(colW[k] ?? def(k), colMin[k]); });
    table.style.setProperty('--bl-cols', `28px ${eff.no}px ${eff.group}px minmax(0, 1fr) ${eff.publish_at}px ${eff.expire_at}px ${eff.tail}px`);
  }
  // 一覧を描き直したら、中身に合わせて幅を整える（スマホの縦長の表示では列の幅を使わない）
  function fitCols() {
    if (matchMedia('(max-width: 640px)').matches) return;
    measureCols();
    applyCols();
  }
  // 境目の右どなりの列（タイトルの右なら公開日時、公開日時の右なら削除予定…）。No.・グループの右は、タイトルが縮む
  const NEXT_COL = { title: 'publish_at', publish_at: 'expire_at', expire_at: 'tail' };
  function colResizer(key) {
    if (key === 'tail') return null; // 右端は表の端なので動かさない
    return h('span', {
      class: 'col-resizer', title: 'ドラッグで列の幅を変更（ダブルクリックで全部の列を元に戻す）', 'aria-hidden': 'true',
      onpointerdown: (e) => {
        measureCols();
        applyCols();
        const titleRoom = Math.max(0, head.querySelector('.bl-hcell[data-key="title"]').getBoundingClientRect().width - TITLE_MIN);
        const left = key === 'title' ? null : key;   // 境目の左の列（タイトルなら、残りの幅なので変えない）
        const right = NEXT_COL[key] || null;          // 境目の右の列（No.・グループの右はタイトルなので変えない）
        const startL = left ? eff[left] : 0;
        const startR = right ? eff[right] : 0;
        // 動かせる範囲：左の列は中身より狭くしない、右の列も中身より狭くしない。片方がタイトルなら、タイトルを TITLE_MIN より狭くしない
        const lo = left ? colMin[left] - startL : -titleRoom;
        const hi = right ? startR - colMin[right] : titleRoom;
        dragX(e, e.currentTarget, (dx) => {
          const d = Math.round(Math.max(lo, Math.min(dx, hi)));
          if (left) colW[left] = startL + d;
          if (right) colW[right] = startR - d;
          applyCols();
        }, () => storeSet(COLW_KEY, colW));
      },
      ondblclick: () => { COLW_KEYS.forEach((k) => { colW[k] = null; }); storeSet(COLW_KEY, null); applyCols(); },
    });
  }
  const panel = h('section', { class: 'panel bl-panel' + (admin ? '' : ' bl-viewer') },
    // 乗務員の画面ではタブの名前に合わせて「資料」と出す
    h('div', { class: 'panel-head' }, h('h2', {}, state.session.user.role === 'crew' ? '資料' : '掲示資料'),
      admin ? h('div', { class: 'row-actions' },
        h('button', { class: 'btn ghost small', type: 'button', title: '資料のグループ（種類）の追加・削除', onclick: () => openGroupManager(gctx, () => load()) }, 'グループ'),
        h('button', { class: 'btn ghost small', type: 'button', onclick: openDirSettings }, '保存先'),
        h('button', { class: 'btn primary small', type: 'button', onclick: openRegister }, '＋ 資料を登録')) : null),
    h('p', { class: 'hint' }, admin
      ? '点呼場などで掲示した画像・PDFを登録し、乗務員があとから見返せるようにします。各資料の「リンク」をメッセージに貼ると、乗務員はそこから開けます（入力欄の「資料」ボタンでも入れられます）。'
      : 'タイトルを押すと内容を表示します。「保存」でこの端末に保存できます。'),
    h('div', { class: 'bl-tools' }, search, groupSel, lockSel, scopeSel),
    h('div', { class: 'bl-folder-bar' }, crumbs, newFolderBtn),
    table,
    h('div', { class: 'bl-foot' }, count, zipBtn, moveBtn));
  view.append(panel);

  // グループの並べ替え：グループを作った順。グループなしは最後
  const groupOrder = (b) => {
    if (!b.groups.length) return 1e9;
    const pos = (g) => { const i = gctx.groups.findIndex((x) => x.id === g.id); return i < 0 ? 999 : i; };
    return pos(b.groups[0]) * 1000 + (b.groups[1] ? pos(b.groups[1]) + 1 : 0);
  };
  const COLS = [
    { key: 'no', label: 'No.', value: (b) => b.no },
    { key: 'group', label: 'グループ', value: groupOrder },
    { key: 'title', label: 'タイトル', value: (b) => b.title },
    { key: 'publish_at', label: '公開日時', value: (b) => b.publish_at },
    { key: 'expire_at', label: '削除予定日時', value: (b) => b.expire_at || '9999' }, // 無期限は最後
  ];
  function drawHead() {
    const allBox = h('input', {
      type: 'checkbox', 'aria-label': '表示中の資料をすべて選ぶ',
      checked: visible().length > 0 && visible().every((b) => selected.has(b.id)),
      onchange: (e) => { visible().filter((b) => !(b.protected && !admin)).forEach((b) => (e.target.checked ? selected.add(b.id) : selected.delete(b.id))); draw(); },
    });
    head.replaceChildren(allBox, ...COLS.map((c) => {
      const active = sort.key === c.key;
      return h('div', { class: 'bl-hcell', 'data-key': c.key }, h('button', {
        type: 'button', class: 'sort' + (active ? ' active' : ''), 'aria-sort': active ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none',
        onclick: () => { if (active) sort.dir *= -1; else { sort.key = c.key; sort.dir = ['title', 'no', 'group'].includes(c.key) ? 1 : -1; } draw(); },
      }, c.label, h('span', { class: 'arrow', 'aria-hidden': 'true' }, active ? (sort.dir > 0 ? '▲' : '▼') : '')), colResizer(c.key));
    }), h('div', { class: 'bl-hcell', 'data-key': 'tail' }, admin ? h('span', { class: 'bl-admin-head' }, '操作') : null, colResizer('tail')));
  }
  function visible() {
    const key = normalizeSearch(search.value);
    const col = COLS.find((c) => c.key === sort.key);
    const lock = lockSel.value;
    const grp = groupSel.value;
    // 検索はタイトルのほか、グループ名・番号（「12」「0012」「No.12」）でも探せる
    const noKey = key.replace(/^no\.?/, '');
    // フォルダの名前でも探せる（例：「点呼」で、点呼フォルダの中の資料も出る）
    const hit = (b) => !key || normalizeSearch(b.title).includes(key) || b.groups.some((g) => normalizeSearch(g.name).includes(key)) || (/^\d+$/.test(noKey) && +noKey === b.no)
      || (b.folder_id && normalizeSearch(folderPathText(b.folder_id)).includes(key));
    const inGroup = (b) => grp === 'all' || (grp === 'none' ? !b.groups.length : b.groups.some((g) => String(g.id) === grp));
    const here = (b) => flatMode() || (b.folder_id ?? null) === curFolder;
    return items.filter((b) => here(b) && hit(b) && inGroup(b) && (lock === 'all' || (lock === 'locked') === !!b.protected))
      .sort((a, b) => {
        const x = col.value(a);
        const y = col.value(b);
        const r = typeof x === 'number' ? x - y : collator.compare(String(x), String(y));
        return (r * sort.dir) || (b.id - a.id);
      });
  }
  // 削除予定まで3日以内か
  function expireSoon(b) {
    const d = fromDbDate(b.expire_at);
    return !!d && d - Date.now() < 3 * 86400000;
  }
  function row(b) {
    const [stLabel, stCls] = BULLETIN_STATUS[b.status] || ['', ''];
    const viewOnly = b.protected && !admin; // パスワード付き：乗務員・オペレーターは見るだけ（まとめてダウンロードにも入れない）
    const box = h('input', {
      type: 'checkbox', 'aria-label': `${b.title}を選ぶ`, checked: selected.has(b.id), disabled: b.status === 'deleted' || b.status === 'ended' || viewOnly,
      title: viewOnly ? 'パスワード付きの資料は、まとめてダウンロードできません' : null,
      onchange: (e) => { if (e.target.checked) selected.add(b.id); else selected.delete(b.id); drawCount(); },
    });
    const titleCell = h('div', { class: 'bl-title-cell' },
      h('button', { class: 'bl-title', type: 'button', title: b.protected ? 'パスワードを入力して表示' : '内容を表示', disabled: b.status === 'deleted' || b.status === 'ended', onclick: () => openBulletinEntry(b, true) },
        h('span', { class: 'bulletin-kind ' + b.kind }, bulletinKindLabel(b)), ' ', b.protected ? h('span', { class: 'lock-mark', title: 'パスワード付き' }, '🔒') : null, b.title),
      h('span', { class: 'bl-sub' },
        b.is_new && b.status === 'published' ? h('span', { class: 'new-tag' }, 'NEW') : null,
        b.is_updated && b.status !== 'deleted' && b.status !== 'ended' ? h('span', { class: 'new-tag upd-tag', title: `${fmtWhen(b.replaced_at)} にファイルを差し替え` }, '更新') : null,
        admin ? h('span', { class: 'run-status ' + stCls }, b.purged ? '完全に削除済み' : stLabel) : null,
        admin && b.pw_failures ? h('button', { class: 'link warn-text', type: 'button', title: '誰がいつパスワードを間違えたか', onclick: () => showPwFailures(b) }, `パスワード違い ${b.pw_failures}回`) : null,
        // スマホの乗務員の一覧では、日時の列を出さずに、ここへ公開日時を入れる（削除予定は、近いときだけ）
        admin ? null : h('small', { class: 'bl-sub-when' }, `公開 ${fmtWhen(b.publish_at)}`),
        h('small', {}, fmtSize(b.size)),
        !admin && expireSoon(b) ? h('small', { class: 'bl-soon' }, `${fmtWhen(b.expire_at)}で見られなくなります`) : null,
        b.memo ? h('small', { class: 'bl-memo' }, b.memo) : null,
        flatMode() && b.folder_id ? h('small', { class: 'bl-folder-path' }, `📁 ${folderPathText(b.folder_id)}`) : null));
    const expireCell = admin && b.status !== 'deleted' && b.status !== 'ended'
      ? h('button', { class: 'link bl-expire', type: 'button', title: `削除予定 ${fmtDT(b.expire_at)}（押すと変更）`, 'aria-label': `削除予定 ${fmtDT(b.expire_at)}を変更` }, ...bulletinDtParts(b.expire_at))
      : h('span', { class: 'bl-expire', title: `削除予定 ${fmtDT(b.expire_at)}` }, ...bulletinDtParts(b.expire_at));
    if (expireCell.tagName === 'BUTTON') expireCell.addEventListener('click', () => openExpire(b));
    // 操作は2段（上：情報・共有・リンク・保存　下：編集・停止・削除）にして、横の幅を詰める
    let tail;
    if (!admin) {
      tail = viewOnly
        ? h('small', { class: 'hint view-only bl-tail' }, '見るだけ')
        : h('a', { class: 'btn ghost small bl-tail', href: bulletinUrl(b.id, true), download: '', title: 'この端末に保存' }, '保存');
    } else if (scope === 'ended') {
      tail = h('div', { class: 'bl-actions bl-tail' },
        h('div', { class: 'bl-act-line' },
          h('button', { class: 'icon-btn bl-info-btn', type: 'button', title: 'この資料の情報', 'aria-label': `${b.title}の情報`, onclick: () => openInfo(b) }, svgIcon('info')),
          h('small', { class: 'hint' }, b.purged ? 'ファイルは完全に削除' : (b.in_trash ? 'ごみ箱にあり' : 'ファイルなし'))),
        b.purged ? null : h('button', { class: 'btn ghost small', type: 'button', disabled: !b.in_trash && b.status === 'deleted', onclick: () => restore(b) }, '元に戻す'));
    } else {
      tail = h('div', { class: 'bl-actions bl-tail' },
        h('div', { class: 'bl-act-line' },
          h('button', { class: 'icon-btn bl-info-btn', type: 'button', title: 'この資料の情報（既読・日時・ファイルなど）', 'aria-label': `${b.title}の情報`, onclick: () => openInfo(b) }, svgIcon('info')),
          h('button', { class: 'btn ghost small', type: 'button', title: '乗務員を選んで、この資料のリンクを送ります', onclick: () => openShare(b) }, '共有'),
          h('button', { class: 'btn ghost small', type: 'button', title: 'メッセージに貼るリンクをコピー', onclick: () => copyText(bulletinSnippet(b)) }, 'リンク'),
          h('a', { class: 'btn ghost small', href: bulletinUrl(b.id, true), download: '', title: 'この端末に保存' }, '保存')),
        h('div', { class: 'bl-act-line' },
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => openEdit(b) }, '編集'),
          b.status === 'paused'
            ? h('button', { class: 'btn ghost small resume-btn', type: 'button', title: '一時停止をやめて、乗務員・オペレーターに見えるように戻します', onclick: () => setPaused(b, false) }, '再開')
            : h('button', { class: 'btn ghost small', type: 'button', title: '乗務員・オペレーターに見せないようにします（リンクからも開けなくなります。再開で元に戻せます）', onclick: () => setPaused(b, true) }, '停止'),
          h('button', { class: 'btn ghost small danger-text', type: 'button', title: b.protected ? 'ファイルを完全に削除します（元に戻せません）' : '一覧から外し、ファイルをごみ箱フォルダへ移します', onclick: () => remove(b) }, '削除')));
    }
    return h('div', { class: 'bl-cols bl-row' + (b.status === 'scheduled' ? ' scheduled' : '') + (b.status === 'paused' ? ' paused' : '') },
      box, h('span', { class: 'bl-no', title: `資料番号 ${fmtNo(b)}` }, fmtNo(b)),
      h('div', { class: 'bl-groups' }, b.groups.map(groupChip)),
      titleCell,
      h('span', { class: 'bl-date', title: `公開 ${fmtWhen(b.publish_at)}` }, ...bulletinDtParts(b.publish_at)), expireCell, tail);
  }
  function drawCount() {
    count.textContent = `${visible().length}件` + (selected.size ? `（${selected.size}件を選択中）` : '');
    zipBtn.disabled = selected.size === 0;
  }
  function draw() {
    if (curFolder !== null && !folders.some((x) => x.id === curFolder)) curFolder = null;   // 消されたフォルダ
    try { sessionStorage.setItem('cablink_bl_folder', curFolder ? String(curFolder) : ''); } catch { /* 使えなくてもよい */ }
    drawHead();
    drawCrumbs();
    const rows = visible();
    const subs = flatMode() ? [] : childFolders(curFolder).filter((x) => admin || folderCount(x.id) > 0);
    list.replaceChildren(...(rows.length || subs.length ? [...subs.map(folderRow), ...rows.map(row)]
      : [h('p', { class: 'empty' }, flatMode()
        ? (items.length ? '該当する資料はありません。' : (scope === 'ended' ? '終了・削除済みの資料はありません。' : '掲示資料はまだありません。'))
        : (curFolder === null && !items.length ? '掲示資料はまだありません。' : 'このフォルダは空です。'))]));
    drawCount();
    fitCols();
  }
  // ---- フォルダ ----
  // 検索・絞り込みをしているとき、終了・削除済みを見ているときは、フォルダに関係なくすべてから並べる（資料の下にフォルダの場所を出す）
  function flatMode() { return scope === 'ended' || !!normalizeSearch(search.value) || groupSel.value !== 'all' || lockSel.value !== 'all'; }
  const folderById = (id) => folders.find((x) => x.id === id) || null;
  function childFolders(parent) { return folders.filter((x) => (x.parent_id ?? null) === parent).sort((a, b) => collator.compare(a.name, b.name)); }
  function folderChain(id) {   // いちばん上から id までのフォルダ
    const out = [];
    let cur = folderById(id);
    let guard = 0;
    while (cur && guard++ < 10) { out.unshift(cur); cur = cur.parent_id ? folderById(cur.parent_id) : null; }
    return out;
  }
  const folderPathText = (id) => folderChain(id).map((x) => x.name).join(' › ');
  const folderLevel = (id) => folderChain(id).length;   // いちばん上＝0
  // そのフォルダ（中のフォルダも含む）に入っている、いま見えている資料の数
  function folderCount(id) {
    const ids = new Set([id]);
    let grew = true;
    while (grew) { grew = false; folders.forEach((x) => { if (x.parent_id && ids.has(x.parent_id) && !ids.has(x.id)) { ids.add(x.id); grew = true; } }); }
    return items.filter((b) => b.folder_id && ids.has(b.folder_id)).length;
  }
  function openFolder(id) { curFolder = id; selected.clear(); draw(); list.scrollIntoView?.({ block: 'nearest' }); }
  function drawCrumbs() {
    const chain = folderChain(curFolder);
    const flat = flatMode();
    setKids(crumbs,
      h('button', { class: 'link bl-crumb' + (curFolder === null ? ' here' : ''), type: 'button', disabled: flat, onclick: () => openFolder(null) }, '📁 資料'),
      chain.flatMap((x, i) => [h('span', { class: 'bl-crumb-sep', 'aria-hidden': 'true' }, '›'),
        h('button', { class: 'link bl-crumb' + (i === chain.length - 1 ? ' here' : ''), type: 'button', disabled: flat, onclick: () => openFolder(x.id) }, x.name)]),
      flat ? h('small', { class: 'hint bl-crumb-note' }, scope === 'ended' ? '（終了・削除済みは、すべてのフォルダから表示）' : '（検索・絞り込み中は、すべてのフォルダから探しています）') : null);
    if (newFolderBtn) { newFolderBtn.hidden = flat; newFolderBtn.disabled = folderLevel(curFolder) >= folderDepth; newFolderBtn.title = newFolderBtn.disabled ? `フォルダは${folderDepth}段までです` : 'いま開いているフォルダの中に、フォルダを作ります'; }
    if (moveBtn) moveBtn.hidden = scope === 'ended';
  }
  function folderRow(x) {
    const n = folderCount(x.id);
    const subN = childFolders(x.id).length;
    return h('div', { class: 'bl-folder-row' },
      h('button', { class: 'bl-folder-open', type: 'button', onclick: () => openFolder(x.id) },
        h('span', { class: 'bl-folder-icon', 'aria-hidden': 'true' }, '📁'),
        h('span', { class: 'bl-folder-name' }, x.name),
        h('small', { class: 'hint' }, [subN ? `フォルダ ${subN}` : null, `資料 ${n}件`].filter(Boolean).join('・'))),
      admin ? h('div', { class: 'bl-folder-actions' },
        h('button', { class: 'btn ghost small', type: 'button', onclick: () => openFolderName(x) }, '名前を変更'),
        h('button', { class: 'btn ghost small danger-text', type: 'button', title: '空のフォルダだけ削除できます', onclick: () => deleteFolder(x) }, '削除')) : null);
  }
  // フォルダを作る（x が null）・名前を変える
  function openFolderName(x) {
    const input = h('input', { type: 'text', maxlength: 40, value: x ? x.name : '', placeholder: '例：点呼資料', 'aria-label': 'フォルダ名' });
    const where = x ? null : (curFolder === null ? 'いちばん上' : folderPathText(curFolder));
    openDialog(x ? 'フォルダの名前を変更' : 'フォルダを作る', h('div', { class: 'stack' },
      where ? h('p', { class: 'hint' }, `作る場所：📁 ${where}`) : null,
      h('label', {}, 'フォルダ名（40文字まで）'), input,
      x ? null : h('p', { class: 'hint' }, `フォルダの中にフォルダを作れます（${folderDepth}段まで）。`)), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          const r = await run(() => api(x ? 'bulletin_folder_rename' : 'bulletin_folder_create', { body: x ? { id: x.id, name: input.value } : { name: input.value, parent_id: curFolder || '' } }));
          if (!r) return;
          folders = r.folders;
          close();
          toast(x ? 'フォルダの名前を変えました' : 'フォルダを作りました');
          draw();
        },
      }, x ? '変更する' : '作る'),
    ]);
    setTimeout(() => input.focus(), 50);
  }
  async function deleteFolder(x) {
    if (childFolders(x.id).length) { toast('中にフォルダがあるため削除できません。先に中のフォルダを削除してください', true); return; }
    if (folderCount(x.id)) { toast('中に資料があるため削除できません。先に資料をほかのフォルダへ移すか、削除してください', true); return; }
    if (!(await confirmDialog('フォルダの削除', `フォルダ「${x.name}」を削除します。よろしいですか？\n（公開が終わった資料・削除済みの資料が入っていた場合は、いちばん上へ移します）`, '削除する', true))) return;
    const r = await run(() => api('bulletin_folder_delete', { body: { id: x.id } }));
    if (!r) return;
    folders = r.folders;
    toast('フォルダを削除しました');
    load();
  }
  // フォルダを選ぶ欄（いちばん上・各フォルダを段に合わせて字下げ）
  function folderSelect(current) {
    const sel = h('select', { 'aria-label': 'フォルダ' }, h('option', { value: '' }, '📁 いちばん上（フォルダなし）'));
    const add = (parent, depth) => childFolders(parent).forEach((x) => { sel.append(h('option', { value: String(x.id) }, `${'　'.repeat(depth)}📁 ${x.name}`)); add(x.id, depth + 1); });
    add(null, 1);
    sel.value = current ? String(current) : '';
    return sel;
  }
  // 選んだ資料をフォルダへ移す
  function openMove() {
    if (!selected.size) { toast('移す資料に、チェックを入れてください', true); return; }
    const sel = folderSelect(curFolder);
    openDialog('フォルダへ移動', h('div', { class: 'stack' },
      h('p', {}, `選んだ資料 ${selected.size}件を、次のフォルダへ移します。`),
      h('label', {}, '移動先'), sel), (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          const r = await run(() => api('bulletin_move', { body: { ids: [...selected], folder_id: sel.value } }));
          if (!r) return;
          close();
          toast(`${r.moved}件を「${sel.value ? folderPathText(Number(sel.value)) : 'いちばん上'}」へ移しました`);
          selected.clear();
          load();
        },
      }, '移動する'),
    ]);
  }
  function downloadZip() {
    if (!selected.size) return;
    const a = h('a', { href: `api.php?action=bulletin_zip&ids=${[...selected].join(',')}`, download: '' });
    document.body.append(a);
    a.click();
    a.remove();
  }
  // 共有：乗務員を選んで、この資料のリンクをメッセージで送る（まとめて送信と同じ送り方。送信履歴にも残る）
  function openShare(b) {
    const target = h('select', { 'aria-label': '送信先', onchange: () => togglePicker() },
      h('option', { value: 'multi' }, '乗務員を選んで送信'),
      h('option', { value: 'online' }, 'ログイン中の乗務員'),
      h('option', { value: 'all' }, '全乗務員'));
    const picker = crewPicker();
    let pickerLoaded = false;
    function togglePicker() {
      picker.el.hidden = target.value !== 'multi';
      if (!picker.el.hidden && !pickerLoaded) { pickerLoaded = true; run(picker.load); }
    }
    // 勤務形態ごとの送信先も選べるようにする
    run(async () => {
      const d = await api('work_types');
      const opts = d.work_types.map((w) => h('option', { value: 'group:' + w.id }, `${w.name}グループ（${w.crew_count}人）`));
      target.querySelector('option[value="all"]').before(...opts);
    });
    const body = h('textarea', { rows: 4, maxlength: 2000, 'aria-label': 'メッセージ' });
    body.value = `資料を確認してください。\n${bulletinSnippet(b)}`;
    // 乗務員がすぐには開けない資料は、送る前に知らせる
    const notice = b.status === 'scheduled'
      ? `この資料は公開前です。乗務員は公開日時（${fmtWhen(b.publish_at)}）までリンクを開けません。`
      : b.status === 'paused' ? 'この資料は一時停止中です。再開するまで、乗務員はリンクを開けません。' : '';
    togglePicker();
    openDialog(`共有：${bulletinName(b)}`, h('div', { class: 'stack sched-form share-form' },
      notice ? h('p', { class: 'warn-text share-notice' }, '⚠️ ' + notice) : null,
      h('label', {}, '送信先', target), picker.el,
      h('label', {}, 'メッセージ（リンクの行は消さないでください）', body),
      h('p', { class: 'hint' }, '乗務員にはふつうのメッセージとして届き、リンクを押すとアプリの中で資料が開きます。送ったメッセージは「まとめて送信」の送信履歴に残り、既読も確かめられます。')),
    (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async (e) => {
          const [type, id] = target.value.split(':');
          if (!body.value.includes(`#doc=${b.id}`)) { toast('資料のリンクの行が消えています。キャンセルして、もう一度「共有」から開いてください', true); return; }
          let label = target.selectedOptions[0].textContent;
          if (type === 'multi') {
            if (!picker.selected.size) { toast('送る乗務員を選んでください', true); return; }
            label = `選んだ乗務員 ${picker.selected.size}人`;
          } else if (type === 'online') {
            const t = await run(() => api('threads'));
            const n = t ? t.threads.filter((x) => x.online).length : 0;
            if (!n) { toast('いまログインしている乗務員はいません', true); return; }
            label = `ログイン中の乗務員（いま${n}人）`;
          }
          if (!(await confirmDialog('共有の確認', `「${b.title}」のリンクを、${label} に送信します。よろしいですか？`, '送信する'))) return;
          const fd = new FormData();
          fd.append('target_type', type);
          fd.append('target_id', id || 0);
          fd.append('body', body.value);
          if (type === 'multi') picker.selected.forEach((uid) => fd.append('user_ids[]', uid));
          e.target.disabled = true;
          const r = await run(() => api('send', { form: fd }));
          e.target.disabled = false;
          if (!r) return;
          close();
          toast(`${label} に資料のリンクを送りました`);
        },
      }, '送信'),
    ], 'wide-dialog sched-dialog');
  }

  // 情報（エクスプローラーのプロパティのような画面）：既読・日時・ファイル・閲覧の回数などをまとめて見る
  async function openInfo(b) {
    const d = await run(() => api('bulletin_readers', { params: { id: b.id } }));
    if (!d) return;
    const st = d.stats || {};
    // 年・曜日まで入れた日時（2026/11/14(土) 07:00）
    const fmtFull = (s) => { const x = fromDbDate(s); return x ? `${x.getFullYear()}/${pad2(x.getMonth() + 1)}/${pad2(x.getDate())}(${'日月火水木金土'[x.getDay()]}) ${pad2(x.getHours())}:${pad2(x.getMinutes())}` : (s || null); };
    const read = d.readers.filter((r) => r.read_at);
    const total = d.readers.length;
    const pct = total ? Math.round((read.length / total) * 100) : 0;
    const lastRead = read.map((r) => r.read_at).sort().pop();
    const [stLabel] = BULLETIN_STATUS[b.status] || [b.status];
    const daysLeft = (() => { const x = fromDbDate(b.expire_at); return x ? Math.ceil((x - Date.now()) / 86400000) : null; })();
    const rowsOf = (pairs) => h('dl', { class: 'prop-list' }, pairs.filter(Boolean).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v === null || v === undefined || v === '' ? '—' : v)]));
    const section = (title, pairs) => h('section', { class: 'prop-section' }, h('h3', {}, title), rowsOf(pairs));
    const who = (when, name) => (when ? `${fmtFull(when)}${name ? `（${name}）` : ''}` : null);
    const bar = h('div', { class: 'prop-bar', role: 'img', 'aria-label': `既読 ${pct}%` }, h('span', { style: `width:${pct}%` }));
    const content = h('div', { class: 'prop' },
      h('div', { class: 'prop-head' },
        h('span', { class: 'bulletin-kind ' + b.kind }, bulletinKindLabel(b)),
        h('div', {}, h('b', { class: 'prop-title' }, `${b.protected ? '🔒 ' : ''}${b.title}`),
          h('div', { class: 'prop-sub' }, h('span', { class: 'bl-no' }, `No.${fmtNo(b)}`), ...b.groups.map(groupChip),
            h('span', { class: 'run-status ' + ((BULLETIN_STATUS[b.status] || [])[1] || '') }, b.purged ? '完全に削除済み' : stLabel)))),
      section('既読（乗務員）', [
        ['既読', h('div', { class: 'prop-read' }, h('b', {}, `${read.length} / ${total}人（${pct}%）`), bar)],
        ['未読', `${total - read.length}人`],
        ['最後に開いた', lastRead ? fmtFull(lastRead) : null],
        ['', h('button', { class: 'link', type: 'button', onclick: () => showReaders(b) }, '既読・未読の人を見る')],
      ]),
      section('日時', [
        ['公開日時', fmtFull(b.publish_at)],
        ['削除予定日時', b.expire_at ? `${fmtFull(b.expire_at)}${daysLeft !== null && daysLeft >= 0 && b.status !== 'ended' && b.status !== 'deleted' ? `（あと${daysLeft}日）` : ''}` : '無期限'],
        ['登録', who(b.created_at, b.created_by_name)],
        ['最終更新', who(b.updated_at, b.updated_by_name)],
        b.replaced_at ? ['ファイル差し替え', fmtFull(b.replaced_at)] : null,
        b.paused_at ? ['一時停止', `${fmtFull(b.paused_at)} から`] : null,
        b.deleted_at ? ['削除・期限切れ', fmtFull(b.deleted_at)] : null,
      ]),
      section('ファイル', [
        ['元のファイル名', b.original_name],
        ['種類', bulletinKindLabel(b)],
        ['大きさ', fmtSize(b.size)],
        b.pages > 1 ? ['ページ数', `${b.pages}ページ`] : null,
        ['保存場所', h('span', { class: 'prop-path' }, b.path)],
        ['ごみ箱', b.deleted_at ? (b.purged ? '完全に削除済み' : (b.in_trash ? 'あり（元に戻せます）' : 'なし')) : null],
      ].filter((p) => p && !(p[0] === 'ごみ箱' && !b.deleted_at))),
      section('保護', [
        ['パスワード', b.protected ? '🔒 あり（見るだけ・透かし入り）' : 'なし'],
        b.protected || b.pw_failures ? ['パスワード違い', b.pw_failures ? h('button', { class: 'link warn-text', type: 'button', onclick: () => showPwFailures(b) }, `${b.pw_failures}回（誰がいつ）`) : '0回'] : null,
      ]),
      section(`閲覧の記録（直近${st.keep_days || 180}日）`, [
        ['表示した回数', `${st.views || 0}回`],
        ['ダウンロード', `${st.downloads || 0}回${st.zips ? `（ほかにまとめてダウンロード ${st.zips}回）` : ''}`],
        ['開いた人', `${st.people || 0}人（運行管理者・オペレーターを含む）`],
        ['最後に開かれた', st.last_at ? fmtFull(st.last_at) : null],
        ['リンクを送った', `${st.shares || 0}件のメッセージ（保存期間内）`],
      ]),
      b.memo ? section('メモ', [['', h('span', { class: 'bl-memo' }, b.memo)]]) : null,
      section('リンク', [['', h('div', { class: 'prop-link' }, h('code', {}, bulletinLink(b.id)),
        h('button', { class: 'btn ghost small', type: 'button', onclick: () => copyText(bulletinSnippet(b)) }, 'コピー'))]]));
    openDialog('資料の情報', content, (close) => [
      b.status !== 'ended' && b.status !== 'deleted' ? h('button', { class: 'btn ghost', type: 'button', onclick: () => { close(); openShare(b); } }, '共有') : null,
      h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる'),
    ].filter(Boolean), 'wide-dialog prop-dialog');
  }

  async function showReaders(b) {
    const d = await run(() => api('bulletin_readers', { params: { id: b.id } }));
    if (!d) return;
    const read = d.readers.filter((r) => r.read_at);
    const unread = d.readers.filter((r) => !r.read_at);
    openDialog(b.title, h('div', { class: 'scroll-box' },
      h('h3', {}, `未読 ${unread.length}人`), h('p', {}, unread.map((r) => `${r.name}（${r.code}）`).join('、') || 'なし'),
      h('h3', {}, `既読 ${read.length}人`), h('p', {}, read.map((r) => `${r.name}（${fmtTime(r.read_at)}）`).join('、') || 'なし')),
    (close) => [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')]);
  }
  async function remove(b) {
    // パスワード付きは、ごみ箱に残さず完全に削除するので、必ず確認する（ふつうの資料は確認なし）
    if (b.protected && !(await confirmDialog('パスワード付き資料の削除',
      `🔒「${b.title}」を削除します。\nパスワード付きの資料は、ごみ箱フォルダに残さず、ファイルを完全に削除します。\n元に戻すことはできません。よろしいですか？`, '完全に削除する', true))) return;
    if (await run(() => api('bulletin_delete', { body: { id: b.id } })) !== undefined) {
      toast(b.protected ? `「${b.title}」を完全に削除しました` : `「${b.title}」を削除しました（「終了・削除済み」から元に戻せます）`);
      selected.delete(b.id);
      load();
    }
  }
  async function showPwFailures(b) {
    const d = await run(() => api('audit_logs', { params: { act: 'bulletin_unlock_failed', target_type: 'bulletin', target_id: b.id, limit: 200 } }));
    if (!d) return;
    openDialog(`パスワード違い：${bulletinName(b)}`, h('div', { class: 'scroll-box' },
      h('p', { class: 'hint' }, `この資料でパスワードを間違えた記録です（新しい順。操作ログに${d.keep_days}日間残ります）。`),
      d.logs.length ? h('table', {}, h('tr', {}, h('th', {}, '日時'), h('th', {}, '乗務員CD・氏名')),
        d.logs.map((l) => h('tr', {}, h('td', {}, fmtTime(l.at)), h('td', {}, `${l.user_code || ''} ${l.user_name || ''}`))))
        : h('p', {}, '記録はありません。')),
    (close) => [h('button', { class: 'btn primary', type: 'button', onclick: close }, '閉じる')]);
  }
  // 一時停止・再開（確認なし。再開で元に戻せるため）
  async function setPaused(b, paused) {
    const r = await run(() => api('bulletin_pause', { body: { id: b.id, paused: paused ? 1 : 0 } }));
    if (r === undefined) return;
    toast(paused
      ? `「${b.title}」を一時停止しました（乗務員・オペレーターには見えません。「再開」で元に戻せます）`
      : `「${b.title}」を再開しました（${r.status === 'scheduled' ? `公開日時 ${fmtWhen(b.publish_at)} に公開されます` : '公開中に戻りました'}）`);
    load();
  }
  async function restore(b) {
    const r = await run(() => api('bulletin_restore', { body: { id: b.id } }));
    if (r === undefined) return;
    toast(r.expire_at ? `元に戻しました（削除予定 ${fmtWhen(r.expire_at)}）` : '元に戻しました');
    load();
  }
  function openExpire(b) {
    const f = expireField(b.expire_at, () => fromDbDate(b.publish_at) > new Date() ? fromDbDate(b.publish_at) : new Date());
    openDialog('削除予定日時の変更', h('div', { class: 'stack' }, h('p', {}, b.title), f.el,
      h('p', { class: 'hint' }, '削除予定日時を過ぎると、乗務員の一覧から消え、ファイルはごみ箱フォルダへ移ります。')),
    (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          if (await run(() => api('bulletin_update', { body: { id: b.id, expire_at: f.value() } })) === undefined) return;
          close();
          toast('削除予定日時を変更しました');
          load();
        },
      }, '変更'),
    ]);
  }
  function openEdit(b) {
    const title = h('input', { type: 'text', maxlength: 200, value: b.title });
    const memo = h('textarea', { rows: 2, maxlength: 500, placeholder: 'メモ（任意。乗務員にも表示されます）' });
    memo.value = b.memo || '';
    const publish = h('input', { type: 'datetime-local', value: toLocalInput(fromDbDate(b.publish_at)) });
    const f = expireField(b.expire_at, () => new Date(publish.value || Date.now()));
    // パスワード：変えない／設定・変更する／保護を外す
    const pw = passwordFields();
    const pwMode = h('select', { 'aria-label': 'パスワード', onchange: () => { pw.el.hidden = pwMode.value !== 'set'; if (pwMode.value === 'set') pw.input.focus(); } },
      b.protected
        ? [h('option', { value: 'keep' }, '🔒 今のパスワードのまま'), h('option', { value: 'set' }, 'パスワードを変更する'), h('option', { value: 'remove' }, 'パスワード保護を外す')]
        : [h('option', { value: 'keep' }, 'パスワードなし（このまま）'), h('option', { value: 'set' }, '🔒 パスワードで保護する')]);
    pw.el.hidden = true;
    // ファイルの差し替え：資料番号・リンク・公開日時などはそのまま、ファイルだけ新しくする
    let newFile = null;
    let replaced = false;
    const fileName = h('span', { class: 'hint' }, '差し替えない');
    const resetReads = h('input', { type: 'checkbox', checked: true });
    const resetRow = h('label', { class: 'inline-check', hidden: true }, resetReads, ' 乗務員の既読を消して、一覧に「更新」と出す（新しい内容を見てもらう）');
    const clearBtn = h('button', { class: 'link', type: 'button', hidden: true, onclick: () => setFile(null) }, '取り消す');
    const fileInput = h('input', {
      type: 'file', hidden: true, accept: '.jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf',
      onchange: () => { const x = fileInput.files[0]; fileInput.value = ''; if (x) setFile(x); },
    });
    function setFile(x) {
      if (x && !/\.(jpe?g|png|webp|pdf)$/i.test(x.name)) { toast(`登録できるのは画像（jpg・png・webp）とPDFだけです：${x.name}`, true); return; }
      if (x && x.size > state.session.max_file_mb * 1048576) { toast(`1ファイル${state.session.max_file_mb}MBまでです：${x.name}`, true); return; }
      newFile = x;
      fileName.textContent = x ? `→ ${x.name}（${fmtSize(x.size)}）` : '差し替えない';
      fileName.classList.toggle('hint', !x);
      resetRow.hidden = !x;
      clearBtn.hidden = !x;
    }
    const replaceBox = h('div', { class: 'pw-box replace-box' },
      h('label', {}, 'ファイル'),
      h('p', { class: 'hint' }, `今のファイル：${b.original_name}（${bulletinKindLabel(b)}・${fmtSize(b.size)}）`),
      h('div', { class: 'row-actions' }, h('button', { class: 'btn ghost small', type: 'button', onclick: () => fileInput.click() }, '別のファイルに差し替える'), fileName, clearBtn),
      fileInput, resetRow,
      h('p', { class: 'hint' }, b.protected
        ? '資料番号・リンク・パスワードはそのままです。古いファイルは完全に削除します（PDFはページごとの画像に変換します）。'
        : '資料番号・リンクはそのままなので、送ったメッセージのリンクからも新しい内容が開きます。古いファイルはごみ箱フォルダへ移します。'));
    const gp = groupPicker(b.groups.map((g) => g.id), gctx);
    openDialog('資料の編集', h('div', { class: 'stack sched-form' },
      h('p', { class: 'hint' }, `資料番号 ${fmtNo(b)}`),
      h('label', {}, 'タイトル', title),
      h('div', {}, h('label', {}, 'グループ'), gp.el),
      h('label', {}, 'メモ', memo),
      h('label', {}, '公開日時', publish), h('div', {}, h('label', {}, '削除予定日時'), f.el),
      replaceBox,
      h('div', { class: 'pw-box' }, h('label', {}, 'パスワード', pwMode), pw.el),
      h('p', { class: 'hint' }, `保存場所：${b.path}`)),
    (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async (e) => {
          if (pwMode.value === 'set' && !pw.input.value) { toast('パスワードを入力してください', true); pw.input.focus(); return; }
          if (pwMode.value === 'remove' && !(await confirmDialog('パスワード保護を外す', `「${b.title}」のパスワード保護を外します。外すと、乗務員・オペレーターがパスワードなしで見たり保存したりできるようになります。よろしいですか？`, '外す', true))) return;
          if (newFile) {
            const fd = new FormData();
            fd.append('id', b.id);
            fd.append('file', newFile, newFile.name);
            if (resetReads.checked) fd.append('reset_reads', '1');
            e.target.disabled = true;
            const rr = await run(() => api('bulletin_replace', { form: fd }));
            e.target.disabled = false;
            if (!rr) return;
            setFile(null); // 差し替え済み（このあと保存に失敗しても、もう一度送らない）
            replaced = true;
            load();
          }
          const r = await run(() => api('bulletin_update', { body: {
            id: b.id, title: title.value, memo: memo.value, publish_at: publish.value, expire_at: f.value(), group_ids: gp.value(),
            password_mode: pwMode.value, password: pwMode.value === 'set' ? pw.input.value : '',
          } }));
          if (r === undefined) return;
          close();
          toast(replaced ? 'ファイルを差し替えて保存しました' : '保存しました');
          load();
        },
      }, '保存'),
    ], 'wide-dialog sched-dialog');
  }
  function openRegister() {
    const s = state.session;
    const files = [];
    const input = h('input', { type: 'file', multiple: true, accept: '.jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf', hidden: true, onchange: () => { addFiles(input.files); input.value = ''; } });
    const rows = h('div', { class: 'bl-upload-list' });
    const drawFiles = () => rows.replaceChildren(...(files.length ? files.map((f, i) => h('div', { class: 'bl-upload-row' },
      h('span', { class: 'bulletin-kind ' + (/\.pdf$/i.test(f.file.name) ? 'pdf' : 'image') }, /\.pdf$/i.test(f.file.name) ? 'PDF' : '画像'),
      (() => { const t = h('input', { type: 'text', maxlength: 200, value: f.title, 'aria-label': `${f.file.name}のタイトル` }); t.addEventListener('input', () => { f.title = t.value; }); return t; })(),
      h('small', { class: 'hint' }, `${f.file.name}（${fmtSize(f.file.size)}）`),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': '外す', title: '外す', onclick: () => { files.splice(i, 1); drawFiles(); } }, '×')))
      : [h('p', { class: 'hint' }, 'ファイルが選ばれていません。')]));
    function addFiles(list) {
      for (const file of list) {
        if (files.length >= 10) { toast('一度に登録できるのは10ファイルまでです', true); break; }
        if (!/\.(jpe?g|png|webp|pdf)$/i.test(file.name)) { toast(`登録できるのは画像（jpg・png・webp）とPDFだけです：${file.name}`, true); continue; }
        if (file.size > s.max_file_mb * 1048576) { toast(`1ファイル${s.max_file_mb}MBまでです：${file.name}`, true); continue; }
        files.push({ file, title: file.name.replace(/\.[^.]+$/, '') });
      }
      drawFiles();
    }
    drawFiles();
    const publishNow = h('input', { type: 'radio', name: 'bl-pub', checked: true });
    const publishLater = h('input', { type: 'radio', name: 'bl-pub' });
    const publishAt = h('input', { type: 'datetime-local', 'aria-label': '公開日時' });
    const syncPub = () => { publishAt.disabled = !publishLater.checked; if (publishLater.checked && !publishAt.value) { const d = new Date(); d.setHours(d.getHours() + 1, 0, 0, 0); publishAt.value = toLocalInput(d); } };
    publishNow.addEventListener('change', syncPub);
    publishLater.addEventListener('change', syncPub);
    syncPub();
    const f = expireField(undefined, () => (publishLater.checked && publishAt.value ? new Date(publishAt.value) : new Date()));
    const memo = h('textarea', { rows: 2, maxlength: 500, placeholder: 'メモ（任意。乗務員にも表示されます）' });
    const pw = passwordFields();
    const protect = h('input', { type: 'checkbox', onchange: () => { pw.el.hidden = !protect.checked; if (protect.checked) pw.input.focus(); } });
    pw.el.hidden = true;
    const drop = h('div', { class: 'bl-drop', onclick: () => input.click() }, '📎 ここを押してファイルを選ぶ（ドラッグ＆ドロップも可）',
      h('small', { class: 'hint' }, `画像（jpg・png・webp）・PDF、1ファイル${s.max_file_mb}MBまで、一度に10ファイルまで。1ファイル＝1資料になります。`));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragging'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('dragging'); addFiles(e.dataTransfer.files); });
    const gp = groupPicker([], gctx);
    const folderSel = folderSelect(curFolder);
    openDialog('資料を登録', h('div', { class: 'stack sched-form' },
      drop, input, rows,
      h('div', {}, h('label', {}, 'フォルダ（一度に登録する資料すべてを入れます）'), folderSel),
      h('div', {}, h('label', {}, 'グループ（一度に登録する資料すべてに付きます）'), gp.el),
      h('div', {}, h('label', {}, '公開日時'),
        h('div', { class: 'radio-row' }, h('label', { class: 'inline' }, publishNow, ' すぐ公開'), h('label', { class: 'inline' }, publishLater, ' 日時を指定'), publishAt)),
      h('div', {}, h('label', {}, '削除予定日時'), f.el),
      h('label', {}, 'メモ', memo),
      h('div', { class: 'pw-box' },
        h('label', { class: 'inline-check' }, protect, ' 🔒 パスワードで保護する（個人情報を含む資料など）'),
        pw.el),
      h('p', { class: 'hint' }, '「保存先」のフォルダの、登録年/月のフォルダに保存します。削除・期限切れのファイルはごみ箱フォルダへ移します（パスワード付きはごみ箱に残さず完全に削除します）。')),
    (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async (e) => {
          if (!files.length) { toast('登録するファイルを選んでください', true); return; }
          const fd = new FormData();
          files.forEach((x, i) => { fd.append(`files[${i}]`, x.file, x.file.name); fd.append(`titles[${i}]`, x.title); });
          fd.append('publish_at', publishLater.checked ? publishAt.value : '');
          fd.append('expire_at', f.value());
          fd.append('memo', memo.value);
          fd.append('folder_id', folderSel.value);
          const gids = gp.value();
          if (gids.length > gctx.perDoc) { toast(`グループは1つの資料に${gctx.perDoc}つまでです`, true); return; }
          gids.forEach((id) => fd.append('group_ids[]', id));
          if (protect.checked) {
            if (!pw.input.value) { toast('パスワードを入力してください', true); pw.input.focus(); return; }
            fd.append('protect', '1');
            fd.append('password', pw.input.value);
          }
          e.target.disabled = true;
          const r = await run(() => api('bulletin_create', { form: fd }));
          e.target.disabled = false;
          if (!r) return;
          close();
          toast(`${r.ids.length}件の資料を登録しました`);
          load();
        },
      }, '登録'),
    ], 'wide-dialog sched-dialog');
  }
  async function openDirSettings() {
    const d = await run(() => api('bulletin_settings'));
    if (!d) return;
    const dir = h('input', { type: 'text', value: d.dir, placeholder: d.default_dir });
    openDialog('掲示資料の保存先', h('div', { class: 'stack' },
      h('label', {}, '保存先フォルダ（サーバー上の絶対パス）', dir),
      h('p', { class: 'hint' }, `空欄にすると標準（${d.default_dir}）に戻ります。公開フォルダ（public_html）の中は指定できません。フォルダが無ければ作ります。`),
      h('p', { class: 'hint' }, '登録した資料は「保存先/登録年/月/」に、削除・期限切れの資料は「保存先/trash/登録年/月/」に入ります。ごみ箱のファイルは手作業で削除してください。保存先を変えても、前に登録した資料は元の場所のまま見られます。')),
    (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          const r = await run(() => api('bulletin_settings_save', { body: { dir: dir.value } }));
          if (!r) return;
          close();
          toast(`保存先を「${r.dir}」にしました`);
        },
      }, '保存'),
    ], 'wide-dialog');
  }
  async function load() {
    const d = await run(() => api('bulletins', { params: admin ? { scope } : {} }));
    if (!d) return;
    items = d.bulletins.map((b) => ({ ...b, groups: b.groups || [] }));
    gctx.groups = d.groups || [];
    gctx.max = d.group_max || 30;
    gctx.perDoc = d.groups_per_doc || 2;
    folders = d.folders || [];
    folderDepth = d.folder_depth || 3;
    drawGroupSel();
    const ids = new Set(items.map((b) => b.id));
    [...selected].forEach((id) => { if (!ids.has(id)) selected.delete(id); });
    draw();
  }
  refreshHook = null;
  load();
}

// ---- 運行管理者：操作ログ ----
// 誰が・いつ・何をしたか。期間・分類・利用者・文字で絞り込み、CSVで保存できる
const ROLE_SHORT = { admin: '管理者', operator: 'オペ', crew: '乗務員' };
function deviceLabel(ua) {
  if (!ua) return '';
  if (ua === 'cron') return 'サーバー（自動）';
  if (/iPhone|iPad/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Macintosh/.test(ua)) return 'Mac';
  return 'その他';
}
function viewLogs(view) {
  const from = h('input', { type: 'date', 'aria-label': '期間（から）' });
  const to = h('input', { type: 'date', 'aria-label': '期間（まで）' });
  const d7 = new Date(); d7.setDate(d7.getDate() - 6);
  from.value = toLocalInput(d7).slice(0, 10);
  to.value = toLocalInput(new Date()).slice(0, 10);
  const category = h('select', { 'aria-label': '操作の分類' }, h('option', { value: '' }, 'すべての操作'));
  const user = h('input', { type: 'search', placeholder: '利用者（乗務員CD・氏名）', 'aria-label': '利用者' });
  const text = h('input', { type: 'search', placeholder: '対象・内容の文字', 'aria-label': '対象・内容で検索' });
  const list = h('div', { class: 'log-list' });
  const more = h('button', { class: 'btn ghost small', type: 'button', hidden: true, onclick: () => load(true) }, 'さらに古い記録を表示');
  const summary = h('p', { class: 'hint' });
  let lastId = 0;
  let count = 0;
  const params = () => ({ from: from.value, to: to.value, category: category.value, user: user.value.trim(), q: text.value.trim() });
  const form = h('form', { class: 'log-filters', onsubmit: (e) => { e.preventDefault(); load(false); } },
    h('label', {}, '期間', h('span', { class: 'log-range' }, from, '〜', to)),
    h('label', {}, '分類', category), h('label', {}, '利用者', user), h('label', {}, '対象・内容', text),
    h('div', { class: 'row-actions' },
      h('button', { class: 'btn primary small', type: 'submit' }, '表示'),
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => { const u = new URL('api.php', location.href); u.searchParams.set('action', 'audit_csv'); Object.entries(params()).forEach(([k, v]) => v && u.searchParams.set(k, v)); location.href = u.href; } }, 'CSVで保存')));
  view.append(h('section', { class: 'panel' },
    h('h2', {}, '操作ログ'),
    h('p', { class: 'hint keep-hint' }, '運行管理者・オペレーター・乗務員の操作（ログイン、送信、取り消し、資料の閲覧・登録・削除、アカウントや設定の変更など）を記録しています。'),
    form, summary, list, more));
  function row(l) {
    return h('div', { class: 'log-row' + (/failed/.test(l.action) ? ' failed' : '') },
      h('span', { class: 'log-at' }, fmtWhen(l.at).replace(/^(\d+\/\d+\(.\)) /, '$1\n') + l.at.slice(16, 19)),
      h('span', { class: 'log-user' }, l.user_code ? h('b', {}, l.user_code) : null, ' ', l.user_name || '', l.role ? h('small', { class: 'hint' }, ` ${ROLE_SHORT[l.role] || l.role}`) : null,
        l.office && state.session.multi_office ? h('small', { class: 'hint' }, `・${l.office}`) : null),
      h('span', { class: 'log-action' }, h('span', { class: 'log-cat cat-' + l.category }, l.action_label)),
      h('span', { class: 'log-target' }, l.bulletin_no ? h('b', { class: 'bl-no' }, `No.${String(l.bulletin_no).padStart(4, '0')} `) : null, l.target || ''),
      h('span', { class: 'log-detail' }, l.detail || ''),
      h('small', { class: 'log-device hint', title: l.ua || '' }, [deviceLabel(l.ua), l.ip].filter(Boolean).join(' ')));
  }
  async function load(append) {
    const p = params();
    if (append) p.before_id = lastId;
    const d = await run(() => api('audit_logs', { params: { ...p, limit: 200 } }));
    if (!d) return;
    if (category.options.length === 1) {
      Object.entries(d.categories).forEach(([k, v]) => category.append(h('option', { value: k }, v)));
    }
    if (!append) {
      list.replaceChildren(h('div', { class: 'log-row log-head' }, ...['日時', '利用者', '操作', '対象', '内容', '端末・IP'].map((t) => h('span', {}, t))));
      count = 0;
    }
    d.logs.forEach((l) => list.append(row(l)));
    count += d.logs.length;
    if (d.logs.length) lastId = d.logs[d.logs.length - 1].id;
    more.hidden = !d.more;
    summary.textContent = count ? `${count}件を表示${d.more ? '（さらに古い記録があります）' : ''}。記録は${d.keep_days}日間残ります。` : `該当する記録はありません。記録は${d.keep_days}日間残ります。`;
    if (!count) list.replaceChildren();
  }
  refreshHook = null;
  load(false);
}

// ---- 管理者：接続状況 ----
function viewOnline(view) {
  const STATUS = { viewing: ['画面表示中', 'ok', 0], logged_in: ['ログイン中', 'mid', 1], offline: ['未ログイン', 'off', 2] };
  const summary = h('p', { class: 'hint' });
  const filter = h('select', { 'aria-label': '表示の絞り込み', onchange: () => draw() },
    h('option', { value: 'online' }, 'ログイン中のみ'), h('option', { value: 'all' }, 'すべて'));
  const search = searchBox(() => draw(), '利用者を検索');
  let users = [];
  const table = sortableTable([
    {
      key: 'status', label: '状態', value: (u) => STATUS[u.status][2],
      render: (u) => (u.status === 'offline' || u.id === state.session.user.id
        ? h('span', { class: 'status ' + STATUS[u.status][1] }, STATUS[u.status][0])
        : h('button', {
          type: 'button', class: 'status status-btn ' + STATUS[u.status][1],
          title: 'クリックでログアウトさせる', 'aria-label': `${u.name}をログアウトさせる（現在：${STATUS[u.status][0]}）`,
          onclick: () => forceLogout(u),
        }, STATUS[u.status][0] + (u.sessions > 1 ? `（${u.sessions}台）` : ''), h('span', { class: 'status-x', 'aria-hidden': 'true' }, '×'))),
    },
    { key: 'code', label: '乗務員CD', value: (u) => u.code },
    { key: 'name', label: '氏名', value: (u) => u.name },
    { key: 'radio', label: '無線番号', value: (u) => u.radio_no },
    { key: 'work', label: '勤務形態', value: (u) => (isStaff(u.role) ? ROLE_LABEL[u.role] : u.work_type) + (showOffice() && u.office ? `・${u.office}` : '') },
    {
      key: 'push', label: '通知', value: (u) => (u.push_devices > 0 ? 0 : 1),
      render: (u) => (u.push_devices > 0
        ? h('span', { class: 'status ok', title: `通知を受け取る端末 ${u.push_devices}台` }, u.push_devices > 1 ? `オン（${u.push_devices}台）` : 'オン')
        // 以前のアドレスの登録だけが残っている人（新しいアドレスで「通知をオンにする」を押し直していない。以前の登録は7日後に消える）
        : u.push_old_devices > 0
          ? h('span', { class: 'status mid', title: '以前のアドレスの通知だけが残っています。新しいアドレスで「通知をオンにする」を押し直してもらってください（以前の通知は、まもなく届かなくなります）' }, '要オン（旧）')
          : h('span', { class: 'status off' }, 'オフ')),
    },
    { key: 'login', label: 'ログイン', value: (u) => u.login_at, render: (u) => fmtTime(u.login_at) },
    // 自動ログアウトなし（期限が1年以上先）は「なし」と表示する
    { key: 'expires', label: '自動ログアウト', value: (u) => u.expires_at, render: (u) => (u.expires_at && new Date(u.expires_at.replace(' ', 'T')) - Date.now() > 365 * 86400000 ? 'なし' : fmtTime(u.expires_at)) },
    { key: 'seen', label: '最終応答', value: (u) => u.last_seen_at, render: (u) => fmtTime(u.last_seen_at) },
  ], () => users.filter((u) => (filter.value === 'all' || u.status !== 'offline') && matchesSearch(u, search.value.trim())), 'status');
  view.append(h('section', { class: 'panel' }, h('h2', {}, '接続状況'), summary,
    h('div', { class: 'toolbar' }, filter, search), table.el,
    h('p', { class: 'hint' }, '「画面表示中」「ログイン中」を押すと、その人をログアウトさせられます（その人のすべての端末が対象で、通知の登録も外れます）。'),
    h('p', { class: 'hint' }, '「通知」の台数は、通知を受け取るように設定した端末の数です。ブラウザとホーム画面のアプリは別の端末として数えます。')));
  async function forceLogout(u) {
    const who = `${u.name}（${u.code}）`;
    if (!(await confirmDialog('ログアウトさせる', `${who}をログアウトさせます。使用中の端末はログイン画面に戻ります。よろしいですか？`, 'ログアウトさせる', true))) return;
    const r = await run(() => api('force_logout', { body: { id: u.id } }));
    if (r) { toast(`${who}をログアウトさせました`); await load(); }
  }
  function draw() {
    const crew = users.filter((u) => u.role === 'crew');
    summary.textContent = `乗務員 ${crew.length}人中、画面表示中 ${crew.filter((u) => u.status === 'viewing').length}人、ログイン中（画面表示中を含む） ${crew.filter((u) => u.status !== 'offline').length}人、通知オン ${crew.filter((u) => u.push_devices > 0).length}人`
      + (crew.some((u) => !u.push_devices && u.push_old_devices)
        ? `（新しいアドレスで通知をオンにし直していない人 ${crew.filter((u) => !u.push_devices && u.push_old_devices).length}人：通知の欄が「要オン（旧）」の人）`
        : '');
    table.draw();
  }
  const load = async () => {
    const d = await run(() => api('online'));
    if (d) { users = d.users; draw(); }
  };
  refreshHook = load;
  load();
}

// ---- 管理者：アカウント ----
function viewAccounts(view) {
  const search = searchBox(() => table.draw(), 'アカウントを検索');
  let users = [];
  // 営業所が2つ以上あるときは、営業所の列と絞り込みを出す
  const multi = !!state.session.multi_office;
  const officeFilter = h('select', { class: 'scope-select', 'aria-label': '営業所で絞り込む', hidden: !multi, onchange: () => table.draw() },
    h('option', { value: '' }, '営業所：すべて'), (state.session.offices || []).map((o) => h('option', { value: o.id }, o.name)));
  const table = sortableTable([
    { key: 'code', label: '乗務員CD', value: (u) => u.code },
    { key: 'name', label: '氏名', value: (u) => u.name },
    { key: 'radio', label: '無線番号', value: (u) => u.radio_no },
    { key: 'role', label: '区分', value: (u) => ROLE_LABEL[u.role] || u.role },
    ...(multi ? [{ key: 'office', label: '営業所', value: (u) => u.office || '' }] : []),
    { key: 'work', label: '勤務形態', value: (u) => u.work_type },
    { key: 'state', label: '状態', value: (u) => [!u.is_active ? '無効' : '有効', u.must_change_password ? 'PW未変更' : null, u.locked ? 'ロック中' : null].filter(Boolean).join('・') },
    { key: 'last', label: '最終ログイン', value: (u) => u.last_login_at, render: (u) => fmtTime(u.last_login_at) },
    {
      key: 'ops', label: '操作', sort: false, cls: 'row-actions', value: () => '',
      render: (u) => h('span', { class: 'row-actions' },
        h('button', { class: 'link', type: 'button', onclick: () => editUser(u) }, '修正'),
        h('button', { class: 'link', type: 'button', onclick: () => resetPw(u) }, 'PW再発行'),
        u.id === state.session.user.id ? null : h('button', { class: 'link', type: 'button', onclick: () => printUsers([u]) }, '印刷'),
        h('button', { class: 'link', type: 'button', onclick: () => toggleActive(u) }, u.is_active ? '無効化' : '有効化'),
        h('button', { class: 'link danger', type: 'button', onclick: () => removeUser(u) }, '削除')),
    },
  ], () => users.filter((u) => matchesSearch(u, search.value.trim()) && (!officeFilter.value || String(u.office_id) === officeFilter.value)), 'code', (u) => (u.is_active ? '' : 'inactive'));
  view.append(h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, 'アカウント'),
      h('div', { class: 'top-buttons' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => printPicker() }, 'まとめて印刷'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => importDialog(load) }, 'CSVで一括登録'),
        h('button', { class: 'btn primary', type: 'button', onclick: () => editUser(null) }, '追加'))),
    h('div', { class: 'bl-tools' }, search, officeFilter), table.el,
    h('p', { class: 'hint' }, '無線番号は、乗務員が最後にログインしたときに入力した番号です。')));

  async function load() {
    const d = await run(() => api('users'));
    if (d) { users = d.users; table.draw(); }
  }

  async function editUser(u) {
    const wt = await run(() => api('work_types'));
    if (!wt) return;
    const og = await run(() => api('org_settings'));
    if (!og) return;
    // 所属営業所（乗務員）・ふだんの営業所（運行管理者・オペレーター）。営業所が1つの間は出さない
    const office = h('select', { id: 'f-office' }, og.offices.map((o) => h('option', { value: o.id, selected: u ? u.office_id === o.id : false }, o.name)));
    const officeLabel = h('label', { for: 'f-office' }, '所属営業所');
    const officeWrap = h('div', { class: 'stack', hidden: og.offices.length <= 1 }, officeLabel, office,
      h('small', { class: 'hint' }, '運行管理者・オペレーターは、ログインのときに選ぶ営業所の、最初に選ばれている営業所になります。'));
    const code = h('input', { id: 'f-code', value: u ? u.code : '', required: true, maxlength: 30 });
    const name = h('input', { id: 'f-name', value: u ? u.name : '', required: true, maxlength: 100 });
    const role = h('select', { id: 'f-role', onchange: () => { workWrap.hidden = isStaff(role.value); } },
      h('option', { value: 'crew', selected: !u || u.role === 'crew' }, '乗務員'),
      h('option', { value: 'admin', selected: u && u.role === 'admin' }, '運行管理者'),
      h('option', { value: 'operator', selected: u && u.role === 'operator' }, 'オペレーター'));
    const work = h('select', { id: 'f-work' }, wt.work_types.map((w) =>
      h('option', { value: w.id, selected: u && u.work_type_id === w.id }, `${w.name}（${w.logout_hours === 0 ? '自動ログアウトなし' : w.logout_hours + '時間で自動ログアウト'}）`)));
    const workWrap = h('div', { class: 'stack', hidden: !!(u && isStaff(u.role)) }, h('label', { for: 'f-work' }, '勤務形態'), work);
    const err = h('p', { class: 'form-error', role: 'alert' });
    const form = h('form', { class: 'stack' },
      h('label', { for: 'f-code' }, '乗務員CD（社員番号）'), code,
      h('label', { for: 'f-name' }, '氏名'), name,
      h('label', { for: 'f-role' }, '区分'), role, workWrap, officeWrap, err,
      u ? h('p', { class: 'hint' }, '勤務形態の変更は、次回ログインから自動ログアウト時間に反映されます。') : null);
    form.addEventListener('submit', (e) => e.preventDefault());
    openDialog(u ? 'アカウントの修正' : 'アカウントの追加', form, (close) => [
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async () => {
          if (!form.reportValidity()) return;
          const body = { code: code.value, name: name.value, role: role.value, work_type_id: work.value, office_id: office.value };
          try {
            if (u) {
              await api('user_update', { body: { ...body, id: u.id } });
              toast('修正しました');
              close();
            } else {
              const r = await api('user_create', { body });
              close();
              const wtName = (wt.work_types.find((w) => String(w.id) === String(body.work_type_id)) || {}).name || '';
              const ofName = og.offices.length > 1 ? (og.offices.find((o) => String(o.id) === String(body.office_id)) || {}).name || '' : '';
              showPassword({ ...body, work_type: isStaff(body.role) ? '' : wtName, office: ofName }, r.password);
            }
            load();
          } catch (e) { err.textContent = e.message; }
        },
      }, u ? '保存' : '追加'),
    ]);
  }

  // 配布用紙の印刷：パスワードを再発行してから印刷する
  async function printUsers(list) {
    const names = list.length === 1 ? `${list[0].name}（${list[0].code}）` : `${list.length}人`;
    const ok = await confirmDialog('配布用紙の印刷',
      `${names}のパスワードを新しい初期パスワードに再発行して、配布用紙を印刷します。今のパスワードは使えなくなり、ログイン中の人はログアウトされます。`,
      '再発行して印刷');
    if (!ok) return false;
    const r = await run(() => api('users_reset_passwords', { body: { ids: list.map((u) => u.id) } }));
    if (!r) return false;
    load();
    printSlips(r.users);
    toast(`${r.users.length}人分の初期パスワードを再発行しました`);
    return true;
  }

  function printPicker() {
    const me = state.session.user.id;
    const selected = new Set();
    let filter = 'pending';
    const pickSearch = searchBox(() => draw(), '印刷するアカウントを検索');
    const chips = h('div', { class: 'filter-chips', role: 'group', 'aria-label': '絞り込み' });
    const count = h('strong', { class: 'pick-count', 'aria-live': 'polite' });
    const list = h('div', { class: 'pick-list' });
    const defs = [
      ['pending', 'PW未変更', (u) => u.must_change_password],
      ['all', 'すべて', () => true],
      ['crew', '乗務員', (u) => u.role === 'crew'],
      ['staff', '運行管理者・オペ', (u) => isStaff(u.role)],
    ];
    const candidates = () => users.filter((u) => u.id !== me && u.is_active);
    const visible = () => candidates().filter((u) => defs.find(([k]) => k === filter)[2](u) && matchesSearch(u, pickSearch.value.trim()));
    const printBtn = h('button', { class: 'btn primary', type: 'button', disabled: true }, '再発行して印刷');
    function drawCount() {
      count.textContent = `選択中 ${selected.size}人`;
      printBtn.disabled = selected.size === 0;
      printBtn.textContent = selected.size ? `再発行して印刷（${selected.size}人）` : '再発行して印刷';
    }
    function draw() {
      chips.replaceChildren(...defs.map(([key, label, fn]) => h('button', {
        type: 'button', class: key === filter ? 'active' : '', 'aria-pressed': key === filter ? 'true' : 'false',
        onclick: () => { filter = key; draw(); },
      }, `${label} ${candidates().filter(fn).length}`)));
      const rows = visible();
      list.replaceChildren(...(rows.length ? rows.map((u) => {
        const id = 'print-pick-' + u.id;
        return h('label', { class: 'pick-item', for: id },
          h('input', { type: 'checkbox', id, checked: selected.has(u.id), onchange: (e) => { if (e.target.checked) selected.add(u.id); else selected.delete(u.id); drawCount(); } }),
          h('span', {}, u.name),
          h('small', {}, `${u.code}・${isStaff(u.role) ? ROLE_LABEL[u.role] : (u.work_type || '')}${u.must_change_password ? '・PW未変更' : ''}`));
      }) : [h('p', { class: 'empty' }, '該当するアカウントはありません。')]));
      drawCount();
    }
    const content = h('div', { class: 'stack' },
      h('p', { class: 'hint' }, '選んだ人のパスワードを新しい初期パスワードに再発行し、A4の配布用紙を1人1枚で印刷します。自分のアカウントと無効のアカウントは選べません。'),
      h('div', { class: 'picker-head' }, count,
        h('button', { class: 'btn ghost small', type: 'button', onclick: () => { visible().forEach((u) => selected.add(u.id)); draw(); } }, '表示中をすべて選択'),
        h('button', { class: 'btn ghost small', type: 'button', onclick: () => { selected.clear(); draw(); } }, '選択をすべて解除')),
      pickSearch, chips, list);
    openDialog('配布用紙をまとめて印刷', content, (close) => {
      printBtn.addEventListener('click', async () => {
        const picked = users.filter((u) => selected.has(u.id));
        if (await printUsers(picked)) close();
      });
      return [h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'キャンセル'), printBtn];
    }, 'wide-dialog');
    draw();
  }

  async function resetPw(u) {
    if (!(await confirmDialog('パスワードの再発行', `${u.name}（${u.code}）のパスワードを再発行します。現在のログインは解除され、ロックも解除されます。`, '再発行する'))) return;
    const r = await run(() => api('user_reset_password', { body: { id: u.id } }));
    if (r) { showPassword(u, r.password); load(); }
  }

  async function toggleActive(u) {
    if (u.is_active && !(await confirmDialog('アカウントの無効化', `${u.name}（${u.code}）を無効にします。ログインできなくなり、現在のログインも解除されます。`, '無効にする', true))) return;
    const r = await run(() => api('user_set_active', { body: { id: u.id, active: !u.is_active } }));
    if (r) load();
  }

  async function removeUser(u) {
    if (!(await confirmDialog('アカウントの削除', `${u.name}（${u.code}）を完全に削除します。元に戻せません。退職者などは「無効化」でも利用を止められます。`, '削除する', true))) return;
    const r = await run(() => api('user_delete', { body: { id: u.id } }));
    if (r) { toast('削除しました'); load(); }
  }

  refreshHook = null;
  load();
}

// ---- 管理者：CSVでの一括登録 ----
function downloadCsv(filename, rows) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // 先頭にBOMを付けると、Excelで開いても文字化けしない
  const text = '﻿' + rows.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function importDialog(onDone) {
  const wt = await run(() => api('work_types'));
  if (!wt) return;
  const typeNames = wt.work_types.map((w) => w.name);
  const og = await run(() => api('org_settings'));
  const officeNames = og ? og.offices.map((o) => o.name) : [];
  const STATUS = { ok: ['登録できます', 'ok'], created: ['登録しました', 'ok'], skip: ['登録済み', 'mid'], error: ['エラー', 'err'] };
  let file = null;
  let created = false;
  const result = h('div', { class: 'stack' });
  const fileInput = h('input', {
    id: 'csv-file', type: 'file', accept: '.csv,text/csv',
    onchange: () => { file = fileInput.files[0] || null; if (file) preview(); },
  });

  const table = (rows, withPassword) => h('div', { class: 'table-wrap import-table' }, h('table', {},
    h('thead', {}, h('tr', {}, ['行', '結果', '乗務員CD', '氏名', '区分', '勤務形態', '営業所', withPassword ? '初回パスワード' : '内容'].map((t) => h('th', {}, t)))),
    h('tbody', {}, rows.map((r) => h('tr', { class: 'import-' + STATUS[r.status][1] },
      h('td', {}, r.line),
      h('td', {}, h('span', { class: 'status ' + (STATUS[r.status][1] === 'err' ? 'err' : STATUS[r.status][1]) }, STATUS[r.status][0])),
      h('td', {}, r.code || '—'), h('td', {}, r.name || '—'),
      h('td', {}, ROLE_LABEL[r.role] || '—'),
      h('td', {}, r.work_type || '—'),
      h('td', {}, r.office || '—'),
      h('td', { class: withPassword && r.password ? 'pw-cell' : 'import-msg' }, withPassword && r.password ? r.password : (r.message || '')))))));

  async function send(dryRun) {
    const fd = new FormData();
    fd.append('file', file, file.name);
    fd.append('dry_run', dryRun ? '1' : '0');
    return api('users_import', { form: fd });
  }

  async function preview() {
    result.replaceChildren(h('p', { class: 'hint' }, '読み込み中…'));
    const d = await run(() => send(true));
    if (!d) { result.replaceChildren(); return; }
    const c = d.counts;
    result.replaceChildren(
      h('p', { class: 'import-summary' }, `登録できる ${c.ok}件、登録済み ${c.skip}件、エラー ${c.error}件`),
      c.error ? h('p', { class: 'hint' }, 'エラーの行は登録されません。CSVを直して選び直すか、エラー以外の行だけ登録できます。') : null,
      table(d.rows, false),
      h('button', {
        class: 'btn primary wide', type: 'button', disabled: c.ok === 0,
        onclick: async (e) => {
          e.target.disabled = true;
          const r = await run(() => send(false));
          if (!r) { e.target.disabled = false; return; }
          created = true;
          showCreated(r);
        },
      }, c.ok ? `${c.ok}件を登録する` : '登録できる行がありません'));
  }

  function showCreated(d) {
    const done = d.rows.filter((r) => r.status === 'created');
    const save = () => downloadCsv(`初回パスワード_${new Date().toISOString().slice(0, 10)}.csv`,
      [['乗務員CD', '氏名', '区分', '勤務形態', '営業所', '初回パスワード'],
        ...done.map((r) => [r.code, r.name, ROLE_LABEL[r.role] || r.role, r.work_type, r.office || '', r.password])]);
    fileInput.disabled = true;
    result.replaceChildren(
      h('p', { class: 'import-summary' }, `${d.counts.created}件を登録しました。`),
      h('p', { class: 'warn-box' }, '初回パスワードは、この画面を閉じると二度と表示できません。「パスワード一覧を保存」で保存し、本人に伝えたら保存したファイルは削除してください。'),
      h('button', { class: 'btn primary wide', type: 'button', onclick: () => printSlips(state.session.multi_office ? done : done.map((r) => ({ ...r, office: '' }))) }, `配布用紙を印刷（${done.length}人分・A4で1人1枚）`),
      h('button', { class: 'btn ghost wide', type: 'button', onclick: save }, 'パスワード一覧を保存（CSV）'),
      table(d.rows, true));
  }

  const template = () => downloadCsv('アカウント登録ひな形.csv', [
    ['乗務員CD', '氏名', '区分', '勤務形態', '営業所'],
    ['1001', '山田 太郎', '乗務員', typeNames[0] || '日勤', officeNames[0] || ''],
    ['1002', '佐藤 花子', '乗務員', typeNames[2] || typeNames[0] || '日勤', officeNames[1] || officeNames[0] || ''],
    ['9001', '鈴木 一郎', '運行管理者', '', officeNames[0] || ''],
    ['9101', '高橋 次郎', 'オペレーター', '', officeNames[0] || ''],
  ]);

  const content = h('div', { class: 'stack' },
    h('ul', { class: 'import-help' },
      h('li', {}, '列は「乗務員CD、氏名、区分、勤務形態、営業所」の順です。1行目に見出しがあっても、なくても読み込めます。'),
      h('li', {}, `営業所は ${officeNames.join('／') || '（設定画面で登録した営業所）'} のどれかを書きます。空欄なら ${officeNames[0] || '最初の営業所'} になります。`),
      h('li', {}, `区分は「乗務員」「運行管理者」「オペレーター」のどれか（空欄は乗務員）。勤務形態は ${typeNames.join('／')} のどれかを書きます（運行管理者・オペレーターは空欄）。`),
      h('li', {}, 'Excelで「CSV（コンマ区切り）」として保存したファイルをそのまま選べます。'),
      h('li', {}, '登録済みの乗務員CDは変更せずに飛ばします。登録前に内容を確認できます。')),
    h('button', { class: 'btn ghost', type: 'button', onclick: template }, 'ひな形をダウンロード'),
    h('label', { for: 'csv-file' }, 'CSVファイルを選択'), fileInput,
    result);
  openDialog('CSVで一括登録', content, (close) => [h('button', {
    class: 'btn ghost', type: 'button',
    onclick: async () => {
      if (created && !(await confirmDialog('画面を閉じる', '閉じると初回パスワードは二度と表示できません。保存しましたか？', '閉じる'))) return;
      close();
      if (created) onDone();
    },
  }, '閉じる')], 'wide-dialog import-dialog');
}

// ---- 管理者：設定 ----
function viewSettings(view) {
  const typesBox = h('div', { class: 'stack' });
  const retention = h('input', { id: 's-ret', type: 'number', min: 1, max: 365, required: true });
  const adminHours = h('input', { id: 's-adm', type: 'number', min: 0, max: 72, required: true });
  const form = h('form', {
    class: 'stack',
    onsubmit: (e) => {
      e.preventDefault();
      run(async () => {
        await api('settings_save', { body: { retention_days: retention.value, admin_logout_hours: adminHours.value } });
        state.session.retention_days = +retention.value;
        toast('保存しました');
      });
    },
  },
  h('label', { for: 's-ret' }, 'メッセージ・ファイルの保存期間（日）'), retention,
  h('p', { class: 'hint' }, '変更後に送信するメッセージから適用されます。'),
  h('label', { for: 's-adm' }, '運行管理者・オペレーターの自動ログアウト（時間）'), adminHours,
  h('p', { class: 'hint' }, '0にすると自動ログアウトしません。'),
  h('button', { class: 'btn primary', type: 'submit' }, '保存'));

  const quickEditors = {};
  function quickEditor(audience, title) {
    const id = 'q-' + audience;
    const area = h('textarea', { id, rows: 8 });
    quickEditors[audience] = area;
    return h('div', { class: 'stack' },
      h('label', { for: id }, title), area,
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: () => run(async () => {
          await api('quick_messages_save', { body: { audience, lines: area.value.split('\n') } });
          state.quick = null;
          toast('定型文を保存しました');
        }),
      }, '保存'));
  }

  function typeRow(w) {
    const name = h('input', { value: w ? w.name : '', placeholder: '勤務形態名', 'aria-label': '勤務形態名', maxlength: 50 });
    const hours = h('input', { type: 'number', min: 0, max: 72, value: w ? w.logout_hours : 14, 'aria-label': '自動ログアウト時間（0は自動ログアウトなし）' });
    // 最大拘束時間（乗務記録の帰庫期限＝出庫時刻＋この時間）。0.5時間刻み
    const restraint = h('input', { type: 'number', min: 1, max: 30, step: 0.5, value: w && w.restraint_minutes ? w.restraint_minutes / 60 : 13, 'aria-label': '最大拘束時間（時間）', title: '最大拘束時間（営収メモの帰庫期限＝出庫時刻＋この時間）' });
    // 休憩の通知（出庫または前の休憩から、この時間たったら乗務員に休憩をすすめる）。空欄・0は通知しない
    const breakAlert = h('input', { type: 'number', min: 0, max: 12, step: 0.5, value: w && w.break_alert_minutes ? w.break_alert_minutes / 60 : '', placeholder: 'なし', 'aria-label': '休憩の通知（時間。空欄は通知しない）', title: '出庫または前の休憩から、この時間たったら乗務員に休憩をすすめる通知を送ります（空欄・0は通知しない）' });
    return h('div', { class: 'type-row' }, name,
      h('label', { class: 'type-field' }, h('small', {}, '自動ログアウト'), h('span', {}, hours, '時間')),
      h('label', { class: 'type-field' }, h('small', {}, '最大拘束'), h('span', {}, restraint, '時間')),
      h('label', { class: 'type-field' }, h('small', {}, '休憩の通知'), h('span', {}, breakAlert, '時間')),
      h('button', {
        class: 'btn ghost small', type: 'button',
        onclick: () => run(async () => {
          await api('work_type_save', { body: { id: w ? w.id : 0, name: name.value, logout_hours: hours.value, restraint_hours: restraint.value, break_alert_hours: breakAlert.value } });
          toast('保存しました');
          await load();
        }),
      }, w ? '保存' : '追加'),
      w ? h('button', {
        class: 'link danger', type: 'button',
        onclick: () => run(async () => {
          await api('work_type_delete', { body: { id: w.id } });
          toast('削除しました');
          await load();
        }),
      }, '削除') : h('span', {}));
  }

  async function load() {
    const d = await run(() => api('work_types'));
    if (d) typesBox.replaceChildren(...d.work_types.map(typeRow), typeRow(null));
  }

  // 会社名・営業所・オペレーターの見える範囲
  const orgBox = h('div', { class: 'stack' });
  let org = { company_name: '', operator_scope: 'all', offices: [] };
  function drawOrg() {
    const company = h('input', { type: 'text', maxlength: 60, value: org.company_name, placeholder: '例：〇〇交通株式会社', 'aria-label': '会社名' });
    const canonical = h('input', { type: 'url', maxlength: 200, value: org.canonical_url || '', placeholder: '例：https://cablink.example.com/', 'aria-label': 'CabLinkのアドレス' });
    const newName = h('input', { type: 'text', maxlength: 40, placeholder: '新しい営業所の名前', 'aria-label': '新しい営業所の名前' });
    const scopeRadio = (value, label, desc) => h('label', { class: 'radio-line' },
      h('input', { type: 'radio', name: 'op-scope', value, checked: org.operator_scope === value,
        onchange: () => saveOrg({ operator_scope: value }, value === 'office' ? 'オペレーターは、ログインで選んだ営業所の乗務員だけが見えるようにしました' : 'オペレーターは、全営業所の乗務員が見えるようにしました') }),
      h('span', {}, h('b', {}, label), h('br'), h('small', { class: 'hint' }, desc)));
    const move = (i, d) => {
      const ids = org.offices.map((o) => o.id);
      [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
      run(async () => { org = await api('office_sort', { body: { ids } }); drawOrg(); });
    };
    orgBox.replaceChildren(
      h('h3', {}, '会社名'),
      h('p', { class: 'hint' }, 'ログイン画面・上部のバー・ブラウザのタブ・配布用紙に出ます。空欄にすると出しません。'),
      h('div', { class: 'grp-add' }, company, h('button', { class: 'btn primary small', type: 'button', onclick: () => saveOrg({ company_name: company.value }, '会社名を保存しました（ほかの人は、アプリを開き直すと反映されます）') }, '保存')),
      h('h3', {}, 'CabLinkのアドレス'),
      h('p', { class: 'hint' }, 'CabLinkのアドレスを変えたときに、新しいアドレス（例：https://cablink.example.com/）を入れます。入れると、ほかのアドレス（以前のアドレス）で開いた人に「アドレスが変わりました」と知らせ、配布用紙のQRコードもこのアドレスになります。ふだんは空欄のままでかまいません。'),
      h('div', { class: 'grp-add' }, canonical, h('button', { class: 'btn primary small', type: 'button', onclick: () => saveOrg({ canonical_url: canonical.value }, canonical.value.trim() ? 'CabLinkのアドレスを保存しました' : 'CabLinkのアドレスを空欄にしました') }, '保存')),
      h('h3', {}, '営業所'),
      h('p', { class: 'hint' }, '乗務員の所属営業所と、運行管理者・オペレーターがログインで選ぶ営業所です。2つ以上あるときだけ、ログイン画面に営業所の選択欄が出ます。所属しているアカウントがある営業所は削除できません（先にアカウントの所属営業所を付け替えてください）。'),
      h('div', { class: 'office-list' }, org.offices.map((o, i) => {
        const name = h('input', { type: 'text', maxlength: 40, value: o.name, 'aria-label': `${o.name}の名前` });
        return h('div', { class: 'office-row' },
          h('span', { class: 'office-order' },
            h('button', { class: 'icon-btn', type: 'button', disabled: i === 0, 'aria-label': '上へ', title: '上へ', onclick: () => move(i, -1) }, '▲'),
            h('button', { class: 'icon-btn', type: 'button', disabled: i === org.offices.length - 1, 'aria-label': '下へ', title: '下へ', onclick: () => move(i, 1) }, '▼')),
          name,
          h('small', { class: 'hint' }, `乗務員${o.crew_count}人・管理者等${o.staff_count}人`),
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => run(async () => { org = await api('office_save', { body: { id: o.id, name: name.value } }); drawOrg(); toast('営業所の名前を変えました'); }) }, '名前を保存'),
          h('button', {
            class: 'link danger', type: 'button', disabled: org.offices.length <= 1,
            onclick: async () => {
              if (!(await confirmDialog('営業所の削除', `営業所「${o.name}」を削除します。よろしいですか？`, '削除する', true))) return;
              const r = await run(() => api('office_delete', { body: { id: o.id } }));
              if (r) { org = r; drawOrg(); toast(`営業所「${o.name}」を削除しました`); }
            },
          }, '削除'));
      })),
      h('div', { class: 'grp-add' }, newName, h('button', {
        class: 'btn ghost small', type: 'button',
        onclick: () => run(async () => { org = await api('office_save', { body: { name: newName.value } }); drawOrg(); toast('営業所を追加しました'); }),
      }, '＋ 追加')),
      h('h3', {}, 'オペレーターの見える範囲'),
      h('div', { class: 'stack' },
        scopeRadio('all', '全体', 'すべての営業所の乗務員のトーク・まとめて送信・定期送信・接続状況・通知を扱います。'),
        scopeRadio('office', '自分の営業所だけ', 'ログインで選んだ営業所の乗務員だけを扱います（トーク一覧・まとめて送信の送信先・定期送信・接続状況・通知・未読の数）。運行管理者は、いつも全体が見えます。')));
  }
  async function saveOrg(body, msg) {
    const r = await run(() => api('org_settings_save', { body }));
    if (!r) return;
    org = r;
    if ('company_name' in body) state.session.company_name = r.company_name;
    if ('canonical_url' in body) state.session.canonical_url = r.canonical_url;
    drawOrg();
    toast(msg);
  }

  // 乗務員の「電話する」の宛先：ボタンの名前・色・電話番号
  const callBox = h('div', { class: 'stack' });
  let callColors = [];
  let callMax = 5;
  let callRows = [];
  function drawCalls() {
    callBox.replaceChildren(
      ...callRows.map((r, i) => {
        const label = h('input', { type: 'text', maxlength: 20, value: r.label, placeholder: '例：運行管理室', 'aria-label': `${i + 1}件目のボタンの名前` });
        const tel = h('input', { type: 'tel', inputmode: 'tel', maxlength: 20, value: r.tel, placeholder: '例：0312345678', 'aria-label': `${i + 1}件目の電話番号` });
        const preview = h('span', { class: 'call-contact call-preview', style: `background:${r.color}` }, h('span', { class: 'call-label' }, r.label || 'ボタンの名前'), h('span', { class: 'call-tel' }, r.tel || '電話番号'));
        label.addEventListener('input', () => { r.label = label.value; preview.firstChild.textContent = r.label || 'ボタンの名前'; });
        tel.addEventListener('input', () => { r.tel = tel.value; preview.lastChild.textContent = r.tel || '電話番号'; });
        const swatches = h('div', { class: 'call-swatches', role: 'radiogroup', 'aria-label': 'ボタンの色' }, callColors.map((c) => h('button', {
          type: 'button', class: 'swatch' + (r.color === c ? ' on' : ''), style: `background:${c}`, role: 'radio', 'aria-checked': r.color === c ? 'true' : 'false', 'aria-label': `色 ${c}`,
          onclick: () => { r.color = c; drawCalls(); },
        })));
        // どの営業所の乗務員に出すか（営業所が2つ以上のとき）
        const officeSel = org.offices.length > 1 ? h('label', {}, '出す相手', h('select', {
          'aria-label': '出す相手', onchange: (e) => { r.office_id = +e.target.value; },
        }, h('option', { value: 0, selected: !r.office_id }, 'すべての営業所の乗務員'),
        org.offices.map((o) => h('option', { value: o.id, selected: r.office_id === o.id }, `${o.name}の乗務員だけ`)))) : null;
        return h('div', { class: 'call-row' },
          h('div', { class: 'call-inputs' }, h('label', {}, 'ボタンの名前', label), h('label', {}, '電話番号', tel), officeSel),
          h('div', { class: 'call-color' }, h('span', { class: 'hint' }, 'ボタンの色'), swatches),
          h('div', { class: 'call-row-foot' }, h('span', { class: 'hint' }, '乗務員の画面：'), preview,
            h('button', { class: 'link danger', type: 'button', onclick: () => { callRows.splice(i, 1); drawCalls(); } }, 'この宛先を消す')));
      }),
      callRows.length < callMax ? h('button', { class: 'btn ghost small', type: 'button', onclick: () => { callRows.push({ label: '', tel: '', color: callColors[callRows.length % callColors.length] }); drawCalls(); } }, '＋ 宛先を追加') : null,
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: () => run(async () => {
          const r = await api('call_contacts_save', { body: { contacts: callRows } });
          callRows = r.contacts.map((c) => ({ ...c }));
          drawCalls();
          toast(r.contacts.length ? '電話の宛先を保存しました（乗務員がアプリを開き直すと反映されます）' : '電話の宛先をなくしました（乗務員の画面に「電話する」は出ません）');
        }),
      }, '保存'));
  }

  // 乗務記録を使うか（乗務員の記録そのものは、運行管理者には見えない）
  const nippouToggle = h('input', {
    type: 'checkbox',
    onchange: () => run(async () => {
      const r = await api('nippou_settings_save', { body: { enabled: nippouToggle.checked } });
      nippouToggle.checked = !!r.nippou_enabled;
      toast(r.nippou_enabled ? '乗務員の画面に「営収メモ」を出すようにしました（乗務員は、アプリを開き直すと出ます）' : '「営収メモ」を出さないようにしました');
    }),
  });

  const defCheck = (label) => h('label', { class: 'radio-line' }, h('input', { type: 'checkbox' }), h('span', {}, label));
  const defBox = { sales_etc: defCheck('ETC'), sales_other: defCheck('その他'), revenue_etc: defCheck('ETC'), revenue_other: defCheck('その他') };
  const defTax = { incl: h('input', { type: 'radio', name: 'def-tax', value: 'incl' }), excl: h('input', { type: 'radio', name: 'def-tax', value: 'excl' }) };
  // 指定料金（乗務員が清算で「迎車」「時間指定」「車種指定」を押すと、この額が「指定料他」に入る）
  const feeInput = (label) => h('input', { type: 'text', inputmode: 'numeric', maxlength: 6, placeholder: '0', 'aria-label': label, class: 'money-input' });
  const feeBox = { pickup: feeInput('迎車料金'), time: feeInput('時間指定料金'), car: feeInput('車種指定料金') };
  const feeSingle = h('input', { type: 'checkbox' });
  // 締め日（1月〜12月）。乗務員の「月の集計」「目標」をこの日で区切る
  const closingBox = Array.from({ length: 12 }, (_, i) => h('input', { type: 'text', inputmode: 'numeric', maxlength: 2, 'aria-label': `${i + 1}月の締め日`, class: 'closing-input' }));
  const closingDefault = [19, 18, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20];
  const fillClosing = (days) => closingBox.forEach((el, i) => { el.value = String((days && days[i + 1]) || closingDefault[i]); });
  const tripDispatch = h('textarea', { rows: 8, 'aria-label': '配車の種類' });
  const tripPayments = h('textarea', { rows: 8, 'aria-label': '未収の支払い方法' });

  // 運行ナビのように、項目の名前だけを並べ、押すと中身を開く（1つ開くと、ほかは閉じる）
  const items = [];
  const item = (title, desc, ...body) => {
    const d = h('details', { class: 'settings-item' },
      h('summary', {}, h('span', { class: 'settings-title' }, title), h('span', { class: 'settings-desc' }, desc)),
      h('div', { class: 'settings-body' }, ...body));
    d.addEventListener('toggle', () => { if (d.open) items.forEach((x) => { if (x !== d) x.open = false; }); });
    items.push(d);
    return d;
  };
  view.append(h('section', { class: 'panel settings-list' }, h('h2', {}, '設定'),
    item('会社名・営業所', '会社名、営業所の追加・変更・削除、オペレーターの見える範囲', orgBox),
    item('勤務形態と自動ログアウト', '勤務形態ごとの自動ログアウトの時間と最大拘束時間',
      h('p', { class: 'hint' }, '自動ログアウト：ログインした時刻から指定時間後に自動でログアウトします。0にすると自動ログアウトしません。変更は次にログインしたときから反映されます。'),
      h('p', { class: 'hint' }, '最大拘束：乗務員の営収メモで、出庫時刻からこの時間後を帰庫期限にします（0.5時間刻み）。変更は次の出庫から反映されます。'),
      h('p', { class: 'hint' }, '休憩の通知：出庫してから、または前の休憩を終えてから、この時間たったら乗務員に「休憩をとりましょう」と通知します（0.5時間刻み・空欄は通知しない）。乗務員が「休憩を始める」を押すと数え直します。実車中は送らず、営業が終わってから送ります。'), typesBox),
    item('営収メモ（乗務員）', '乗務員が勤務・営業を記録する「営収メモ」を使うか、配車の種類・支払い方法',
      h('label', { class: 'radio-line' }, nippouToggle, h('span', {}, h('b', {}, '乗務員の画面に「営収メモ」を出す'), h('br'),
        h('small', { class: 'hint' }, '乗務員が出庫・帰庫・休憩・営業（実車）を記録し、帰庫期限の前に通知を受け取れます。乗務員が入力した記録は本人だけが見られ、運行管理者・オペレーターは見られません。記録は1年たつと自動で消えます。最大拘束時間は「勤務形態と自動ログアウト」で設定します。'))),
      h('div', { class: 'two-col' },
        h('div', { class: 'stack' }, h('label', {}, '配車の種類（1行に1つ、12個まで）'), tripDispatch),
        h('div', { class: 'stack' }, h('label', {}, '未収の支払い方法（1行に1つ、12個まで）'), tripPayments)),
      h('p', { class: 'hint' }, '乗務員が営業の清算のときに選ぶ一覧です。1つ12文字まで。消した選択肢は、前に記録した営業にはそのまま残ります。乗務員は料金を「現収（現金）」と「未収」に分けて入れ、未収があるときだけ、ここの支払い方法から1つ選びます。「現金」は現収として決まっているので、この一覧には入れません（入れても外します）。福祉券などを使うときは、ここに書き足してください。'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: () => run(async () => {
          const r = await api('nippou_settings_save', { body: { dispatch_types: tripDispatch.value, payments: tripPayments.value } });
          tripDispatch.value = r.dispatch_types.join('\n');
          tripPayments.value = r.payments.join('\n');
          toast('配車の種類・未収の支払い方法を保存しました');
        }),
      }, '配車の種類・未収の支払い方法を保存'),
      h('h3', {}, '売上・営業収入の定義'),
      h('p', { class: 'hint' }, '乗務員の集計（その日の売上・営業収入・キロ営収など）の計算のしかたです。運賃と指定料他（迎車料・時間指定料・車種指定料など）は必ず入ります。それに何を足すかを選びます。'),
      h('div', { class: 'two-col' },
        h('div', { class: 'stack' }, h('b', {}, '売上＝運賃＋'), defBox.sales_etc, defBox.sales_other),
        h('div', { class: 'stack' }, h('b', {}, '営業収入＝運賃＋'), defBox.revenue_etc, defBox.revenue_other,
          h('label', { class: 'radio-line' }, defTax.incl, h('span', {}, '税込のまま')),
          h('label', { class: 'radio-line' }, defTax.excl, h('span', {}, '税抜にする（10%）')))),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: () => run(async () => {
          const defs = {};
          ['sales_etc', 'sales_other', 'revenue_etc', 'revenue_other'].forEach((k) => { defs[k] = defBox[k].querySelector('input').checked; });
          defs.revenue_tax = defTax.excl.checked ? 'excl' : 'incl';
          await api('nippou_settings_save', { body: { defs } });
          toast('売上・営業収入の定義を保存しました（乗務員の集計は、すぐこの定義で計算されます）');
        }),
      }, '売上・営業収入の定義を保存')),
    item('指定料金の設定', '営収メモの清算で、迎車・時間指定・車種指定を押したときに「指定料他」へ入る額',
      h('p', { class: 'hint' }, '乗務員が営業の清算で「迎車料あり」「時間指定あり」「車種指定あり」を押すと、ここで決めた額が「指定料他」の欄に足されます（外すと引かれます）。乗務員は金額を手で直すこともできます。0円の項目は足しません。'),
      h('div', { class: 'stack fee-settings' },
        h('label', { class: 'money-row' }, h('span', {}, '迎車料金'), feeBox.pickup, h('span', {}, '円')),
        h('label', { class: 'money-row' }, h('span', {}, '時間指定料金'), feeBox.time, h('span', {}, '円')),
        h('label', { class: 'money-row' }, h('span', {}, '車種指定料金'), feeBox.car, h('span', {}, '円'))),
      h('label', { class: 'radio-line' }, feeSingle, h('span', {}, h('b', {}, '時間指定と車種指定が両方のときは、一方の料金だけ足す'), h('br'),
        h('small', { class: 'hint' }, '例：時間指定500円・車種指定500円のとき、両方を押しても1,000円ではなく500円にします。金額が違うときは高いほうを足します。'))),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: () => run(async () => {
          const r = await api('nippou_settings_save', { body: { fees: { pickup: feeBox.pickup.value, time: feeBox.time.value, car: feeBox.car.value, time_car_single: feeSingle.checked } } });
          ['pickup', 'time', 'car'].forEach((k) => { feeBox[k].value = r.fees[k] ? String(r.fees[k]) : ''; });
          feeSingle.checked = !!r.fees.time_car_single;
          toast('指定料金を保存しました（乗務員は、営収メモを開き直すと反映されます）');
        }),
      }, '指定料金を保存')),
    item('締め日', '乗務員の「月の集計」と「目標」を区切る日（月ごと）',
      h('p', { class: 'hint' }, '例：11月の締め日が20日なら「11月分」は10月21日〜11月20日です（前の月の締め日の翌日から）。31にすると月末で締めます。その月の日数より大きい日は月末になります。'),
      h('div', { class: 'closing-grid' }, closingBox.map((el, i) => h('label', { class: 'closing-cell' }, h('span', {}, `${i + 1}月`), el, h('span', {}, '日')))),
      h('div', { class: 'row-gap' },
        h('button', {
          class: 'btn primary', type: 'button',
          onclick: () => run(async () => {
            const days = {};
            closingBox.forEach((el, i) => { days[i + 1] = el.value; });
            const r = await api('nippou_settings_save', { body: { closing_days: days } });
            fillClosing(r.closing_days);
            toast('締め日を保存しました（乗務員の月の集計は、すぐこの締め日で区切られます）');
          }),
        }, '締め日を保存'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => { fillClosing(null); toast('初めの締め日（20日、1月は19日・2月は18日）にしました。「締め日を保存」を押すと決まります'); } }, '初めの締め日に戻す'))),
    item('定型文', '乗務員用と、運行管理者・オペレーター用',
      h('p', { class: 'hint' }, '1行に1つ、20個まで（1つ40文字以内）。先頭に絵文字を付けるとスタンプのように使えます。'),
      h('div', { class: 'two-col' }, quickEditor('crew', '乗務員が送る定型文'), quickEditor('admin', '運行管理者・オペレーターが送る定型文'))),
    item('電話する（乗務員）', '乗務員の画面の「電話する」で出る宛先',
      h('p', { class: 'hint' }, '乗務員の画面の右上に「📞 電話する」ボタンが出て、押すとここで設定した宛先が並びます。宛先を押すと「通話料金は乗務員の負担」と確認してから、乗務員のスマホで電話をかけます。5件まで。宛先がないときは「電話する」ボタンは出ません。'),
      callBox),
    item('全体設定', 'メッセージの保存期間、運行管理者・オペレーターの自動ログアウト', form)));
  refreshHook = null;
  load();
  run(async () => {
    const s = await api('settings');
    retention.value = s.retention_days;
    adminHours.value = s.admin_logout_hours;
    nippouToggle.checked = !!s.nippou_enabled;
    fillClosing(s.closing_days);
    if (s.trip_options) {
      tripDispatch.value = s.trip_options.dispatch_types.join('\n');
      tripPayments.value = s.trip_options.payments.join('\n');
      const f = s.trip_options.fees || {};
      ['pickup', 'time', 'car'].forEach((k) => { feeBox[k].value = f[k] ? String(f[k]) : ''; });
      feeSingle.checked = f.time_car_single !== false;
    }
    if (s.nippou_defs) {
      ['sales_etc', 'sales_other', 'revenue_etc', 'revenue_other'].forEach((k) => { defBox[k].querySelector('input').checked = !!s.nippou_defs[k]; });
      defTax[s.nippou_defs.revenue_tax === 'excl' ? 'excl' : 'incl'].checked = true;
    }
    quickEditors.crew.value = s.quick_messages.crew.join('\n');
    quickEditors.admin.value = s.quick_messages.admin.join('\n');
    org = await api('org_settings');
    drawOrg();
    callColors = s.call_contact_colors || ['#1d5a85'];
    callMax = s.call_contacts_max || 5;
    callRows = (s.call_contacts || []).map((c) => ({ ...c, office_id: c.office_id || 0 }));
    drawCalls();
  });
}

boot();
