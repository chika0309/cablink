<?php
declare(strict_types=1);

// bin/backup.php で作った控えを戻す（移行先のサーバー・新しいデータベースで使う）。
//   php bin/restore.php 控えのファイル.zip [--force] [--with-config]
//     --force        戻し先のデータベースにもう利用者がいても、上書きする（いまのデータは消える）
//     --with-config  控えに入っている設定ファイル（config.local.php）も戻す（同じデータベースの設定のまま移すときだけ）
// 先に config/config.local.php に、戻し先のデータベースの設定を書いておく（bin/install.php --no-setup でも作れる）。
// 戻したあと、データベースを新しい版に上げ、掲示資料の保存先を直し、通知の鍵も戻す。
if (PHP_SAPI !== 'cli') {
    exit('コマンドラインから実行してください');
}
require dirname(__DIR__) . '/src/core.php';
require dirname(__DIR__) . '/src/migrate.php';
require dirname(__DIR__) . '/src/push.php';
require dirname(__DIR__) . '/src/maintenance.php';

$args = array_values(array_filter(array_slice($argv, 1), fn($a) => !str_starts_with($a, '--')));
$file = $args[0] ?? '';
if ($file === '' || !is_file($file)) {
    fwrite(STDERR, "使い方：php bin/restore.php 控えのファイル.zip [--force] [--with-config]\n");
    exit(1);
}
$force = in_array('--force', $argv, true);
$withConfig = in_array('--with-config', $argv, true);
try {
    $m = backup_restore($file, $force, $withConfig, fn($s) => print("  {$s}\n"));
    vapid_keys();
} catch (Throwable $e) {
    fwrite(STDERR, '戻せませんでした：' . $e->getMessage() . "\n");
    exit(1);
}
echo '戻しました。Ver.' . APP_VERSION . '・データベースの版 ' . setting('schema_version') . "\n";
echo "公開フォルダの配置と cron の設定がまだなら、bin/install.php --upgrade --public-dir=（公開フォルダ） を実行してください。\n";
