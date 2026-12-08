<?php
declare(strict_types=1);

// 初期設定：php bin/setup.php [--admin-code=コード] [--admin-name=氏名] [--company=会社名] [--office=最初の営業所の名前] [--demo]
// 初回パスワードは storage/initial-credentials.json に書き出す。確認後に削除すること。
// （ふつうは bin/install.php を使う。install.php は設定ファイルの作成・公開フォルダへの配置も行い、初回パスワードは画面に出す）
if (PHP_SAPI !== 'cli') {
    exit('コマンドラインから実行してください');
}
require dirname(__DIR__) . '/src/core.php';
require dirname(__DIR__) . '/src/migrate.php';
require dirname(__DIR__) . '/src/push.php';
require dirname(__DIR__) . '/src/maintenance.php';

$opt = getopt('', ['admin-code::', 'admin-name::', 'company::', 'office::', 'demo']);
$credentials = run_setup([
    'admin_code' => (string) ($opt['admin-code'] ?? 'admin'),
    'admin_name' => (string) ($opt['admin-name'] ?? '運行管理者'),
    'company' => (string) ($opt['company'] ?? ''),
    'office' => (string) ($opt['office'] ?? ''),
    'demo' => isset($opt['demo']),
]);

if ($credentials) {
    $file = cfg('storage_dir') . '/initial-credentials.json';
    file_put_contents($file, json_encode($credentials, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT));
    echo count($credentials) . "件のアカウントを作成しました。初回パスワード: {$file}\n";
} else {
    echo "新しく作成したアカウントはありません。\n";
}
