<?php
declare(strict_types=1);

// 乗務記録の第3段階：売上・営業収入の定義（運行管理者が設定）と、1回の勤務の集計。
// 集計は本人の画面（帰庫したとき・過去の勤務）にだけ出す。

const NIPPOU_TAX_RATE = 0.10;

/** 売上・営業収入の定義（設定 nippou_defs。なければ初めの値） */
function nippou_defs(): array
{
    $default = [
        'sales_etc' => true, 'sales_other' => true,       // 売上＝運賃＋ETC＋その他
        'revenue_etc' => false, 'revenue_other' => true,  // 営業収入＝運賃＋その他（ETC は立替なので除く）
        'revenue_tax' => 'incl',                          // incl：税込のまま／excl：税抜（10%）
    ];
    $raw = json_decode((string) setting('nippou_defs', ''), true);
    if (!is_array($raw)) {
        return $default;
    }
    $out = $default;
    foreach (['sales_etc', 'sales_other', 'revenue_etc', 'revenue_other'] as $k) {
        if (array_key_exists($k, $raw)) {
            $out[$k] = (bool) $raw[$k];
        }
    }
    $out['revenue_tax'] = ($raw['revenue_tax'] ?? 'incl') === 'excl' ? 'excl' : 'incl';
    return $out;
}

function nippou_defs_save(array $in): array
{
    $defs = nippou_defs();
    foreach (['sales_etc', 'sales_other', 'revenue_etc', 'revenue_other'] as $k) {
        if (array_key_exists($k, $in)) {
            $defs[$k] = !empty($in[$k]);
        }
    }
    if (array_key_exists('revenue_tax', $in)) {
        $defs['revenue_tax'] = $in['revenue_tax'] === 'excl' ? 'excl' : 'incl';
    }
    set_setting('nippou_defs', json_encode($defs));
    return $defs;
}

/** 定義の説明（画面・CSV・印刷に出す） */
function nippou_defs_label(array $defs): array
{
    // 指定料他（迎車料・指定料など）は運賃と同じく、売上にも営業収入にも必ず入れる
    $parts = static function (bool $etc, bool $other): string {
        return '運賃＋指定料他' . ($etc ? '＋ETC' : '') . ($other ? '＋その他' : '');
    };
    return [
        'sales' => $parts($defs['sales_etc'], $defs['sales_other']),
        'revenue' => $parts($defs['revenue_etc'], $defs['revenue_other']) . ($defs['revenue_tax'] === 'excl' ? '（税抜）' : '（税込）'),
    ];
}

/** 1回の営業の売上・営業収入 */
function trip_amounts(array $t, array $defs): array
{
    $fare = (int) ($t['fare'] ?? 0) + (int) ($t['designation_fee'] ?? 0);
    $etc = (int) ($t['etc_fee'] ?? 0);
    $other = (int) ($t['other_fee'] ?? 0);
    $sales = $fare + ($defs['sales_etc'] ? $etc : 0) + ($defs['sales_other'] ? $other : 0);
    $revenue = $fare + ($defs['revenue_etc'] ? $etc : 0) + ($defs['revenue_other'] ? $other : 0);
    if ($defs['revenue_tax'] === 'excl') {
        $revenue = (int) floor($revenue / (1 + NIPPOU_TAX_RATE));
    }
    return ['sales' => $sales, 'revenue' => $revenue];   // $fare は指定料他を含む
}

/**
 * 1回の勤務の集計。$duty は duty_row()、$trips は trip_row() の一覧
 * 実働＝拘束−休憩。実車時間＝営業開始〜営業終了の合計。キロ営収＝営業収入÷走行距離
 */
function duty_summary(array $duty, array $trips): array
{
    $defs = nippou_defs();
    $done = array_values(array_filter($trips, fn($t) => !$t['open']));
    // キャンセル・メーター誤操作は営業回数に1件として数えるが、金額・実車時間・平均単価には入れない
    $paid = array_values(array_filter($done, fn($t) => ($t['outcome'] ?? '') === ''));
    $x = ['cancel_customer' => 0, 'cancel_crew' => 0, 'misop' => 0, 'misop_pickup' => 0, 'misop_time' => 0, 'misop_car' => 0];
    foreach ($done as $t) {
        $o = $t['outcome'] ?? '';
        if ($o === '' || !isset($x[$o])) {
            continue;
        }
        $x[$o]++;
        if ($o === 'misop') {
            $items = $t['misop_items'] ?? [];
            $x['misop_pickup'] += in_array('迎車', $items, true) ? 1 : 0;
            $x['misop_time'] += in_array('時間指定(予約)', $items, true) ? 1 : 0;
            $x['misop_car'] += in_array('車種指定', $items, true) ? 1 : 0;
        }
    }
    $sales = 0;
    $revenue = 0;
    $occupied = 0;
    $byPayment = [];
    $byDispatch = [];
    $counts = ['pickup_fee' => 0, 'time_designated' => 0, 'car_designated' => 0, 'unsettled' => 0, 'fare' => 0, 'designation' => 0, 'etc' => 0, 'other' => 0, 'tip' => 0, 'cash' => 0, 'uncollected' => 0];
    foreach ($paid as $t) {
        $a = trip_amounts($t, $defs);
        $sales += $a['sales'];
        $revenue += $a['revenue'];
        $occupied += duty_minutes_between($t['started_at'], $t['ended_at']);
        $counts['fare'] += (int) ($t['fare'] ?? 0);
        $counts['designation'] += (int) ($t['designation_fee'] ?? 0);
        $counts['tip'] += (int) ($t['tip'] ?? 0);   // チップは売上・営業収入に入れない（合計だけ出す）
        $counts['etc'] += (int) ($t['etc_fee'] ?? 0);
        $counts['other'] += (int) ($t['other_fee'] ?? 0);
        // 支払い方法別は、料金（お客様から頂いた総額）を、現収＝現金・未収＝選んだ支払い方法に分けて数える
        $cash = (int) ($t['charge_cash'] ?? 0);
        $unc = (int) ($t['charge_uncollected'] ?? 0);
        $counts['cash'] += $cash;
        $counts['uncollected'] += $unc;
        if ($cash > 0) {
            $byPayment[TRIP_CASH] ??= ['count' => 0, 'amount' => 0];
            $byPayment[TRIP_CASH]['count']++;
            $byPayment[TRIP_CASH]['amount'] += $cash;
        }
        if ($unc > 0) {
            $pay = $t['payment'] !== '' ? $t['payment'] : '（未選択）';
            $byPayment[$pay] ??= ['count' => 0, 'amount' => 0];
            $byPayment[$pay]['count']++;
            $byPayment[$pay]['amount'] += $unc;
        }
        $kind = $t['dispatch_type'] !== '' ? $t['dispatch_type'] : '（未選択）';
        $byDispatch[$kind] ??= ['count' => 0, 'revenue' => 0];
        $byDispatch[$kind]['count']++;
        $byDispatch[$kind]['revenue'] += $a['revenue'];
        foreach (['pickup_fee', 'time_designated', 'car_designated'] as $k) {
            if ($t[$k]) {
                $counts[$k]++;
            }
        }
        if (!$t['settled']) {
            $counts['unsettled']++;
        }
    }
    $working = max(0, $duty['worked_minutes'] - $duty['break_minutes']);
    $n = count($done);
    $km = $duty['distance'];
    $map = static fn(array $list, string $key) => array_map(fn($k, $v) => ['name' => (string) $k] + $v, array_keys($list), $list);
    return [
        'defs' => nippou_defs_label($defs),
        'restraint_minutes' => $duty['worked_minutes'],
        'break_minutes' => $duty['break_minutes'],
        'working_minutes' => $working,
        'trips' => $n,
        'paid_trips' => count($paid),
        'cancel_customer' => $x['cancel_customer'],
        'cancel_crew' => $x['cancel_crew'],
        'misop' => $x['misop'],
        'misop_pickup' => $x['misop_pickup'],
        'misop_time' => $x['misop_time'],
        'misop_car' => $x['misop_car'],
        'sales' => $sales,
        'revenue' => $revenue,
        'charge_total' => $counts['cash'] + $counts['uncollected'],
        'uncollected_total' => $counts['uncollected'],
        'fare_total' => $counts['fare'],
        'designation_total' => $counts['designation'],
        'etc_total' => $counts['etc'],
        'other_total' => $counts['other'],
        'distance' => $km,
        'revenue_per_km' => $km ? (int) round($revenue / $km) : null,
        'revenue_per_hour' => $working > 0 ? (int) round($revenue / ($working / 60)) : null,
        'average' => $paid ? (int) round($revenue / count($paid)) : null,
        'occupied_minutes' => $occupied,
        'occupied_rate' => $working > 0 ? round(min(1, $occupied / $working) * 100, 1) : null,
        'cash' => $counts['cash'],   // 料金（現収）の合計＝納金額
        'by_payment' => $map($byPayment, 'amount'),
        'by_dispatch' => $map($byDispatch, 'revenue'),
        'pickup_fee' => $counts['pickup_fee'],
        'time_designated' => $counts['time_designated'],
        'car_designated' => $counts['car_designated'],
        'unsettled' => $counts['unsettled'],
        'tip_total' => $counts['tip'],
    ];
}

// ---- 第4段階：月の集計・目標・カレンダー（本人だけ） ----

// 締め日（運行管理者が月ごとに設定）。初めは20日、ただし1月は19日・2月は18日。
// 「11月分」＝ 10月の締め日の翌日 〜 11月の締め日。締め日がその月の日数より大きいときは月末で締める
const DUTY_DEFAULT_CLOSING = [1 => 19, 2 => 18, 3 => 20, 4 => 20, 5 => 20, 6 => 20, 7 => 20, 8 => 20, 9 => 20, 10 => 20, 11 => 20, 12 => 20];

/** 1月〜12月の締め日（キーは月の数字） */
function duty_closing_days(): array
{
    $raw = json_decode((string) setting('duty_closing_days', ''), true);
    $out = DUTY_DEFAULT_CLOSING;
    if (is_array($raw)) {
        foreach ($out as $m => $_) {
            $v = (int) ($raw[(string) $m] ?? $raw[$m] ?? 0);
            if ($v >= 1 && $v <= 31) {
                $out[$m] = $v;
            }
        }
    }
    return $out;
}

function duty_closing_days_save(mixed $in): array
{
    if (!is_array($in)) {
        throw new ApiError('締め日を入れてください');
    }
    $out = duty_closing_days();
    foreach ($out as $m => $_) {
        if (!array_key_exists((string) $m, $in) && !array_key_exists($m, $in)) {
            continue;
        }
        $v = (int) mb_convert_kana(trim((string) ($in[(string) $m] ?? $in[$m])), 'n');
        if ($v < 1 || $v > 31) {
            throw new ApiError("{$m}月の締め日は1〜31で入れてください（31は月末）");
        }
        $out[$m] = $v;
    }
    set_setting('duty_closing_days', json_encode($out));
    return $out;
}

/** その月の締めの日付（Y-m-d） */
function duty_closing_date(string $ym): string
{
    $day = duty_closing_days()[(int) substr($ym, 5, 2)];
    $last = (int) date('t', strtotime("{$ym}-01"));
    return sprintf('%s-%02d', $ym, min($day, $last));
}

/** 「11月分」の期間 [始まりの日, 締めの日] */
function duty_period(string $ym): array
{
    $prev = date('Y-m', strtotime("{$ym}-01 -1 month"));
    return [date('Y-m-d', strtotime(duty_closing_date($prev) . ' +1 day')), duty_closing_date($ym)];
}

/** その日がどの月分に入るか（締め日を過ぎていれば翌月分） */
function duty_ym_of(string $date): string
{
    $ym = substr($date, 0, 7);
    return substr($date, 0, 10) > duty_closing_date($ym) ? date('Y-m', strtotime("{$ym}-01 +1 month")) : $ym;
}

/** 「2026-11」の形の月。おかしければ今日が入る月分 */
function duty_ym(mixed $raw): string
{
    $v = (string) ($raw ?? '');
    return preg_match('/^20\d\d-(0[1-9]|1[0-2])$/', $v) ? $v : duty_ym_of(now());
}

/** その月分（締め日で区切る。出庫した日で数える）の勤務ごとの集計 */
function duty_month_rows(int $userId, string $ym): array
{
    [$from, $to] = duty_period($ym);
    $rows = [];
    foreach (q('SELECT * FROM duties WHERE user_id = ? AND work_date >= ? AND work_date <= ? ORDER BY started_at, id', [$userId, $from, $to])->fetchAll() as $d) {
        $row = duty_row($d);
        $rows[] = ['duty' => $row, 'summary' => duty_summary($row, trips_for_duty($userId, $d))];
    }
    return $rows;
}

function duty_month(array $q): array
{
    $s = require_duty_crew();
    $uid = (int) $s['id'];
    $ym = duty_ym($q['ym'] ?? null);
    $t = ['shifts' => 0, 'trips' => 0, 'sales' => 0, 'revenue' => 0, 'distance' => 0, 'working_minutes' => 0, 'cash' => 0, 'unsettled' => 0, 'tips' => 0, 'cancel_customer' => 0, 'cancel_crew' => 0, 'misop' => 0];
    $kmRevenue = 0;
    $days = [];
    $list = [];
    foreach (duty_month_rows($uid, $ym) as ['duty' => $d, 'summary' => $sum]) {
        $t['shifts']++;
        foreach (['trips', 'sales', 'revenue', 'working_minutes', 'cash', 'unsettled', 'cancel_customer', 'cancel_crew', 'misop'] as $k) {
            $t[$k] += $sum[$k];
        }
        $t['tips'] += $sum['tip_total'];
        if ($d['distance']) {
            $t['distance'] += $d['distance'];
            $kmRevenue += $sum['revenue'];   // キロ営収は、走行距離が分かる勤務だけで計算する
        }
        $day = $d['work_date'];
        $days[$day] ??= ['date' => $day, 'revenue' => 0, 'sales' => 0, 'trips' => 0, 'duty_ids' => []];
        $days[$day]['revenue'] += $sum['revenue'];
        $days[$day]['sales'] += $sum['sales'];
        $days[$day]['trips'] += $sum['trips'];
        $days[$day]['duty_ids'][] = $d['id'];
        $list[] = [
            'id' => $d['id'], 'work_date' => $day, 'started_at' => $d['started_at'], 'ended_at' => $d['ended_at'], 'open' => $d['open'],
            'distance' => $d['distance'], 'restraint_minutes' => $sum['restraint_minutes'], 'break_minutes' => $sum['break_minutes'],
            'working_minutes' => $sum['working_minutes'], 'trips' => $sum['trips'], 'sales' => $sum['sales'], 'revenue' => $sum['revenue'],
            'cash' => $sum['cash'], 'unsettled' => $sum['unsettled'], 'tip' => $sum['tip_total'], 'weather' => $d['weather'],
            'cancel_customer' => $sum['cancel_customer'], 'cancel_crew' => $sum['cancel_crew'], 'misop' => $sum['misop'],
        ];
    }
    $prev = 0;
    foreach (duty_month_rows($uid, date('Y-m', strtotime("{$ym}-01 -1 month"))) as $r) {
        $prev += $r['summary']['revenue'];
    }
    $g = q('SELECT revenue_goal, planned_shifts FROM duty_goals WHERE user_id = ? AND ym = ?', [$uid, $ym])->fetch() ?: [];
    $goal = isset($g['revenue_goal']) ? (int) $g['revenue_goal'] : null;
    $planned = isset($g['planned_shifts']) ? (int) $g['planned_shifts'] : null;
    $remain = $goal !== null ? max(0, $goal - $t['revenue']) : null;
    $remainShifts = $planned !== null ? max(0, $planned - $t['shifts']) : null;
    [$from, $to] = duty_period($ym);
    return [
        'ym' => $ym,
        'period_from' => $from,
        'period_to' => $to,
        'current_ym' => duty_ym_of(now()),
        'today' => substr(now(), 0, 10),
        'defs' => nippou_defs_label(nippou_defs()),
        'calc_defs' => nippou_defs(),
        'days' => array_values($days),
        'duties' => $list,
        'totals' => $t + [
            'revenue_per_km' => $t['distance'] ? (int) round($kmRevenue / $t['distance']) : null,
            'revenue_per_hour' => $t['working_minutes'] > 0 ? (int) round($t['revenue'] / ($t['working_minutes'] / 60)) : null,
            'revenue_per_shift' => $t['shifts'] ? (int) round($t['revenue'] / $t['shifts']) : null,
            'prev_revenue' => $prev,
        ],
        'goal' => [
            'revenue_goal' => $goal,
            'planned_shifts' => $planned,
            'rate' => $goal ? round($t['revenue'] / $goal * 100, 1) : null,
            'remaining' => $remain,
            'remaining_shifts' => $remainShifts,
            'per_shift_needed' => ($remain !== null && $remainShifts) ? (int) ceil($remain / $remainShifts) : null,
        ],
    ];
}

/** 月の目標（営業収入の目標・出番の予定数）。両方空にすると目標なし */
function duty_goal_save(array $in): array
{
    $s = require_duty_crew();
    require_server_storage($s);
    $ym = duty_ym($in['ym'] ?? null);
    $goal = trip_money($in['revenue_goal'] ?? null, '目標の金額');
    $planned = preg_replace('/[^0-9]/', '', mb_convert_kana(trim((string) ($in['planned_shifts'] ?? '')), 'n'));
    $planned = $planned === '' ? null : (int) $planned;
    if ($planned !== null && ($planned < 1 || $planned > 31)) {
        throw new ApiError('出番の予定数は1〜31で入れてください');
    }
    q('DELETE FROM duty_goals WHERE user_id = ? AND ym = ?', [$s['id'], $ym]);
    if ($goal !== null || $planned !== null) {
        q('INSERT INTO duty_goals (user_id, ym, revenue_goal, planned_shifts, updated_at) VALUES (?, ?, ?, ?, ?)', [$s['id'], $ym, $goal, $planned, now()]);
    }
    return duty_month(['ym' => $ym]);
}
