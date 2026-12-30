<?php
declare(strict_types=1);

// 日報（乗務員の勤務・営業の記録）。第1段階：勤務（出庫・帰庫・休憩・オドメーター・帰庫前の通知）。
// ・日報は本人だけが見る。運行管理者・オペレーターは見られない（ここの操作はすべて require_duty_crew() で本人に限る。操作ログにも残さない）
// ・会社ごとに設定でオン・オフする（設定 nippou_enabled）
// ・帰庫期限＝出庫時刻＋勤務形態の最大拘束時間。帰庫期限の何分前に通知するかは、乗務員ごとに決める（最大2つ）
// ・通知は、サーバーの cron（bin/scheduled-send.php）が duty_alarm_check() で送る

const DUTY_DEFAULT_ALARMS = [60, 30];
const DUTY_MAX_ALARMS = 2;
const DUTY_DEFAULT_RESTRAINT = 780; // 勤務形態に最大拘束時間がないとき（13時間）
const DUTY_RETENTION_DAYS = 365;

require_once __DIR__ . '/trip.php';
require_once __DIR__ . '/summary.php';

function nippou_enabled(): bool
{
    return setting('nippou_enabled', '0') === '1';
}

// ---- 通算出庫回数カウンタ（このインストール全体の全乗務員の出庫累計。settings に 'duty_departure_total' で持つ） ----
// 誰が出庫したかは残さない（合計だけ）。勤務を削除しても減らない。監査ログにも残さない。
function duty_departure_total(): int
{
    return max(0, (int) setting('duty_departure_total', '0'));
}

/** 出庫の成功時に合計を1つ足す。単一の UPDATE 相当（upsert）で原子的に行い、失敗しても出庫処理は止めない */
function duty_departure_count_up(): void
{
    try {
        $driver = (string) (cfg('db')['driver'] ?? 'sqlite');
        if ($driver === 'mysql') {
            q("INSERT INTO settings (setting_key, setting_value) VALUES ('duty_departure_total', '1')
               ON DUPLICATE KEY UPDATE setting_value = CAST(setting_value AS UNSIGNED) + 1");
        } else {
            q("INSERT INTO settings (setting_key, setting_value) VALUES ('duty_departure_total', '1')
               ON CONFLICT(setting_key) DO UPDATE SET setting_value = CAST(setting_value AS INTEGER) + 1");
        }
    } catch (Throwable $e) {
        error_log('duty_departure_count_up: ' . $e->getMessage());
    }
}

// 日報を使える乗務員（本人）だけを通す
function require_duty_crew(): array
{
    $s = require_crew();
    if (!nippou_enabled()) {
        throw new ApiError('営収メモは使えません（運行管理者の設定でオフになっています）', 403);
    }
    return $s;
}

/** 入力された日時（2026-11-26T07:30 または 2026-11-26 07:30）を 'Y-m-d H:i:s' にする。空なら null */
function duty_datetime(mixed $raw, string $label): ?string
{
    $v = trim((string) ($raw ?? ''));
    if ($v === '') {
        return null;
    }
    $v = str_replace('T', ' ', $v);
    $d = DateTime::createFromFormat('Y-m-d H:i', substr($v, 0, 16));
    if (!$d || $d->format('Y-m-d H:i') !== substr($v, 0, 16)) {
        throw new ApiError("{$label}の日時が正しくありません");
    }
    return $d->format('Y-m-d H:i:00');
}

/** オドメーター（km の整数）。空なら null */
function duty_odometer(mixed $raw, string $label): ?int
{
    $v = preg_replace('/[^0-9]/', '', mb_convert_kana(trim((string) ($raw ?? '')), 'n'));
    if ($v === '') {
        return null;
    }
    if (strlen($v) > 7) {
        throw new ApiError("{$label}のオドメーターは7桁までの数字で入れてください");
    }
    return (int) $v;
}

/** 乗務員の勤務形態の最大拘束時間（分） */
function duty_restraint_minutes(array $s): int
{
    if (!empty($s['work_type_id'])) {
        $m = q('SELECT restraint_minutes FROM work_types WHERE id = ?', [$s['work_type_id']])->fetchColumn();
        if ($m !== false && $m !== null && (int) $m > 0) {
            return (int) $m;
        }
    }
    return DUTY_DEFAULT_RESTRAINT;
}

/** 乗務員の通知の設定（帰庫期限の何分前か。大きい順） */
function duty_alarm_prefs(int $userId): array
{
    $raw = q('SELECT duty_alarms FROM users WHERE id = ?', [$userId])->fetchColumn();
    if ($raw === false || $raw === null) {
        return DUTY_DEFAULT_ALARMS;
    }
    return duty_parse_alarms((string) $raw);
}

function duty_parse_alarms(string $raw): array
{
    $list = array_values(array_unique(array_filter(array_map('intval', explode(',', $raw)), fn($m) => $m > 0 && $m <= 600)));
    rsort($list);
    return array_slice($list, 0, DUTY_MAX_ALARMS);
}

function duty_add_minutes(string $at, int $minutes): string
{
    return (new DateTime($at))->modify("+{$minutes} minutes")->format('Y-m-d H:i:s');
}

function duty_minutes_between(?string $from, ?string $to): int
{
    if ($from === null || $to === null) {
        return 0;
    }
    return max(0, (int) round(((new DateTime($to))->getTimestamp() - (new DateTime($from))->getTimestamp()) / 60));
}

/** 1回の勤務を、画面に出す形にする（休憩・拘束時間・休憩時間・走行距離を含む） */
function duty_row(array $d): array
{
    $breaks = q('SELECT id, started_at, ended_at FROM duty_breaks WHERE duty_id = ? ORDER BY started_at, id', [$d['id']])->fetchAll();
    $end = $d['ended_at'] ?? now();
    $breakMin = 0;
    foreach ($breaks as $b) {
        $breakMin += duty_minutes_between($b['started_at'], $b['ended_at'] ?? $end);
    }
    $open = $d['ended_at'] === null;
    return [
        'id' => (int) $d['id'],
        'work_date' => $d['work_date'],
        'started_at' => $d['started_at'],
        'due_at' => $d['due_at'],
        'ended_at' => $d['ended_at'],
        'odo_start' => $d['odo_start'] === null ? null : (int) $d['odo_start'],
        'odo_end' => $d['odo_end'] === null ? null : (int) $d['odo_end'],
        'distance' => ($d['odo_start'] !== null && $d['odo_end'] !== null && (int) $d['odo_end'] >= (int) $d['odo_start']) ? (int) $d['odo_end'] - (int) $d['odo_start'] : null,
        'restraint_minutes' => $d['restraint_minutes'] === null ? null : (int) $d['restraint_minutes'],
        'alarm_minutes' => duty_parse_alarms((string) ($d['alarm_minutes'] ?? '')),
        'breaks' => array_map(fn($b) => ['id' => (int) $b['id'], 'started_at' => $b['started_at'], 'ended_at' => $b['ended_at']], $breaks),
        'on_break' => $open && $breaks && end($breaks)['ended_at'] === null,
        'weather' => $d['weather'] ?? null,
        'weather_text' => $d['weather_text'] ?? null,
        'weather_area' => $d['weather_area'] ?? null,
        'weather_auto' => (int) ($d['weather_auto'] ?? 0) === 1,
        'worked_minutes' => duty_minutes_between($d['started_at'], $end),   // 拘束時間（出庫〜帰庫。勤務中は今まで）
        'break_minutes' => $breakMin,
        'open' => $open,
    ];
}

function duty_find_own(int $id, int $userId): array
{
    $d = q('SELECT * FROM duties WHERE id = ? AND user_id = ?', [$id, $userId])->fetch();
    if (!$d) {
        throw new ApiError('勤務の記録が見つかりません', 404);
    }
    return $d;
}

function duty_open_for(int $userId): ?array
{
    $d = q('SELECT * FROM duties WHERE user_id = ? AND ended_at IS NULL ORDER BY started_at DESC, id DESC LIMIT 1', [$userId])->fetch();
    return $d ?: null;
}

// ---- 画面から使う操作（すべて本人だけ） ----

/** いまの勤務・最近の勤務・設定 */
function duty_status(): array
{
    $s = require_duty_crew();
    $uid = (int) $s['id'];
    $open = duty_open_for($uid);
    $recent = q('SELECT * FROM duties WHERE user_id = ? AND ended_at IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 14', [$uid])->fetchAll();
    $wt = !empty($s['work_type_id']) ? q('SELECT name FROM work_types WHERE id = ?', [$s['work_type_id']])->fetchColumn() : null;
    return [
        'now' => now(),
        'open' => $open ? duty_row($open) : null,
        'recent' => array_map('duty_row', $recent),
        'alarms' => duty_alarm_prefs($uid),
        'restraint_minutes' => duty_restraint_minutes($s),
        'work_type' => $wt ?: null,
        // 営業：営業中のもの、今の勤務（出庫していなければ今日の）営業の一覧、配車の種類・支払い方法の選択肢
        'trip' => ($ot = trip_open_for($uid)) ? trip_row($ot) : null,
        'trips' => ($curTrips = trips_for_duty($uid, $open)),
        'trip_options' => trip_options(),
        'storage' => duty_storage($uid),
        // 金額を入力しない使い方（時間と位置だけ記録。本人の設定）
        'no_money' => duty_no_money($uid),
        // みんなの通算出庫回数（このインストール全体の合計。乗務員の画面の下部に小さく出すだけ）
        'total_departures' => duty_departure_total(),
        // 休憩の通知：勤務形態の設定（分）と、次に休憩をすすめる時刻（休憩中・設定なしは null）
        'break_alert' => duty_break_alert_info($s, $open ? duty_row($open) : null),
        'calc_defs' => nippou_defs(),
        // 勤務中の集計（ここまでの営業収入など）
        'open_summary' => $open ? duty_summary(duty_row($open), $curTrips) : null,
    ];
}

/** 出庫：出庫時刻（省略時は今）とオドメーター（任意） */
function duty_start(array $in): array
{
    $s = require_duty_crew();
    $uid = (int) $s['id'];
    if (duty_open_for($uid)) {
        // 勤務は乗務員ごと（スマホごとではない）。ほかのスマホで出庫したか、画面が古いままのとき
        throw new ApiError('すでに出庫中です（ほかのスマホで出庫しています）。画面を新しくして、出庫中の勤務を続けてください。', 409);
    }
    // 出庫時刻は分単位にそろえる（入力欄が分単位なので、同じ1分の間に帰庫しても「出庫より前」にならないように）
    $started = duty_datetime($in['started_at'] ?? null, '出庫') ?? substr(now(), 0, 16) . ':00';
    if ($started > now('+10 minutes')) {
        throw new ApiError('出庫時刻が先の時刻になっています');
    }
    $odo = duty_odometer($in['odo_start'] ?? null, '出庫時');
    // 同じ日（出庫した日）に、帰庫済みの勤務があるとき（画面で乗務員に選んでもらう）
    //   continue … 前の勤務の続きにする（前の帰庫〜今回の出庫は休憩として残す。営業も同じ勤務に足していく）
    //   replace  … 前の記録（その日の勤務・休憩・営業）を消して、新しく出庫する
    $mode = (string) ($in['mode'] ?? '');
    if ($mode === 'continue') {
        return duty_continue($s, (int) ($in['continue_id'] ?? 0), $started);
    }
    $purged = null;
    if ($mode === 'replace') {
        $purged = duty_purge_range($uid, substr($started, 0, 10), substr($started, 0, 10), null, 'day');
    }
    $restraint = duty_restraint_minutes($s);
    $now = now();
    q(
        'INSERT INTO duties (user_id, work_date, started_at, due_at, odo_start, restraint_minutes, alarm_minutes, alarms_sent, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [$uid, substr($started, 0, 10), $started, duty_add_minutes($started, $restraint), $odo, $restraint,
         implode(',', duty_alarm_prefs($uid)), duty_sent_before_now($started, $restraint, duty_alarm_prefs($uid)), $now, $now]
    );
    // 通常の新規出庫のときだけ、みんなの通算出庫回数に+1する（続き＝duty_continue では増やさない。失敗しても出庫は止めない）
    duty_departure_count_up();
    return ($purged !== null ? ['purged' => $purged] : []) + duty_status();
}

/**
 * 前の勤務（同じ日に帰庫済み）の続きとして出庫する。前の帰庫〜今回の出庫は休憩として残し、帰庫期限は前の出庫時刻のまま。
 * 営業はこの勤務に足していく（前の営業はそのまま残る）
 */
function duty_continue(array $s, int $id, string $started): array
{
    $uid = (int) $s['id'];
    $d = duty_find_own($id, $uid);
    if ($d['ended_at'] === null) {
        throw new ApiError('その勤務はまだ帰庫していません');
    }
    if ($d['work_date'] !== substr($started, 0, 10)) {
        throw new ApiError('続きにできるのは、同じ日の勤務だけです');
    }
    if ($started < $d['ended_at']) {
        throw new ApiError('出庫時刻が、前回の帰庫（' . substr($d['ended_at'], 11, 5) . '）より前になっています');
    }
    db()->beginTransaction();
    try {
        if ($started > $d['ended_at']) {
            q('INSERT INTO duty_breaks (duty_id, started_at, ended_at) VALUES (?, ?, ?)', [$d['id'], $d['ended_at'], $started]);
        }
        $alarms = duty_parse_alarms((string) $d['alarm_minutes']);
        q('UPDATE duties SET ended_at = NULL, odo_end = NULL, alarms_sent = ?, updated_at = ? WHERE id = ?',
          [duty_sent_before_now($d['started_at'], (int) ($d['restraint_minutes'] ?: duty_restraint_minutes($s)), $alarms), now(), $d['id']]);
        db()->commit();
    } catch (Throwable $e) {
        db()->rollBack();
        throw $e;
    }
    return ['continued' => (int) $d['id']] + duty_status();
}

/**
 * 出庫時刻をさかのぼって入れたとき、もう過ぎている通知は送らないよう「送った」ことにしておく
 * （例：帰庫の30分前をすでに過ぎていたら、出庫してすぐ通知が来ないように）
 */
function duty_sent_before_now(string $started, int $restraint, array $alarms): string
{
    $due = duty_add_minutes($started, $restraint);
    $sent = [];
    foreach ($alarms as $m) {
        if (duty_add_minutes($due, -$m) <= now()) {
            $sent[] = (string) $m;
        }
    }
    if ($due <= now()) {
        $sent[] = 'due';
    }
    return implode(',', $sent);
}

/** 休憩の開始・終了（action = start / end） */
function duty_break(array $in): array
{
    $s = require_duty_crew();
    $open = duty_open_for((int) $s['id']);
    if (!$open) {
        throw new ApiError('出庫していません');
    }
    $last = q('SELECT * FROM duty_breaks WHERE duty_id = ? ORDER BY started_at DESC, id DESC LIMIT 1', [$open['id']])->fetch();
    $onBreak = $last && $last['ended_at'] === null;
    if (($in['action'] ?? '') === 'start') {
        if ($onBreak) {
            throw new ApiError('すでに休憩中です');
        }
        q('INSERT INTO duty_breaks (duty_id, started_at) VALUES (?, ?)', [$open['id'], now()]);
    } else {
        if (!$onBreak) {
            throw new ApiError('休憩中ではありません');
        }
        q('UPDATE duty_breaks SET ended_at = ? WHERE id = ?', [now(), $last['id']]);
    }
    q('UPDATE duties SET updated_at = ? WHERE id = ?', [now(), $open['id']]);
    return duty_status();
}

/** 帰庫：帰庫時刻（省略時は今）とオドメーター（任意）。休憩中なら休憩も終える */
function duty_end(array $in): array
{
    $s = require_duty_crew();
    $open = duty_open_for((int) $s['id']);
    if (!$open) {
        throw new ApiError('出庫していません');
    }
    $ended = duty_datetime($in['ended_at'] ?? null, '帰庫') ?? now();
    // 出庫と同じ1分の中の帰庫は、出庫時刻と同じにする（入力欄が分単位のため）
    if ($ended < $open['started_at'] && substr($ended, 0, 16) === substr($open['started_at'], 0, 16)) {
        $ended = $open['started_at'];
    }
    if ($ended < $open['started_at']) {
        throw new ApiError('帰庫時刻が出庫時刻より前になっています');
    }
    if ($ended > now('+10 minutes')) {
        throw new ApiError('帰庫時刻が先の時刻になっています');
    }
    $odo = duty_odometer($in['odo_end'] ?? null, '帰庫時');
    if ($odo !== null && $open['odo_start'] !== null && $odo < (int) $open['odo_start']) {
        throw new ApiError('帰庫時のオドメーターが、出庫時（' . (int) $open['odo_start'] . 'km）より小さくなっています');
    }
    q('UPDATE duty_breaks SET ended_at = ? WHERE duty_id = ? AND ended_at IS NULL', [$ended, $open['id']]);
    q('UPDATE duties SET ended_at = ?, odo_end = ?, updated_at = ? WHERE id = ?', [$ended, $odo, now(), $open['id']]);
    // 実車中のままの営業があれば、帰庫の時刻で営業終了にする（ほかのスマホから帰庫したときなど。清算はあとから入れられる）
    q('UPDATE trips SET ended_at = CASE WHEN started_at > ? THEN started_at ELSE ? END, updated_at = ? WHERE user_id = ? AND duty_id = ? AND ended_at IS NULL',
      [$ended, $ended, now(), (int) $s['id'], $open['id']]);
    $doneRaw = duty_find_own((int) $open['id'], (int) $s['id']);
    $done = duty_row($doneRaw);
    return ['finished' => $done, 'finished_summary' => duty_summary($done, trips_for_duty((int) $s['id'], $doneRaw))] + duty_status();
}

/** あとからの修正（出庫・帰庫の時刻、オドメーター、休憩の一覧）。本人の記録だけ */
function duty_save(array $in): array
{
    $s = require_duty_crew();
    $d = duty_find_own((int) ($in['id'] ?? 0), (int) $s['id']);
    $started = duty_datetime($in['started_at'] ?? null, '出庫') ?? $d['started_at'];
    $ended = array_key_exists('ended_at', $in) ? duty_datetime($in['ended_at'], '帰庫') : $d['ended_at'];
    if ($d['ended_at'] !== null && $ended === null) {
        throw new ApiError('帰庫時刻を入れてください');
    }
    if ($ended !== null && $ended < $started) {
        throw new ApiError('帰庫時刻が出庫時刻より前になっています');
    }
    $odoStart = array_key_exists('odo_start', $in) ? duty_odometer($in['odo_start'], '出庫時') : ($d['odo_start'] === null ? null : (int) $d['odo_start']);
    $odoEnd = array_key_exists('odo_end', $in) ? duty_odometer($in['odo_end'], '帰庫時') : ($d['odo_end'] === null ? null : (int) $d['odo_end']);
    if ($odoStart !== null && $odoEnd !== null && $odoEnd < $odoStart) {
        throw new ApiError('帰庫時のオドメーターが、出庫時より小さくなっています');
    }
    // 休憩：送られてきた一覧で置き換える（勤務の時間の中だけ）
    $breaks = [];
    if (isset($in['breaks']) && is_array($in['breaks'])) {
        foreach (array_slice($in['breaks'], 0, 20) as $i => $b) {
            if (!is_array($b)) {
                continue;
            }
            $bs = duty_datetime($b['started_at'] ?? null, '休憩' . ($i + 1) . 'の開始');
            $be = duty_datetime($b['ended_at'] ?? null, '休憩' . ($i + 1) . 'の終了');
            if ($bs === null) {
                continue;
            }
            if ($be !== null && $be < $bs) {
                throw new ApiError('休憩' . ($i + 1) . 'の終了が開始より前になっています');
            }
            if ($bs < $started || ($ended !== null && ($be ?? $bs) > $ended)) {
                throw new ApiError('休憩' . ($i + 1) . 'が、出庫から帰庫までの時間に入っていません');
            }
            if ($be === null && $ended !== null) {
                throw new ApiError('休憩' . ($i + 1) . 'の終了を入れてください');
            }
            $breaks[] = [$bs, $be];
        }
    }
    $restraint = (int) ($d['restraint_minutes'] ?? 0) ?: duty_restraint_minutes($s);
    db()->beginTransaction();
    try {
        q(
            'UPDATE duties SET work_date = ?, started_at = ?, due_at = ?, ended_at = ?, odo_start = ?, odo_end = ?, updated_at = ? WHERE id = ?',
            [substr($started, 0, 10), $started, duty_add_minutes($started, $restraint), $ended, $odoStart, $odoEnd, now(), $d['id']]
        );
        if (isset($in['breaks']) && is_array($in['breaks'])) {
            q('DELETE FROM duty_breaks WHERE duty_id = ?', [$d['id']]);
            foreach ($breaks as [$bs, $be]) {
                q('INSERT INTO duty_breaks (duty_id, started_at, ended_at) VALUES (?, ?, ?)', [$d['id'], $bs, $be]);
            }
        }
        // 勤務中に出庫時刻を直したときは、通知の送り済みも合わせ直す
        if ($ended === null) {
            q('UPDATE duties SET alarms_sent = ? WHERE id = ?', [duty_sent_before_now($started, $restraint, duty_parse_alarms((string) $d['alarm_minutes'])), $d['id']]);
        }
        db()->commit();
    } catch (Throwable $e) {
        db()->rollBack();
        throw $e;
    }
    return duty_status();
}

/** 勤務の記録を消す（本人の記録だけ） */
function duty_delete(array $in): array
{
    $s = require_duty_crew();
    $d = duty_find_own((int) ($in['id'] ?? 0), (int) $s['id']);
    q('DELETE FROM duty_breaks WHERE duty_id = ?', [$d['id']]);
    // 営業の記録は消さずに残す（勤務から外すだけ）
    q('UPDATE trips SET duty_id = NULL WHERE duty_id = ?', [$d['id']]);
    q('DELETE FROM duties WHERE id = ?', [$d['id']]);
    return duty_status();
}

/** 帰庫前の通知の設定（帰庫期限の何分前か。最大2つ。空なら通知しない） */
function duty_alarm_save(array $in): array
{
    $s = require_duty_crew();
    $list = duty_parse_alarms(implode(',', array_map('strval', (array) ($in['minutes'] ?? []))));
    q('UPDATE users SET duty_alarms = ?, updated_at = ? WHERE id = ?', [implode(',', $list), now(), $s['id']]);
    // 勤務中なら、今の勤務にもすぐ反映する（もう過ぎた通知は送らない）
    $open = duty_open_for((int) $s['id']);
    if ($open) {
        q('UPDATE duties SET alarm_minutes = ?, alarms_sent = ? WHERE id = ?',
          [implode(',', $list), duty_sent_before_now($open['started_at'], (int) $open['restraint_minutes'], $list), $open['id']]);
    }
    return duty_status();
}

// ---- 運行管理者：日報の設定（乗務員の記録そのものは見られない） ----

function nippou_settings_save(array $in): array
{
    require_admin();
    if (array_key_exists('enabled', $in)) {
        set_setting('nippou_enabled', !empty($in['enabled']) ? '1' : '0');
    }
    if (array_key_exists('dispatch_types', $in)) {
        set_setting('trip_dispatch_types', json_encode(trip_option_lines($in['dispatch_types'], '配車の種類'), JSON_UNESCAPED_UNICODE));
    }
    if (array_key_exists('payments', $in)) {
        // 未収の支払い方法の一覧。「現金」は料金の現収として決まっているので、一覧には入れない
        $pays = array_values(array_filter(trip_option_lines($in['payments'], '支払い方法'), fn($v) => $v !== TRIP_CASH));
        if (!$pays) {
            throw new ApiError('未収の支払い方法を1つ以上入れてください（現金は料金の現収として自動で扱います）');
        }
        set_setting('trip_payments', json_encode($pays, JSON_UNESCAPED_UNICODE));
    }
    if (isset($in['defs']) && is_array($in['defs'])) {
        nippou_defs_save($in['defs']);
    }
    if (isset($in['fees']) && is_array($in['fees'])) {
        trip_fees_save($in['fees']);
    }
    if (array_key_exists('closing_days', $in)) {
        duty_closing_days_save($in['closing_days']);
    }
    return ['nippou_enabled' => nippou_enabled(), 'defs' => nippou_defs(), 'closing_days' => duty_closing_days()] + trip_options();
}

// ---- cron から：帰庫前の通知 ----

/** 帰庫期限の N分前・帰庫期限になった勤務中の乗務員に通知する。送った数を返す */
function duty_alarm_check(): int
{
    if (!nippou_enabled()) {
        return 0;
    }
    $now = now();
    $rows = q('SELECT d.id, d.user_id, d.due_at, d.alarm_minutes, d.alarms_sent FROM duties d
               JOIN users u ON u.id = d.user_id AND u.is_active = 1
               WHERE d.ended_at IS NULL AND d.due_at IS NOT NULL AND d.due_at > ?', [now('-2 hours')])->fetchAll();
    $count = 0;
    foreach ($rows as $r) {
        $sent = array_filter(explode(',', (string) $r['alarms_sent']));
        $add = [];
        $message = null;
        foreach (duty_parse_alarms((string) $r['alarm_minutes']) as $m) {
            if (!in_array((string) $m, $sent, true) && duty_add_minutes($r['due_at'], -$m) <= $now) {
                $add[] = (string) $m;
                $message ??= ['帰庫まで あと' . duty_minutes_label($m), '帰庫期限は ' . substr($r['due_at'], 11, 5) . ' です。'];
            }
        }
        if (!in_array('due', $sent, true) && $r['due_at'] <= $now) {
            $add[] = 'due';
            $message = ['帰庫期限になりました', '帰庫期限は ' . substr($r['due_at'], 11, 5) . ' です。帰庫したら「帰庫する」を押してください。'];
        }
        if (!$add) {
            continue;
        }
        q('UPDATE duties SET alarms_sent = ? WHERE id = ?', [implode(',', array_merge($sent, $add)), $r['id']]);
        push_queue([(int) $r['user_id']], push_payload('🚕 ' . $message[0], $message[1]));
        $count++;
    }
    return $count;
}

// ---- 休憩の通知（勤務形態ごとに、出庫または前の休憩から何分たったら休憩をすすめるか） ----

/** 勤務形態の「休憩の通知」の分。設定なしは null */
function duty_break_alert_minutes(?int $workTypeId): ?int
{
    if (!$workTypeId) {
        return null;
    }
    try {
        $m = q('SELECT break_alert_minutes FROM work_types WHERE id = ?', [$workTypeId])->fetchColumn();
    } catch (Throwable $e) {
        return null;   // DB更新前
    }
    return $m !== false && $m !== null && (int) $m > 0 ? (int) $m : null;
}

/** 休憩の通知の起点：最後の休憩の終わり（なければ出庫時刻）。休憩中なら null */
function duty_break_ref(string $startedAt, array $breaks): ?string
{
    $last = $breaks ? end($breaks) : null;
    if ($last && $last['ended_at'] === null) {
        return null;
    }
    return $last ? (string) $last['ended_at'] : $startedAt;
}

/** 画面に出す：設定の分と、次に休憩をすすめる時刻 */
function duty_break_alert_info(array $s, ?array $open): array
{
    $m = duty_break_alert_minutes(isset($s['work_type_id']) ? (int) $s['work_type_id'] : null);
    $ref = $open && $m ? duty_break_ref($open['started_at'], $open['breaks']) : null;
    return ['minutes' => $m, 'next_at' => $ref !== null ? duty_add_minutes($ref, $m) : null];
}

/**
 * cron から：出庫または前の休憩から設定の時間がたった勤務中の乗務員に、休憩をすすめる通知を送る（起点ごとに1回）。
 * 休憩を始めたら起点が変わるので、次の通知は休憩を終えてから数え直す。実車中（サーバーに営業を保存している人）は、営業が終わるまで待つ
 */
function duty_break_check(): int
{
    if (!nippou_enabled()) {
        return 0;
    }
    try {
        $rows = q('SELECT d.id, d.user_id, d.started_at, d.break_alert_ref, w.break_alert_minutes FROM duties d
                   JOIN users u ON u.id = d.user_id AND u.is_active = 1
                   JOIN work_types w ON w.id = u.work_type_id
                   WHERE d.ended_at IS NULL AND w.break_alert_minutes > 0')->fetchAll();
    } catch (Throwable $e) {
        return 0;   // DB更新前
    }
    $now = now();
    $count = 0;
    foreach ($rows as $r) {
        $breaks = q('SELECT started_at, ended_at FROM duty_breaks WHERE duty_id = ? ORDER BY started_at, id', [$r['id']])->fetchAll();
        $ref = duty_break_ref((string) $r['started_at'], $breaks);
        if ($ref === null || $ref === (string) $r['break_alert_ref']) {
            continue;   // 休憩中か、この起点ではもう送った
        }
        $m = (int) $r['break_alert_minutes'];
        if (duty_add_minutes($ref, $m) > $now) {
            continue;
        }
        if (q('SELECT 1 FROM trips WHERE user_id = ? AND ended_at IS NULL LIMIT 1', [$r['user_id']])->fetchColumn()) {
            continue;   // 実車中は送らない（営業が終わってから）
        }
        q('UPDATE duties SET break_alert_ref = ? WHERE id = ?', [$ref, $r['id']]);
        $from = $breaks ? '前の休憩' : '出庫';
        push_queue([(int) $r['user_id']], push_payload('☕ 休憩をとりましょう', $from . 'から' . duty_minutes_label(duty_minutes_between($ref, $now)) . 'たちました。安全のため休憩をとってください。休憩するときは「休憩を始める」を押してください。'));
        $count++;
    }
    return $count;
}

function duty_minutes_label(int $m): string
{
    $h = intdiv($m, 60);
    $mm = $m % 60;
    return ($h ? "{$h}時間" : '') . ($mm ? "{$mm}分" : '');
}

/** 1年より前の日報を消す（cleanup から） */
function purge_old_duties(): int
{
    $before = now('-' . DUTY_RETENTION_DAYS . ' days');
    // 営業の記録も同じく1年で消す
    q('DELETE FROM trips WHERE started_at < ?', [substr($before, 0, 10) . ' 00:00:00']);
    // 月の目標も、1年より前の月は消す
    q('DELETE FROM duty_goals WHERE ym < ?', [substr($before, 0, 7)]);
    $ids = q('SELECT id FROM duties WHERE work_date < ?', [substr($before, 0, 10)])->fetchAll(PDO::FETCH_COLUMN);
    if (!$ids) {
        return 0;
    }
    q('DELETE FROM duty_breaks WHERE duty_id IN (' . placeholders($ids) . ')', $ids);
    q('DELETE FROM duties WHERE id IN (' . placeholders($ids) . ')', $ids);
    return count($ids);
}

// ---- 営業・目標の保存場所（乗務員ごと。server：サーバー／local：スマホの中だけ） ----
// 勤務（出庫・帰庫・休憩・オドメーター）は、帰庫前の通知のため、どちらでもサーバーに置く。
// local のときは、営業（乗車地・降車地・金額・メモ）と月の目標をサーバーに置かない（集計はスマホの中で計算する）

const DUTY_IMPORT_MAX = 20000;

function duty_storage(int $userId): string
{
    try {
        $v = q('SELECT nippou_storage FROM users WHERE id = ?', [$userId])->fetchColumn();
    } catch (Throwable $e) {
        return 'server'; // DB更新前
    }
    return $v === 'local' ? 'local' : 'server';
}

/** 金額を入力しない使い方（時間と位置だけ記録）かどうか（乗務員ごと。本人の設定） */
function duty_no_money(int $userId): bool
{
    try {
        $v = q('SELECT nippou_no_money FROM users WHERE id = ?', [$userId])->fetchColumn();
    } catch (Throwable $e) {
        return false; // DB更新前
    }
    return (int) $v === 1;
}

/** 金額を入力しない使い方の切り替え（本人の設定。記録そのものは変えない） */
function duty_no_money_save(array $in): array
{
    $s = require_duty_crew();
    $uid = (int) $s['id'];
    $to = !empty($in['no_money']) ? 1 : 0;
    q('UPDATE users SET nippou_no_money = ?, updated_at = ? WHERE id = ?', [$to, now(), $uid]);
    return ['no_money' => $to === 1];
}

/** サーバーに営業・目標を置く設定のときだけ通す（スマホに保存する設定の乗務員の営業は、サーバーに書かない） */
function require_server_storage(array $s): void
{
    if (duty_storage((int) $s['id']) === 'local') {
        throw new ApiError('営業の記録をスマホに保存する設定になっています。画面を開き直してください。', 409);
    }
}

/** 位置 → 住所だけを返す（スマホに保存する設定のとき用。サーバーには何も残さない） */
function trip_geocode(array $in): array
{
    require_duty_crew();
    [$lat, $lng] = trip_coords($in);
    return trip_geo($lat, $lng);
}

/** サーバーにある自分の営業と目標をすべて返す（スマホに保存する設定へ切り替える前に、スマホへ移すため） */
function duty_export(): array
{
    $s = require_duty_crew();
    $uid = (int) $s['id'];
    $trips = array_map('trip_row', q('SELECT * FROM trips WHERE user_id = ? ORDER BY started_at, id', [$uid])->fetchAll());
    $goals = array_map(fn($g) => ['ym' => $g['ym'], 'revenue_goal' => $g['revenue_goal'] === null ? null : (int) $g['revenue_goal'],
        'planned_shifts' => $g['planned_shifts'] === null ? null : (int) $g['planned_shifts']],
        q('SELECT ym, revenue_goal, planned_shifts FROM duty_goals WHERE user_id = ? ORDER BY ym', [$uid])->fetchAll());
    return ['trips' => $trips, 'goals' => $goals];
}

/**
 * 保存場所の切り替え
 *  local へ：サーバーの営業・目標を消す（先に duty_export でスマホへ移してから呼ぶ）
 *  server へ：送られてきた営業・目標（スマホにあったもの）をサーバーに入れる
 */
function duty_storage_save(array $in): array
{
    $s = require_duty_crew();
    $uid = (int) $s['id'];
    $to = ($in['storage'] ?? '') === 'local' ? 'local' : 'server';
    db()->beginTransaction();
    try {
        if ($to === 'local') {
            q('DELETE FROM trips WHERE user_id = ?', [$uid]);
            q('DELETE FROM duty_goals WHERE user_id = ?', [$uid]);
        } else {
            $trips = is_array($in['trips'] ?? null) ? $in['trips'] : [];
            $goals = is_array($in['goals'] ?? null) ? $in['goals'] : [];
            if (count($trips) > DUTY_IMPORT_MAX) {
                throw new ApiError('営業の記録が多すぎます');
            }
            $dutyIds = array_map('intval', q('SELECT id FROM duties WHERE user_id = ?', [$uid])->fetchAll(PDO::FETCH_COLUMN));
            $dutyIds = array_flip($dutyIds);
            $keepFrom = now('-' . DUTY_RETENTION_DAYS . ' days');
            foreach ($trips as $t) {
                if (!is_array($t)) {
                    continue;
                }
                $started = duty_datetime(substr((string) ($t['started_at'] ?? ''), 0, 16), '営業開始');
                if ($started === null || $started < $keepFrom) {
                    continue;
                }
                $ended = duty_datetime(substr((string) ($t['ended_at'] ?? ''), 0, 16), '営業終了');
                if ($ended !== null && $ended < $started) {
                    $ended = $started;
                }
                $txt = static fn(string $k, int $len) => ($v = mb_substr(trim((string) ($t[$k] ?? '')), 0, $len)) === '' ? null : $v;
                $muni = static fn($v) => is_string($v) && preg_match('/^\d{5,6}$/', $v) ? $v : null;
                // 料金（現収・未収）。前の形（運賃＋支払い方法）のデータは、料金＝運賃＋指定料他＋ETC＋その他、現金なら現収・ほかは未収にする
                $desig = trip_money($t['designation_fee'] ?? null, '指定料他');
                $etcFee = trip_money($t['etc_fee'] ?? null, 'ETC');
                $otherFee = trip_money($t['other_fee'] ?? null, 'その他');
                $pay = $txt('payment', 20);
                if (array_key_exists('charge_cash', $t) || array_key_exists('charge_uncollected', $t)) {
                    $cash = trip_money($t['charge_cash'] ?? null, '料金（現収）');
                    $unc = trip_money($t['charge_uncollected'] ?? null, '料金（未収）');
                } else {
                    $oldFare = trip_money($t['fare'] ?? null, '運賃');
                    $sum = $oldFare === null && $desig === null && $etcFee === null && $otherFee === null ? null : (int) $oldFare + (int) $desig + (int) $etcFee + (int) $otherFee;
                    [$cash, $unc] = $sum === null ? [null, null] : ($pay === TRIP_CASH ? [$sum, null] : [null, $sum]);
                }
                if ($pay === TRIP_CASH || (int) $unc === 0) {
                    $pay = null;
                }
                try {
                    $fareCalc = trip_fare_of($cash, $unc, $desig, $etcFee, $otherFee);
                } catch (ApiError $e) {
                    $fareCalc = 0;   // こわれたデータは運賃0として入れる
                }
                // 記録の種類（キャンセル・メーター誤操作は金額なし）
                $outcome = trip_outcome_value($t['outcome'] ?? '') ?? '';
                $misopItems = $outcome === 'misop' ? trip_misop_items($t['misop_items'] ?? []) : [];
                if ($outcome !== '') {
                    [$cash, $unc, $fareCalc, $desig, $etcFee, $otherFee, $pay] = [null, null, null, null, null, null, null];
                }
                $duty = isset($t['duty_id']) && isset($dutyIds[(int) $t['duty_id']]) ? (int) $t['duty_id'] : null;
                $now = now();
                q(
                    'INSERT INTO trips (user_id, duty_id, started_at, start_address, ended_at, end_address, dispatch_type, pickup_fee, time_designated, car_designated,
                        charge_cash, charge_uncollected, fare, designation_fee, etc_fee, other_fee, tip, payment, memo, settled, weather, start_dow, start_hour,
                        start_muni_cd, start_city, start_town, end_muni_cd, end_city, end_town, outcome, misop_items, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    [$uid, $duty, $started, $txt('start_address', 120), $ended, $txt('end_address', 120), $txt('dispatch_type', 20),
                     !empty($t['pickup_fee']) ? 1 : 0, !empty($t['time_designated']) ? 1 : 0, !empty($t['car_designated']) ? 1 : 0,
                     $cash, $unc, $fareCalc, $desig, $etcFee, $otherFee, trip_money($t['tip'] ?? null, 'チップ'), $pay, $txt('memo', 400), !empty($t['settled']) ? 1 : 0,
                     duty_weather_value($t['weather'] ?? null), ...trip_dow_hour($started), ...[$muni($t['start_muni_cd'] ?? null), $txt('start_city', 40), $txt('start_town', 60),
                     $muni($t['end_muni_cd'] ?? null), $txt('end_city', 40), $txt('end_town', 60)], $outcome === '' ? null : $outcome, $misopItems ? implode(',', $misopItems) : null, $now, $now]
                );
            }
            foreach ($goals as $g) {
                if (!is_array($g) || !preg_match('/^20\d\d-(0[1-9]|1[0-2])$/', (string) ($g['ym'] ?? ''))) {
                    continue;
                }
                $goal = trip_money($g['revenue_goal'] ?? null, '目標の金額');
                $planned = isset($g['planned_shifts']) && (int) $g['planned_shifts'] >= 1 && (int) $g['planned_shifts'] <= 31 ? (int) $g['planned_shifts'] : null;
                if ($goal === null && $planned === null) {
                    continue;
                }
                q('DELETE FROM duty_goals WHERE user_id = ? AND ym = ?', [$uid, $g['ym']]);
                q('INSERT INTO duty_goals (user_id, ym, revenue_goal, planned_shifts, updated_at) VALUES (?, ?, ?, ?, ?)', [$uid, $g['ym'], $goal, $planned, now()]);
            }
        }
        q('UPDATE users SET nippou_storage = ?, updated_at = ? WHERE id = ?', [$to, now(), $uid]);
        db()->commit();
    } catch (Throwable $e) {
        db()->rollBack();
        throw $e;
    }
    return ['storage' => $to, 'trips' => (int) q('SELECT COUNT(*) FROM trips WHERE user_id = ?', [$uid])->fetchColumn()];
}
// ---- 天気（出庫したときに、今いる場所の「今日の天気」を気象庁の予報から入れる。あとから直せる） ----
// 位置 → 市区町村コード（国土地理院）→ 気象庁の予報区（area.json）→ その予報区の今日の天気（forecast/{府県}.json）。
// 天気の分け方は 晴れ／くもり／雨／雪 の4つ（あとで天気ごとの売上を調べるため）。予報の文（例：晴れ 時々 くもり）も残す

const DUTY_WEATHERS = ['晴れ', 'くもり', '雨', '雪'];

/** 天気の値（4つのどれか）。空なら null */
function duty_weather_value(mixed $raw): ?string
{
    $v = trim((string) ($raw ?? ''));
    if ($v === '') {
        return null;
    }
    if (!in_array($v, DUTY_WEATHERS, true)) {
        throw new ApiError('天気は「' . implode('」「', DUTY_WEATHERS) . '」から選んでください');
    }
    return $v;
}

/** 気象庁の天気コード（100番台＝晴れ、200番台＝くもり、300番台＝雨、400番台＝雪）→ 4つの分け方 */
function duty_weather_from_code(int $code): ?string
{
    return [1 => '晴れ', 2 => 'くもり', 3 => '雨', 4 => '雪'][intdiv($code, 100)] ?? null;
}

/** 市区町村（class20）→ [予報区（class10）, 府県の予報（office）, 予報区の名前]。area.json を storage に控える（30日ごとに取り直す） */
function duty_jma_area_table(): array
{
    static $table = null;
    if ($table !== null) {
        return $table;
    }
    $file = cfg('storage_dir') . '/jma_area.json';
    if (is_file($file) && filemtime($file) > time() - 30 * 86400) {
        return $table = json_decode((string) file_get_contents($file), true) ?: [];
    }
    $body = trip_http_get('https://www.jma.go.jp/bosai/common/const/area.json', 10);
    $d = $body === null ? null : json_decode($body, true);
    $table = [];
    if (is_array($d) && isset($d['class20s'], $d['class15s'], $d['class10s'])) {
        foreach ($d['class20s'] as $code => $a) {
            $c15 = $a['parent'] ?? '';
            $c10 = $d['class15s'][$c15]['parent'] ?? '';
            $office = $d['class10s'][$c10]['parent'] ?? '';
            if ($c10 !== '' && $office !== '') {
                $table[$code] = [$c10, $office, (string) ($d['class10s'][$c10]['name'] ?? '')];
            }
        }
        file_put_contents($file, json_encode($table, JSON_UNESCAPED_UNICODE));
    } elseif (is_file($file)) {
        $table = json_decode((string) file_get_contents($file), true) ?: [];
    }
    return $table;
}

/**
 * 市区町村コード（5桁）→ 気象庁の予報区。
 * 気象庁の市区町村（class20）は7桁で、ふつうは「市区町村コード＋00」。ただし
 *  ・政令指定都市の区は、市でまとめて登録されている（例：川崎市川崎区 14131 → 川崎市 1413000）
 *  ・市をいくつかに分けて登録していることがある（例：横浜市 → 横浜市北部 1410011・横浜市南部 1410012）
 * そのため、ぴったり → 同じ市区町村の分け方 → 市（区の上）→ 同じ市の分け方 の順に探す
 */
function duty_jma_area_for(array $areas, string $muni): ?array
{
    if (isset($areas[$muni . '00'])) {
        return $areas[$muni . '00'];
    }
    // 区の上の市は、コードの1の位を0にしたもの（川崎市中原区 14133 → 14130）か、10の位まで0にしたもの（横浜市都筑区 14118 → 14100）
    foreach ([$muni, substr($muni, 0, 4) . '0', substr($muni, 0, 3) . '00'] as $prefix) {
        if (isset($areas[$prefix . '00'])) {
            return $areas[$prefix . '00'];
        }
        foreach ($areas as $code => $a) {
            if (str_starts_with((string) $code, $prefix)) {
                return $a;
            }
        }
    }
    return null;
}

/** 位置 → 今日の天気。分からなければ null */
function duty_fetch_weather(?float $lat, ?float $lng): ?array
{
    if ($lat === null || $lng === null) {
        return null;
    }
    if (getenv('CREW_GEOCODE_DRY')) {
        return ['weather' => '晴れ', 'text' => '晴れ　時々　くもり', 'code' => 101, 'area' => 'テスト地方'];
    }
    $muni = trip_geo($lat, $lng)['muni_cd'];
    if ($muni === null) {
        return null;
    }
    $areas = duty_jma_area_table();
    $hit = duty_jma_area_for($areas, $muni);
    if ($hit === null) {
        return null;
    }
    [$c10, $office, $areaName] = $hit;
    $body = trip_http_get('https://www.jma.go.jp/bosai/forecast/data/forecast/' . rawurlencode($office) . '.json', 6);
    $d = $body === null ? null : json_decode($body, true);
    foreach ($d[0]['timeSeries'][0]['areas'] ?? [] as $a) {
        if ((string) ($a['area']['code'] ?? '') !== $c10) {
            continue;
        }
        $code = (int) ($a['weatherCodes'][0] ?? 0);
        $weather = duty_weather_from_code($code);
        if ($weather === null) {
            return null;
        }
        $text = preg_replace('/\s+/u', ' ', str_replace('　', ' ', (string) ($a['weathers'][0] ?? '')));
        return ['weather' => $weather, 'text' => mb_substr(trim((string) $text), 0, 60), 'code' => $code, 'area' => mb_substr($areaName, 0, 40)];
    }
    return null;
}

/** 出庫したあとに画面から呼ぶ：今の勤務に、今いる場所の今日の天気を入れる（取れなければ何もしない） */
function duty_weather(array $in): array
{
    $s = require_duty_crew();
    $open = duty_open_for((int) $s['id']);
    if (!$open) {
        throw new ApiError('出庫していません');
    }
    // 位置は1km くらいに丸めてから使う（天気には十分。くわしい位置は外へ出さない）
    [$lat, $lng] = trip_coords($in);
    $w = duty_fetch_weather($lat === null ? null : round($lat, 2), $lng === null ? null : round($lng, 2));
    if ($w !== null) {
        q('UPDATE duties SET weather = ?, weather_text = ?, weather_code = ?, weather_area = ?, weather_auto = 1, updated_at = ? WHERE id = ?',
          [$w['weather'], $w['text'], $w['code'], $w['area'], now(), $open['id']]);
        // 天気が入る前に始めた営業にも入れる
        q('UPDATE trips SET weather = ? WHERE duty_id = ? AND weather IS NULL', [$w['weather'], $open['id']]);
    }
    return ['weather_found' => $w !== null] + duty_status();
}

/** 天気を手で直す（id がなければ今の勤務）。apply_trips：この勤務のこれまでの営業も同じ天気にする */
function duty_weather_save(array $in): array
{
    $s = require_duty_crew();
    $uid = (int) $s['id'];
    $d = !empty($in['id']) ? duty_find_own((int) $in['id'], $uid) : duty_open_for($uid);
    if (!$d) {
        throw new ApiError('出庫していません');
    }
    $w = duty_weather_value($in['weather'] ?? null);
    q('UPDATE duties SET weather = ?, weather_text = NULL, weather_code = NULL, weather_auto = 0, updated_at = ? WHERE id = ?', [$w, now(), $d['id']]);
    if (!empty($in['apply_trips'])) {
        q('UPDATE trips SET weather = ? WHERE duty_id = ? AND user_id = ?', [$w, $d['id'], $uid]);
    }
    return ['weather_duty' => duty_row(duty_find_own((int) $d['id'], $uid))] + duty_status();
}
// ---- 乗務記録の削除（日ごと・月分ごと）。消したら元に戻せない ----
// 日ごと：その日（出庫した日）の勤務・休憩・営業。月分ごと：締め日で区切った期間（月の集計と同じ）の勤務・休憩・営業と、その月分の目標。
// 勤務に入っていない営業も、営業を始めた日がその範囲なら消す。勤務中の記録がある範囲は消さない（帰庫してから）

function duty_purge(array $in): array
{
    $s = require_duty_crew();
    $uid = (int) $s['id'];
    $scope = (string) ($in['scope'] ?? '');
    if ($scope === 'duty') {
        // 1回の勤務だけ（同じ日に勤務が2つ以上あるとき、その勤務と、その勤務の休憩・営業だけを消す）
        $d = duty_find_own((int) ($in['id'] ?? 0), $uid);
        if ($d['ended_at'] === null) {
            throw new ApiError('勤務中の記録は消せません。帰庫してから消してください。');
        }
        db()->beginTransaction();
        try {
            $trips = q('DELETE FROM trips WHERE user_id = ? AND duty_id = ?', [$uid, $d['id']])->rowCount();
            q('DELETE FROM duty_breaks WHERE duty_id = ?', [$d['id']]);
            q('DELETE FROM duties WHERE id = ?', [$d['id']]);
            db()->commit();
        } catch (Throwable $e) {
            db()->rollBack();
            throw $e;
        }
        return ['purged' => ['scope' => 'duty', 'from' => null, 'to' => null, 'ym' => null, 'duty_ids' => [(int) $d['id']], 'duties' => 1, 'trips' => $trips]] + duty_status();
    }
    if ($scope === 'day') {
        $date = (string) ($in['date'] ?? '');
        $d = DateTime::createFromFormat('Y-m-d', $date);
        if (!$d || $d->format('Y-m-d') !== $date) {
            throw new ApiError('消す日を選び直してください');
        }
        [$from, $to] = [$date, $date];
        $ym = null;
    } elseif ($scope === 'month') {
        if (!preg_match('/^20\d\d-(0[1-9]|1[0-2])$/', (string) ($in['ym'] ?? ''))) {
            throw new ApiError('消す月を選び直してください');
        }
        $ym = (string) $in['ym'];
        [$from, $to] = duty_period($ym);
    } else {
        throw new ApiError('消す範囲を選んでください');
    }
    return ['purged' => duty_purge_range($uid, $from, $to, $ym, $scope)] + duty_status();
}

/** 範囲（出庫した日 $from〜$to）の勤務・休憩・営業（と $ym の目標）を消す。消した内容を返す */
function duty_purge_range(int $uid, string $from, string $to, ?string $ym, string $scope, bool $inTransaction = false): array
{
    $ids = array_map('intval', q('SELECT id FROM duties WHERE user_id = ? AND work_date >= ? AND work_date <= ?', [$uid, $from, $to])->fetchAll(PDO::FETCH_COLUMN));
    if ($ids && (int) q('SELECT COUNT(*) FROM duties WHERE id IN (' . placeholders($ids) . ') AND ended_at IS NULL', $ids)->fetchColumn() > 0) {
        throw new ApiError('勤務中の記録があるため消せません。帰庫してから消してください。');
    }
    $toNext = date('Y-m-d', strtotime("{$to} +1 day"));
    $trips = 0;
    if (!$inTransaction) {
        db()->beginTransaction();
    }
    try {
        if ($ids) {
            $trips += q('DELETE FROM trips WHERE user_id = ? AND duty_id IN (' . placeholders($ids) . ')', array_merge([$uid], $ids))->rowCount();
            q('DELETE FROM duty_breaks WHERE duty_id IN (' . placeholders($ids) . ')', $ids);
            q('DELETE FROM duties WHERE id IN (' . placeholders($ids) . ')', $ids);
        }
        // 勤務に入っていない営業（実車中のものは残す）
        $trips += q('DELETE FROM trips WHERE user_id = ? AND duty_id IS NULL AND ended_at IS NOT NULL AND started_at >= ? AND started_at < ?',
            [$uid, "{$from} 00:00:00", "{$toNext} 00:00:00"])->rowCount();
        if ($ym !== null) {
            q('DELETE FROM duty_goals WHERE user_id = ? AND ym = ?', [$uid, $ym]);
        }
        if (!$inTransaction) {
            db()->commit();
        }
    } catch (Throwable $e) {
        if (!$inTransaction) {
            db()->rollBack();
        }
        throw $e;
    }
    return ['scope' => $scope, 'from' => $from, 'to' => $to, 'ym' => $ym, 'duty_ids' => $ids, 'duties' => count($ids), 'trips' => $trips];
}