<?php
declare(strict_types=1);

// 定期送信：決めた時刻・曜日に、まとめて送信と同じ送信先へ自動で送る。
// ・登録・編集・削除・一時停止は、運行管理者・オペレーターが「定期送信」の画面から行う
// ・実際の送信は、サーバーの cron が5分ごとに bin/scheduled-send.php を動かして行う（確認なしで送る）
// ・送ったメッセージは、まとめて送信の送信履歴にも「定期送信」として残る（保存期間が過ぎると消える）
// ・送れなかった場合も含め、実行の結果は schedule_runs に記録する（保存期間と同じ日数で消す）

const SCHEDULE_MINUTE_STEP = 5;     // 分は5分きざみ（cron が5分ごとに動くため）
const SCHEDULE_GRACE_MINUTES = 15;  // 時刻を過ぎていても、この分数までの遅れなら送る（それ以上は送らずに記録）
const SCHEDULE_MAX_COUNT = 100;
const SCHEDULE_SENDER_NAME = '定期送信';
const SCHEDULE_TARGET_TYPES = ['online', 'group', 'all', 'multi'];

function schedule_now(): DateTimeImmutable
{
    return new DateTimeImmutable($GLOBALS['schedule_now'] ?? 'now');
}

// 曜日は ISO の番号（1=月 … 7=日）を並べた文字列で持つ（例：平日 = "12345"）
function weekdays_input(mixed $raw): string
{
    $days = array_values(array_unique(array_filter(array_map('intval', (array) $raw), fn($d) => $d >= 1 && $d <= 7)));
    sort($days);
    if (!$days) {
        throw new ApiError('送信する曜日を1つ以上選んでください');
    }
    return implode('', $days);
}

// 今日の送信時刻をすでに過ぎていれば、今日は送らない（登録・編集・再開した瞬間に送られないように）
function schedule_initial_last_run(int $hour, int $minute, DateTimeImmutable $now): ?string
{
    $at = $now->setTime($hour, $minute);
    return $at <= $now ? $now->format('Y-m-d') : null;
}

// 次に送る日時（停止中・送信先なしなどでも計算だけはする）
function schedule_next_run(array $r, DateTimeImmutable $now): ?string
{
    $today = $now->format('Y-m-d');
    for ($d = 0; $d <= 7; $d++) {
        $day = $now->modify("+{$d} days");
        if (!str_contains($r['weekdays'], $day->format('N'))) {
            continue;
        }
        $at = $day->setTime((int) $r['send_hour'], (int) $r['send_minute']);
        if ($d === 0 && ($at <= $now || $r['last_run_on'] === $today)) {
            continue;
        }
        return $at->format('Y-m-d H:i:s');
    }
    return null;
}

function schedule_row(array $r, DateTimeImmutable $now): array
{
    $last = q(
        'SELECT run_at, status, recipient_count, note, target_label FROM schedule_runs
         WHERE schedule_id = ? ORDER BY id DESC LIMIT 1',
        [$r['id']]
    )->fetch() ?: null;
    $userIds = $r['user_ids'] ? array_map('intval', explode(',', $r['user_ids'])) : [];
    return [
        'id' => (int) $r['id'],
        'name' => $r['name'],
        'hour' => (int) $r['send_hour'],
        'minute' => (int) $r['send_minute'],
        'weekdays' => array_map('intval', str_split($r['weekdays'])),
        'target_type' => $r['target_type'],
        'target_id' => $r['target_id'] === null ? null : (int) $r['target_id'],
        'user_ids' => $userIds,
        'target_label' => schedule_target_label($r, $userIds) . (($r['office_id'] ?? null) !== null && multi_office() ? '（' . office_name((int) $r['office_id']) . '）' : ''),
        'office_id' => ($r['office_id'] ?? null) === null ? null : (int) $r['office_id'],
        'body' => $r['body'],
        'is_active' => (int) $r['is_active'] === 1,
        'next_run_at' => (int) $r['is_active'] === 1 ? schedule_next_run($r, $now) : null,
        'updated_by_name' => $r['updated_by_name'],
        'updated_at' => $r['updated_at'],
        'last_run' => $last ? [
            'run_at' => $last['run_at'],
            'status' => $last['status'],
            'count' => (int) $last['recipient_count'],
            'note' => $last['note'],
        ] : null,
    ];
}

// 画面に出す送信先の名前（勤務形態が消えていたら、そのことが分かる名前にする）
function schedule_target_label(array $r, array $userIds): string
{
    switch ($r['target_type']) {
        case 'online':
            return 'ログイン中の乗務員';
        case 'all':
            return '全乗務員';
        case 'group':
            $name = q('SELECT name FROM work_types WHERE id = ?', [(int) $r['target_id']])->fetchColumn();
            return $name === false ? '（削除された勤務形態）' : "{$name}グループ";
        case 'multi':
            return '選択した乗務員（' . count($userIds) . '人）';
    }
    return '（不明な送信先）';
}

// 営業所だけを見るオペレーターは、その営業所の定期送信だけを見る・登録する・変える
function schedule_scope_sql(array $s): array
{
    $scope = office_scope($s);
    return $scope === null ? ['', []] : [' AND office_id = ' . (int) $scope, []];
}

function schedule_in_scope(array $s, int $id): array
{
    [$sc, $sp] = schedule_scope_sql($s);
    $r = q("SELECT * FROM schedules WHERE id = ?{$sc}", array_merge([$id], $sp))->fetch();
    if (!$r) {
        throw new ApiError('定期送信が見つかりません（ほかの人が削除した可能性があります）', 404);
    }
    return $r;
}

function schedules(): array
{
    $s = require_staff();
    $now = schedule_now();
    [$sc, $sp] = schedule_scope_sql($s);
    $rows = q("SELECT * FROM schedules WHERE 1 = 1{$sc} ORDER BY send_hour, send_minute, id", $sp)->fetchAll();
    return [
        'schedules' => array_map(fn($r) => schedule_row($r, $now), $rows),
        'minute_step' => SCHEDULE_MINUTE_STEP,
        'now' => $now->format('Y-m-d H:i:s'),
    ];
}

function save_schedule(array $in): array
{
    $s = require_staff();
    $id = (int) ($in['id'] ?? 0);
    $name = trim((string) ($in['name'] ?? ''));
    if (mb_strlen($name) > 50) {
        throw new ApiError('名前は50文字以内にしてください');
    }
    $hour = filter_var($in['hour'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0, 'max_range' => 23]]);
    $minute = filter_var($in['minute'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0, 'max_range' => 59]]);
    if ($hour === false || $minute === false || $minute % SCHEDULE_MINUTE_STEP !== 0) {
        throw new ApiError('時刻を選んでください（分は' . SCHEDULE_MINUTE_STEP . '分きざみ）');
    }
    $weekdays = weekdays_input($in['weekdays'] ?? []);
    $type = (string) ($in['target_type'] ?? '');
    if (!in_array($type, SCHEDULE_TARGET_TYPES, true)) {
        throw new ApiError('送信先を選んでください');
    }
    $targetId = null;
    $userIds = null;
    if ($type === 'group') {
        $targetId = (int) ($in['target_id'] ?? 0);
        if (!q('SELECT 1 FROM work_types WHERE id = ?', [$targetId])->fetchColumn()) {
            throw new ApiError('勤務形態が見つかりません');
        }
    } elseif ($type === 'multi') {
        $picked = array_values(array_unique(array_filter(array_map('intval', (array) ($in['user_ids'] ?? [])))));
        [$uc, $up] = scope_sql(office_scope($s), 'COALESCE(office_id, ' . (int) default_office_id() . ')');
        $valid = $picked ? array_map('intval', q(
            "SELECT id FROM users WHERE role = 'crew' AND id IN (" . placeholders($picked) . "){$uc} ORDER BY id",
            array_merge($picked, $up)
        )->fetchAll(PDO::FETCH_COLUMN)) : [];
        if (!$valid) {
            throw new ApiError('送信する乗務員を選んでください');
        }
        if (count($valid) > 500) {
            throw new ApiError('選択できる乗務員が多すぎます');
        }
        $userIds = implode(',', $valid);
    }
    $body = trim(str_replace(["\r\n", "\r"], "\n", (string) ($in['body'] ?? '')));
    if ($body === '') {
        throw new ApiError('送信するメッセージを入力してください');
    }
    if (mb_strlen($body) > (int) cfg('max_body')) {
        throw new ApiError('メッセージは' . cfg('max_body') . '文字以内にしてください');
    }
    $now = schedule_now();
    $nowStr = $now->format('Y-m-d H:i:s');
    $lastRun = schedule_initial_last_run($hour, $minute, $now);
    if ($id > 0) {
        schedule_in_scope($s, $id);
        q(
            'UPDATE schedules SET name = ?, send_hour = ?, send_minute = ?, weekdays = ?, target_type = ?, target_id = ?,
                user_ids = ?, body = ?, last_run_on = ?, updated_by_name = ?, updated_at = ? WHERE id = ?',
            [$name, $hour, $minute, $weekdays, $type, $targetId, $userIds, $body, $lastRun, $s['name'], $nowStr, $id]
        );
    } else {
        if ((int) q('SELECT COUNT(*) FROM schedules')->fetchColumn() >= SCHEDULE_MAX_COUNT) {
            throw new ApiError('定期送信は' . SCHEDULE_MAX_COUNT . '件まで登録できます');
        }
        q(
            'INSERT INTO schedules (name, send_hour, send_minute, weekdays, target_type, target_id, user_ids, body,
                is_active, last_run_on, updated_by_name, created_at, updated_at, office_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)',
            // 営業所だけを見るオペレーターが登録したものは、その営業所の乗務員だけに送る
            [$name, $hour, $minute, $weekdays, $type, $targetId, $userIds, $body, $lastRun, $s['name'], $nowStr, $nowStr, office_scope($s)]
        );
        $id = (int) db()->lastInsertId();
    }
    return ['id' => $id];
}

function set_schedule_active(array $in): array
{
    $s = require_staff();
    $r = schedule_in_scope($s, (int) ($in['id'] ?? 0));
    $active = !empty($in['active']);
    $now = schedule_now();
    // 再開したときも、今日の時刻をもう過ぎていれば今日は送らない
    $lastRun = $active ? (schedule_initial_last_run((int) $r['send_hour'], (int) $r['send_minute'], $now) ?? $r['last_run_on']) : $r['last_run_on'];
    q(
        'UPDATE schedules SET is_active = ?, last_run_on = ?, updated_by_name = ?, updated_at = ? WHERE id = ?',
        [$active ? 1 : 0, $lastRun, $s['name'], $now->format('Y-m-d H:i:s'), $r['id']]
    );
    return [];
}

function delete_schedule(array $in): array
{
    $s = require_staff();
    [$sc, $sp] = schedule_scope_sql($s);
    q("DELETE FROM schedules WHERE id = ?{$sc}", array_merge([(int) ($in['id'] ?? 0)], $sp));
    return [];
}

function schedule_runs(): array
{
    $s = require_staff();
    $scope = office_scope($s);
    $rows = $scope === null
        ? q('SELECT * FROM schedule_runs ORDER BY id DESC LIMIT 300')->fetchAll()
        : q('SELECT r.* FROM schedule_runs r JOIN schedules sc ON sc.id = r.schedule_id WHERE sc.office_id = ? ORDER BY r.id DESC LIMIT 300', [$scope])->fetchAll();
    foreach ($rows as &$r) {
        foreach (['id', 'recipient_count'] as $k) {
            $r[$k] = (int) $r[$k];
        }
        $r['schedule_id'] = $r['schedule_id'] === null ? null : (int) $r['schedule_id'];
        $r['message_id'] = $r['message_id'] === null ? null : (int) $r['message_id'];
    }
    return ['runs' => $rows];
}

function log_schedule_run(array $r, string $scheduledFor, string $status, string $label, int $count, ?int $messageId, ?string $note): void
{
    q(
        'INSERT INTO schedule_runs (schedule_id, schedule_name, scheduled_for, run_at, target_label, status, recipient_count, message_id, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [(int) $r['id'], $r['name'] !== '' ? $r['name'] : '（名前なし）', $scheduledFor, schedule_now()->format('Y-m-d H:i:s'),
         mb_strimwidth($label, 0, 120), $status, $count, $messageId, $note === null ? null : mb_strimwidth($note, 0, 255)]
    );
}

// cron から呼ぶ：送る時刻になった登録を送る。同じ登録を同じ日に2回送らない（last_run_on を先に書き換えて取り合いを防ぐ）
function run_due_schedules(): array
{
    $now = schedule_now();
    $today = $now->format('Y-m-d');
    $weekday = $now->format('N');
    $result = ['sent' => 0, 'skipped' => 0, 'failed' => 0];
    $rows = q(
        'SELECT * FROM schedules WHERE is_active = 1 AND (last_run_on IS NULL OR last_run_on <> ?) ORDER BY send_hour, send_minute, id',
        [$today]
    )->fetchAll();
    foreach ($rows as $r) {
        if (!str_contains($r['weekdays'], $weekday)) {
            continue;
        }
        $at = $now->setTime((int) $r['send_hour'], (int) $r['send_minute']);
        if ($at > $now) {
            continue;
        }
        $claimed = q(
            'UPDATE schedules SET last_run_on = ? WHERE id = ? AND (last_run_on IS NULL OR last_run_on <> ?)',
            [$today, $r['id'], $today]
        )->rowCount();
        if ($claimed !== 1) {
            continue; // ほかの実行がすでに送った
        }
        $scheduledFor = $at->format('Y-m-d H:i:s');
        $userIds = $r['user_ids'] ? array_map('intval', explode(',', $r['user_ids'])) : [];
        $lateMinutes = intdiv($now->getTimestamp() - $at->getTimestamp(), 60);
        if ($lateMinutes > SCHEDULE_GRACE_MINUTES) {
            log_schedule_run($r, $scheduledFor, 'skipped', schedule_target_label($r, $userIds), 0, null,
                "送信時刻を{$lateMinutes}分過ぎていたため送りませんでした（サーバーの停止など）");
            $result['skipped']++;
            continue;
        }
        try {
            // 営業所の定期送信は、その営業所の乗務員だけに送る
            [$label, $ids] = resolve_crew_targets($r['target_type'], (int) $r['target_id'], $userIds, $r['office_id'] !== null ? (int) $r['office_id'] : null);
            $sender = ['id' => null, 'name' => SCHEDULE_SENDER_NAME, 'role' => 'admin'];
            $messageId = create_message($sender, $r['target_type'], null, $label, $ids, $r['body'], [], false);
            log_schedule_run($r, $scheduledFor, 'sent', $label, count($ids), $messageId, null);
            if (function_exists('audit_log')) {
                audit_log('schedule_sent', null, ['type' => 'schedule', 'id' => (int) $r['id'], 'label' => $r['name'] !== '' ? $r['name'] : substr($scheduledFor, 11, 5)],
                    "#{$messageId}　{$label}に" . count($ids) . '人　' . audit_body_head($r['body']));
            }
            $result['sent']++;
        } catch (ApiError $e) {
            // 送信先に該当者がいない（ログイン中の乗務員が0人など）
            log_schedule_run($r, $scheduledFor, 'skipped', schedule_target_label($r, $userIds), 0, null, $e->getMessage());
            $result['skipped']++;
        } catch (Throwable $e) {
            log_schedule_run($r, $scheduledFor, 'failed', schedule_target_label($r, $userIds), 0, null, 'エラー：' . $e->getMessage());
            $result['failed']++;
        }
    }
    return $result;
}
