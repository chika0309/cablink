<?php
$root = require __DIR__ . '/paths.php';
require $root . '/src/version.php';
require $root . '/src/site.php';
// 設定の「CabLinkのアドレス」があって、ちがうアドレス（以前のアドレス）で開いたときは、新しいアドレスへ移す（ページ名と ?code= などはそのまま）。
// 移すのは画面（index.php・operator.php）だけ。api.php などは移さない
require_once $root . '/src/core.php';
require_once $root . '/src/offices.php';
try {
    $canonical = canonical_url();
} catch (Throwable $e) {
    $canonical = ''; // データベースに接続できなくても画面は出す
}
if ($canonical !== '') {
    // https かどうかは見ない（サーバーによっては PHP に https と伝わらず、同じアドレスへ移し続けてしまうため）。ホスト名とフォルダだけを比べる
    $here = ($_SERVER['HTTP_HOST'] ?? '') . rtrim(str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? '/')), '/') . '/';
    if (strtolower($here) !== strtolower((string) preg_replace('#^https?://#i', '', $canonical))) {
        $page = basename((string) ($_SERVER['SCRIPT_NAME'] ?? 'index.php'));
        $target = $canonical . ($page === 'index.php' ? '' : $page) . (($_SERVER['QUERY_STRING'] ?? '') !== '' ? '?' . $_SERVER['QUERY_STRING'] : '');
        header('Location: ' . $target, true, 302);
        header('Cache-Control: no-cache');
        exit;
    }
}
// frame-ancestors：同じサイト（運行ナビなど）の中に埋め込んで表示できる。サブドメインに置いたときは、親のサイト
// （cablink.taxi-memo.com なら https://taxi-memo.com）と運行ナビ（https://navi.taxi-memo.com）からの埋め込みも許す。
// ほかのサイトからの埋め込みは拒否する。
$frameAncestors = implode(' ', array_merge(["'self'"], embed_site_origins()));
header("Content-Security-Policy: default-src 'self'; media-src 'self' blob:; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors {$frameAncestors}");
header("Permissions-Policy: microphone=(self)");
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: same-origin');
header('Cache-Control: no-cache');
$v = rawurlencode(APP_VERSION);
// operator.php から読み込まれたときは 'operator'
$mode = isset($mode) && $mode === 'operator' ? 'operator' : 'full';
$title = APP_NAME . ($mode === 'operator' ? ' オペレーター' : '');
?>
<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#16425b">
  <meta name="robots" content="noindex">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="<?= APP_NAME ?>">
  <title><?= $title ?></title>
  <link rel="manifest" href="manifest.json?v=<?= $v ?>">
  <link rel="icon" href="assets/icon-192.png" type="image/png">
  <link rel="apple-touch-icon" href="assets/icon-180.png">
  <link rel="stylesheet" href="assets/app.css?v=<?= $v ?>">
</head>
<body data-mode="<?= $mode ?>">
  <div id="app"></div>
  <div id="toast" role="status" aria-live="polite"></div>
  <script src="assets/qr.js?v=<?= $v ?>"></script>
  <script src="assets/app.js?v=<?= $v ?>"></script>
</body>
</html>
