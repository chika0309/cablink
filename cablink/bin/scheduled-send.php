<?php
declare(strict_types=1);

// 定期送信：送る時刻になった登録を送る。サーバーの cron で5分ごとに実行する（例：*/5 * * * *）。
//   php bin/scheduled-send.php
// 動作確認用：--now="2026-11-10 07:05:00" で、その日時として動かす
if (PHP_SAPI !== 'cli') {
    exit('コマンドラインから実行してください');
}
require dirname(__DIR__) . '/src/core.php';
require dirname(__DIR__) . '/src/auth.php';
require dirname(__DIR__) . '/src/push.php';
require dirname(__DIR__) . '/src/messages.php';
require dirname(__DIR__) . '/src/schedules.php';
require dirname(__DIR__) . '/src/bulletins.php';
require dirname(__DIR__) . '/src/audit.php';
require dirname(__DIR__) . '/src/offices.php';
require dirname(__DIR__) . '/src/duty.php';

foreach (array_slice($argv, 1) as $arg) {
    if (str_starts_with($arg, '--now=')) {
        $GLOBALS['schedule_now'] = substr($arg, 6);
    }
}

// 前の実行がまだ終わっていなければ、重ねて動かさない
$lock = fopen(cfg('storage_dir') . '/scheduled-send.lock', 'c');
if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) {
    echo now() . " 前回の定期送信がまだ動いているため、今回は何もしません\n";
    exit(0);
}

$r = run_due_schedules();
// 日報：帰庫予定の N分前・帰庫予定時刻の通知
$alarms = duty_alarm_check();
if ($alarms > 0) {
    echo now() . " 帰庫前の通知 {$alarms}件\n";
}
// 日報：休憩をすすめる通知（勤務形態の設定。出庫または前の休憩から指定の時間がたったら）
$breakAlerts = duty_break_check();
if ($breakAlerts > 0) {
    echo now() . " 休憩の通知 {$breakAlerts}件\n";
}
if (push_pending()) {
    push_flush();
}
if ($r['sent'] + $r['skipped'] + $r['failed'] > 0) {
    echo schedule_now()->format('Y-m-d H:i:s') . " 定期送信 送信{$r['sent']}件 送らず{$r['skipped']}件 エラー{$r['failed']}件\n";
}
// 削除予定を過ぎた掲示資料を、ごみ箱フォルダへ移す（5分ごとなので、ほぼ予定どおりの時刻に一覧から消える）
$expired = expire_bulletins();
if ($expired > 0) {
    echo now() . " 掲示資料{$expired}件を期限切れでごみ箱へ移しました\n";
}
flock($lock, LOCK_UN);
fclose($lock);
