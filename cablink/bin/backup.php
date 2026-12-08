<?php
declare(strict_types=1);

// CabLink の控え（バックアップ）を作る。
//   php bin/backup.php [--out=ファイル名.zip] [--with-config]
//     --out          作る控えのファイル（はじめは storage/backups/cablink-backup-日時.zip）
//     --with-config  設定ファイル（config.local.php。データベースのパスワードを含む）も入れる
// データベース・添付ファイル・掲示資料・通知の鍵を1つの zip にまとめる。戻すときは bin/restore.php。
if (PHP_SAPI !== 'cli') {
    exit('コマンドラインから実行してください');
}
require dirname(__DIR__) . '/src/core.php';
require dirname(__DIR__) . '/src/migrate.php';
require dirname(__DIR__) . '/src/maintenance.php';

$opt = getopt('', ['out::', 'with-config']);
$out = (string) ($opt['out'] ?? '');
if ($out === '') {
    $dir = cfg('storage_dir') . '/backups';
    if (!is_dir($dir)) {
        mkdir($dir, 0700, true);
    }
    $out = "{$dir}/cablink-backup-" . date('Ymd-His') . '.zip';
}
try {
    $m = backup_create($out, isset($opt['with-config']), fn($s) => print("  {$s}\n"));
} catch (Throwable $e) {
    fwrite(STDERR, '控えを作れませんでした：' . $e->getMessage() . "\n");
    exit(1);
}
echo "控えを作りました：{$out}（" . round(filesize($out) / 1024) . "KB、Ver.{$m['version']}・データベースの版 {$m['schema_version']}）\n";
echo "このファイルには乗務員の名前・メッセージなどの個人情報が入っています。安全な場所に保管し、不要になったら消してください。\n";
