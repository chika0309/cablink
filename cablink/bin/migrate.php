<?php
declare(strict_types=1);

// プログラム更新後に実行する：php bin/migrate.php
if (PHP_SAPI !== 'cli') {
    exit('コマンドラインから実行してください');
}
require dirname(__DIR__) . '/src/core.php';
require dirname(__DIR__) . '/src/migrate.php';
require dirname(__DIR__) . '/src/push.php';

$applied = migrate();
vapid_keys();
echo $applied ? 'DBを更新しました: ' . implode(', ', $applied) . "\n" : "DBは最新です\n";
// プログラムのフォルダを移した・名前を変えたときに、データベースに残っている古い場所を直す
foreach (fix_moved_paths() as $line) {
    echo $line, "\n";
}
echo 'Ver.' . APP_VERSION . ' / schema ' . setting('schema_version') . "\n";
