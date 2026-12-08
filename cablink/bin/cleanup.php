<?php
declare(strict_types=1);

// 保存期間を過ぎたメッセージ・添付を削除する。サーバーのcronで1日1回以上実行する。
if (PHP_SAPI !== 'cli') {
    exit('コマンドラインから実行してください');
}
require dirname(__DIR__) . '/src/core.php';
require dirname(__DIR__) . '/src/bulletins.php';
require dirname(__DIR__) . '/src/audit.php';

$r = run_cleanup();
echo now() . " メッセージ{$r['messages']}件 ファイル{$r['files']}件 セッション{$r['sessions']}件を削除、掲示資料{$r['bulletins']}件をごみ箱へ\n";
