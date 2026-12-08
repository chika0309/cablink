<?php
declare(strict_types=1);

// 乗務記録の第2段階：営業（実車）の記録。本人だけが見る（運行管理者・オペレーターは見られない。操作ログにも残さない）。
// ・営業開始・営業終了は、ボタン1つで日時と位置（住所）を残す。位置は押したときだけ端末から送られる
// ・住所は国土地理院の逆ジオコーダー（緯度経度 → 市区町村コード・町名）と、市区町村コードの一覧（muni.js、storage に控える）で作る
// ・清算後に、配車の種類・迎車料・時間指定・車種指定・運賃・指定料他・ETC・その他・支払い方法・メモを入れる（あとから直せる）
//   指定料他は、迎車・時間指定・車種指定を押すと、運行管理者が設定した額が加算される（乗務員が手で直してもよい）
// ・配車の種類・支払い方法の選択肢は、運行管理者が設定で決める

const TRIP_DEFAULT_DISPATCH = ['流し', '乗り場', '無線', 'GO', 'S.RIDE', 'DiDi', 'Uber', 'その他'];
// 未収の支払い方法（料金の現収は「現金」と決まっているので、一覧には入れない）
const TRIP_DEFAULT_PAYMENTS = ['クレジット', '電子マネー', 'QR決済', 'チケット', 'アプリ決済'];
const TRIP_CASH = '現金';
// 営業の記録の種類（空は通常の営業）。キャンセル・誤操作は金額なしで、営業回数に1件として数える
const TRIP_OUTCOMES = ['cancel_customer' => 'お客様都合迎車キャンセル', 'cancel_crew' => '乗務員都合迎車キャンセル', 'misop' => 'メーター誤操作'];
const TRIP_MISOP_ITEMS = ['迎車', '時間指定(予約)', '車種指定'];

/** 記録の種類（4つのどれか）。空なら ''。知らない値は null */
function trip_outcome_value(mixed $raw): ?string
{
    $v = trim((string) ($raw ?? ''));
    return $v === '' ? '' : (array_key_exists($v, TRIP_OUTCOMES) ? $v : null);
}

/** メーター誤操作で間違って押したもの（決まった3つの中から。並びは決まった順） */
function trip_misop_items(mixed $raw): array
{
    $list = is_array($raw) ? $raw : (($raw ?? '') === '' ? [] : explode(',', (string) $raw));
    $list = array_map(fn($v) => trim((string) $v), $list);
    return array_values(array_filter(TRIP_MISOP_ITEMS, fn($v) => in_array($v, $list, true)));
}
const TRIP_OPTIONS_MAX = 12;
const TRIP_OPTION_LEN = 12;
const TRIP_MONEY_MAX = 9999999;

/** 配車の種類・支払い方法の選択肢（運行管理者の設定。なければ初めの一覧） */
function trip_options(): array
{
    $get = static function (string $key, array $default): array {
        $raw = setting($key, '');
        $list = $raw === '' ? null : json_decode($raw, true);
        return is_array($list) && $list ? array_values($list) : $default;
    };
    return [
        'dispatch_types' => $get('trip_dispatch_types', TRIP_DEFAULT_DISPATCH),
        'payments' => array_values(array_filter($get('trip_payments', TRIP_DEFAULT_PAYMENTS), fn($v) => $v !== TRIP_CASH)) ?: TRIP_DEFAULT_PAYMENTS,
        'fees' => trip_fees(),
        'weathers' => DUTY_WEATHERS,
    ];
}

/**
 * 指定料金の設定（運行管理者）。乗務員が「迎車」「時間指定」「車種指定」を押すと、この額を「指定料他」に加算する。
 * time_car_single：時間指定と車種指定が両方のときは、一方（高いほう）の料金だけ加算する
 */
function trip_fees(): array
{
    $raw = json_decode((string) setting('trip_fees', ''), true);
    $raw = is_array($raw) ? $raw : [];
    return [
        'pickup' => max(0, (int) ($raw['pickup'] ?? 0)),
        'time' => max(0, (int) ($raw['time'] ?? 0)),
        'car' => max(0, (int) ($raw['car'] ?? 0)),
        'time_car_single' => (bool) ($raw['time_car_single'] ?? true),
    ];
}

function trip_fees_save(array $in): array
{
    $fees = trip_fees();
    foreach (['pickup' => '迎車料金', 'time' => '時間指定料金', 'car' => '車種指定料金'] as $k => $label) {
        if (array_key_exists($k, $in)) {
            $v = trip_money($in[$k], $label) ?? 0;
            if ($v > 99999) {
                throw new ApiError("{$label}が大きすぎます");
            }
            $fees[$k] = $v;
        }
    }
    if (array_key_exists('time_car_single', $in)) {
        $fees['time_car_single'] = !empty($in['time_car_single']);
    }
    set_setting('trip_fees', json_encode($fees));
    return $fees;
}

/** 押した指定から、指定料他に入る額（画面の自動加算と同じ計算） */
function trip_designation_amount(bool $pickup, bool $time, bool $car, array $fees): int
{
    $sum = $pickup ? $fees['pickup'] : 0;
    if ($time && $car && $fees['time_car_single']) {
        return $sum + max($fees['time'], $fees['car']);
    }
    return $sum + ($time ? $fees['time'] : 0) + ($car ? $fees['car'] : 0);
}

/** 選択肢の一覧の入力（1行に1つ）を整える */
function trip_option_lines(mixed $raw, string $label): array
{
    $lines = is_array($raw) ? $raw : preg_split('/\R/u', (string) $raw);
    $out = [];
    foreach ($lines as $line) {
        $v = trim(preg_replace('/\s+/u', ' ', (string) $line) ?? '');
        if ($v === '') {
            continue;
        }
        if (mb_strlen($v) > TRIP_OPTION_LEN) {
            throw new ApiError("{$label}は1つ" . TRIP_OPTION_LEN . "文字以内にしてください：{$v}");
        }
        if (!in_array($v, $out, true)) {
            $out[] = $v;
        }
    }
    if (!$out) {
        throw new ApiError("{$label}を1つ以上入れてください");
    }
    if (count($out) > TRIP_OPTIONS_MAX) {
        throw new ApiError("{$label}は" . TRIP_OPTIONS_MAX . '個までです');
    }
    return $out;
}

/** 金額（円の整数。全角の数字・カンマも可）。空なら null */
function trip_money(mixed $raw, string $label): ?int
{
    $v = preg_replace('/[^0-9]/', '', mb_convert_kana(trim((string) ($raw ?? '')), 'n'));
    if ($v === '') {
        return null;
    }
    if (strlen($v) > 7 || (int) $v > TRIP_MONEY_MAX) {
        throw new ApiError("{$label}が大きすぎます");
    }
    return (int) $v;
}

/** 緯度・経度（日本のあたりだけ受け付ける）。なければ [null, null] */
function trip_coords(array $in): array
{
    $lat = $in['lat'] ?? null;
    $lng = $in['lng'] ?? null;
    if (!is_numeric($lat) || !is_numeric($lng)) {
        return [null, null];
    }
    $lat = round((float) $lat, 6);
    $lng = round((float) $lng, 6);
    if ($lat < 20 || $lat > 46 || $lng < 122 || $lng > 154) {
        return [null, null];
    }
    return [$lat, $lng];
}

// ---- 住所（逆ジオコーディング） ----

function trip_http_get(string $url, int $timeout = 4): ?string
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => $timeout, CURLOPT_CONNECTTIMEOUT => 3,
        CURLOPT_USERAGENT => 'CabLink', CURLOPT_FOLLOWLOCATION => true,
    ]);
    $body = curl_exec($ch);
    $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    return is_string($body) && $code === 200 ? $body : null;
}

/** 市区町村コード → 「都道府県 市区町村」の一覧（国土地理院の muni.js を storage に控える。30日ごとに取り直す） */
function trip_muni_table(): array
{
    static $table = null;
    if ($table !== null) {
        return $table;
    }
    $file = cfg('storage_dir') . '/gsi_muni.json';
    if (is_file($file) && filemtime($file) > time() - 30 * 86400) {
        $table = json_decode((string) file_get_contents($file), true) ?: [];
        return $table;
    }
    $js = trip_http_get('https://maps.gsi.go.jp/js/muni.js', 8);
    $table = [];
    if ($js !== null && preg_match_all("/MUNI_ARRAY\\[\"(\\d+)\"\\]\\s*=\\s*'[^,]*,([^,]+),\\d+,([^']+)'/u", $js, $m, PREG_SET_ORDER)) {
        foreach ($m as $row) {
            $table[ltrim($row[1], '0')] = $row[2] . str_replace('　', '', $row[3]);
        }
        file_put_contents($file, json_encode($table, JSON_UNESCAPED_UNICODE));
    } elseif (is_file($file)) {
        $table = json_decode((string) file_get_contents($file), true) ?: []; // 取り直せなければ古い控えを使う
    }
    return $table;
}

/**
 * 緯度経度 → 住所と、あとで集計に使うエリア（市区町村コード・市区町村名・町名）。分からなければ空
 * 例：address＝神奈川県横浜市鶴見区鶴見中央一丁目、muni_cd＝14101、city＝神奈川県横浜市鶴見区、town＝鶴見中央一丁目
 */
function trip_geo(?float $lat, ?float $lng): array
{
    $empty = ['address' => '', 'muni_cd' => null, 'city' => null, 'town' => null];
    if ($lat === null || $lng === null) {
        return $empty;
    }
    if (getenv('CREW_GEOCODE_DRY')) {
        return ['address' => 'テスト県テスト市テスト町', 'muni_cd' => '14101', 'city' => 'テスト県テスト市', 'town' => 'テスト町'];
    }
    $body = trip_http_get('https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress?lat=' . $lat . '&lon=' . $lng);
    $d = $body === null ? null : json_decode($body, true);
    $muni = (string) ($d['results']['muniCd'] ?? '');
    $town = (string) ($d['results']['lv01Nm'] ?? '');
    if ($muni === '' || !preg_match('/^\d{4,6}$/', $muni)) {
        return $empty;
    }
    $town = $town === '－' ? '' : $town;
    $city = trip_muni_table()[ltrim($muni, '0')] ?? '';
    return [
        'address' => mb_substr($city . $town, 0, 120),
        'muni_cd' => str_pad($muni, 5, '0', STR_PAD_LEFT),
        'city' => $city === '' ? null : mb_substr($city, 0, 40),
        'town' => $town === '' ? null : mb_substr($town, 0, 60),
    ];
}

function trip_address(?float $lat, ?float $lng): string
{
    return trip_geo($lat, $lng)['address'];
}

/**
 * 運賃＝料金（現収＋未収）−指定料他−ETC−その他。料金も内訳も空なら null（まだ清算の入力をしていない）。
 * 内訳が料金より大きいときは入力のまちがい
 */
function trip_fare_of(?int $cash, ?int $unc, ?int $desig, ?int $etc, ?int $other): ?int
{
    if ($cash === null && $unc === null && $desig === null && $etc === null && $other === null) {
        return null;
    }
    $fare = (int) $cash + (int) $unc - (int) $desig - (int) $etc - (int) $other;
    if ($fare < 0) {
        throw new ApiError('内訳（指定料他・ETC・その他）の合計が、料金より大きくなっています。料金を確かめてください');
    }
    return $fare;
}

/** 曜日（0＝日曜）と時（0〜23） */
function trip_dow_hour(string $at): array
{
    $ts = strtotime($at);
    return [(int) date('w', $ts), (int) date('G', $ts)];
}

// ---- 1回の営業 ----

function trip_row(array $t): array
{
    $int = static fn($v) => $v === null ? null : (int) $v;
    // 料金（お客様から頂く総額）＝現収＋未収。運賃＝料金−指定料他−ETC−その他（保存のときに fare へ入れてある）
    $cash = $t['charge_cash'] ?? null;
    $unc = $t['charge_uncollected'] ?? null;
    $total = (int) $cash + (int) $unc;
    return [
        'id' => (int) $t['id'],
        'duty_id' => $int($t['duty_id']),
        'started_at' => $t['started_at'],
        'ended_at' => $t['ended_at'],
        'start_address' => (string) ($t['start_address'] ?? ''),
        'end_address' => (string) ($t['end_address'] ?? ''),
        'has_start_location' => $t['start_lat'] !== null,
        'has_end_location' => $t['end_lat'] !== null,
        'dispatch_type' => (string) ($t['dispatch_type'] ?? ''),
        'pickup_fee' => (int) $t['pickup_fee'] === 1,
        'time_designated' => (int) $t['time_designated'] === 1,
        'car_designated' => (int) $t['car_designated'] === 1,
        'fare' => $int($t['fare']),
        'designation_fee' => $int($t['designation_fee'] ?? null),
        'etc_fee' => $int($t['etc_fee']),
        'other_fee' => $int($t['other_fee']),
        'tip' => $int($t['tip'] ?? null),
        'charge_cash' => $int($cash),
        'charge_uncollected' => $int($unc),
        'total' => $total,
        'payment' => (string) ($t['payment'] ?? ''),
        'memo' => (string) ($t['memo'] ?? ''),
        'settled' => (int) $t['settled'] === 1,
        'open' => $t['ended_at'] === null,
        // 記録の種類（空＝通常の営業）と、メーター誤操作で間違って押したもの
        'outcome' => trip_outcome_value($t['outcome'] ?? '') ?? '',
        'misop_items' => ($t['outcome'] ?? '') === 'misop' ? trip_misop_items($t['misop_items'] ?? '') : [],
        // あとで「曜日・天気・時間帯・エリアごとの売上」を調べるための項目
        'weather' => $t['weather'] ?? null,
        'start_dow' => $int($t['start_dow'] ?? null),
        'start_hour' => $int($t['start_hour'] ?? null),
        'start_muni_cd' => $t['start_muni_cd'] ?? null,
        'start_city' => $t['start_city'] ?? null,
        'start_town' => $t['start_town'] ?? null,
        'end_muni_cd' => $t['end_muni_cd'] ?? null,
        'end_city' => $t['end_city'] ?? null,
        'end_town' => $t['end_town'] ?? null,
    ];
}

function trip_find_own(int $id, int $userId): array
{
    $t = q('SELECT * FROM trips WHERE id = ? AND user_id = ?', [$id, $userId])->fetch();
    if (!$t) {
        throw new ApiError('営業の記録が見つかりません', 404);
    }
    return $t;
}

function trip_open_for(int $userId): ?array
{
    $t = q('SELECT * FROM trips WHERE user_id = ? AND ended_at IS NULL ORDER BY started_at DESC, id DESC LIMIT 1', [$userId])->fetch();
    return $t ?: null;
}

/** 勤務の営業の一覧（勤務がないときは、その日の、勤務に入っていない営業） */
function trips_for_duty(int $userId, ?array $duty, ?string $date = null): array
{
    if ($duty !== null) {
        $rows = q('SELECT * FROM trips WHERE user_id = ? AND duty_id = ? ORDER BY started_at, id', [$userId, $duty['id']])->fetchAll();
    } else {
        $day = $date ?? substr(now(), 0, 10);
        $rows = q('SELECT * FROM trips WHERE user_id = ? AND duty_id IS NULL AND started_at >= ? AND started_at < ? ORDER BY started_at, id',
            [$userId, "{$day} 00:00:00", date('Y-m-d', strtotime("{$day} +1 day")) . ' 00:00:00'])->fetchAll();
    }
    return array_map('trip_row', $rows);
}

/** 営業開始：今の日時と位置（住所）を残す */
function trip_start(array $in): array
{
    $s = require_duty_crew();
    require_server_storage($s);
    $uid = (int) $s['id'];
    if (trip_open_for($uid)) {
        throw new ApiError('営業中です（先に「営業終了」を押してください）');
    }
    [$lat, $lng] = trip_coords($in);
    $duty = duty_open_for($uid);
    $now = now();
    $geo = trip_geo($lat, $lng);
    [$dow, $hour] = trip_dow_hour($now);
    // 天気は、今の勤務の天気を写す（あとで天気ごとの売上を調べるため）
    q(
        'INSERT INTO trips (user_id, duty_id, started_at, start_lat, start_lng, start_address, start_muni_cd, start_city, start_town, start_dow, start_hour, weather, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [$uid, $duty['id'] ?? null, $now, $lat, $lng, $geo['address'], $geo['muni_cd'], $geo['city'], $geo['town'], $dow, $hour, $duty['weather'] ?? null, $now, $now]
    );
    return duty_status();
}

/** 営業終了：今の日時と位置（住所）を残す。続けて清算の入力をしてもらう */
function trip_end(array $in): array
{
    $s = require_duty_crew();
    require_server_storage($s);
    $uid = (int) $s['id'];
    $t = trip_open_for($uid);
    if (!$t) {
        throw new ApiError('営業中ではありません');
    }
    [$lat, $lng] = trip_coords($in);
    $geo = trip_geo($lat, $lng);
    q('UPDATE trips SET ended_at = ?, end_lat = ?, end_lng = ?, end_address = ?, end_muni_cd = ?, end_city = ?, end_town = ?, updated_at = ? WHERE id = ?',
      [now(), $lat, $lng, $geo['address'], $geo['muni_cd'], $geo['city'], $geo['town'], now(), $t['id']]);
    return ['ended_trip' => trip_row(trip_find_own((int) $t['id'], $uid))] + duty_status();
}

/** 清算の入力・あとからの修正（本人の記録だけ） */
function trip_save(array $in): array
{
    $s = require_duty_crew();
    require_server_storage($s);
    $t = trip_find_own((int) ($in['id'] ?? 0), (int) $s['id']);
    $opts = trip_options();
    $started = array_key_exists('started_at', $in) ? (duty_datetime($in['started_at'], '営業開始') ?? $t['started_at']) : $t['started_at'];
    $ended = array_key_exists('ended_at', $in) ? duty_datetime($in['ended_at'], '営業終了') : $t['ended_at'];
    if ($t['ended_at'] !== null && $ended === null) {
        throw new ApiError('営業終了の日時を入れてください');
    }
    if ($ended !== null && $ended < $started) {
        throw new ApiError('営業終了が営業開始より前になっています');
    }
    $dispatch = trim((string) ($in['dispatch_type'] ?? $t['dispatch_type'] ?? ''));
    if ($dispatch !== '' && !in_array($dispatch, $opts['dispatch_types'], true) && $dispatch !== (string) $t['dispatch_type']) {
        throw new ApiError('配車の種類を選び直してください');
    }
    $memo = trim((string) ($in['memo'] ?? $t['memo'] ?? ''));
    if (mb_strlen($memo) > 400) {
        throw new ApiError('メモは400文字以内にしてください');
    }
    $addr = static function (string $key) use ($in, $t): string {
        $v = trim(preg_replace('/\s+/u', ' ', (string) ($in[$key] ?? $t[$key] ?? '')) ?? '');
        return mb_substr($v, 0, 120);
    };
    $weather = array_key_exists('weather', $in) ? duty_weather_value($in['weather']) : ($t['weather'] ?? null);
    // キャンセル・メーター誤操作：金額・支払い方法・指定は入れず、コメント（メモ）だけを残す
    $outcome =array_key_exists('outcome', $in) ? trip_outcome_value($in['outcome']) : (trip_outcome_value($t['outcome'] ?? '') ?? '');
    if ($outcome === null) {
        throw new ApiError('記録の種類を選び直してください');
    }
    if ($outcome !== '') {
        $misop = $outcome === 'misop' ? trip_misop_items(array_key_exists('misop_items', $in) ? $in['misop_items'] : ($t['misop_items'] ?? '')) : [];
        if ($outcome === 'misop' && !$misop) {
            throw new ApiError('間違って押したもの（迎車・時間指定(予約)・車種指定）を選んでください');
        }
        [$dow, $hour] = trip_dow_hour($started);
        q(
            'UPDATE trips SET started_at = ?, ended_at = ?, start_address = ?, end_address = ?, outcome = ?, misop_items = ?, payment = NULL,
                pickup_fee = 0, time_designated = 0, car_designated = 0, charge_cash = NULL, charge_uncollected = NULL, fare = NULL,
                designation_fee = NULL, etc_fee = NULL, other_fee = NULL, tip = NULL, memo = ?, settled = 1, weather = ?, start_dow = ?, start_hour = ?, updated_at = ? WHERE id = ?',
            [$started, $ended, $addr('start_address'), $addr('end_address'), $outcome, $misop ? implode(',', $misop) : null,
             $memo === '' ? null : $memo, $weather, $dow, $hour, now(), $t['id']]
        );
        return ['saved_trip' => trip_row(trip_find_own((int) $t['id'], (int) $s['id']))] + duty_status();
    }
    // 金額：料金（現収・未収）と内訳（指定料他・ETC・その他）。運賃は 料金−内訳 で計算する
    $money = static fn(string $key, string $label) => array_key_exists($key, $in) ? trip_money($in[$key], $label) : ($t[$key] === null ? null : (int) $t[$key]);
    $cash = $money('charge_cash', '料金（現収）');
    $unc = $money('charge_uncollected', '料金（未収）');
    $desig = $money('designation_fee', '指定料他');
    $etc = $money('etc_fee', 'ETC');
    $other = $money('other_fee', 'その他の金額');
    $fare = trip_fare_of($cash, $unc, $desig, $etc, $other);
    // 未収の支払い方法：未収があるときは1つ選ぶ（現金は選べない）。未収がなければ空にする
    $payment = trim((string) ($in['payment'] ?? $t['payment'] ?? ''));
    if ((int) $unc > 0) {
        if ($payment === '' || $payment === TRIP_CASH) {
            throw new ApiError('料金（未収）の支払い方法を選んでください');
        }
        if (!in_array($payment, $opts['payments'], true) && $payment !== (string) $t['payment']) {
            throw new ApiError('未収の支払い方法を選び直してください');
        }
    } else {
        $payment = '';
    }
    $flag = static fn(string $key) => array_key_exists($key, $in) ? (!empty($in[$key]) ? 1 : 0) : (int) $t[$key];
    [$dow, $hour] = trip_dow_hour($started);
    q(
        'UPDATE trips SET started_at = ?, ended_at = ?, start_address = ?, end_address = ?, dispatch_type = ?, pickup_fee = ?, time_designated = ?,
            car_designated = ?, charge_cash = ?, charge_uncollected = ?, fare = ?, designation_fee = ?, etc_fee = ?, other_fee = ?, tip = ?, payment = ?, memo = ?, settled = ?, outcome = NULL, misop_items = NULL,
            weather = ?, start_dow = ?, start_hour = ?, updated_at = ? WHERE id = ?',
        [$started, $ended, $addr('start_address'), $addr('end_address'), $dispatch === '' ? null : $dispatch, $flag('pickup_fee'), $flag('time_designated'),
         $flag('car_designated'), $cash, $unc, $fare, $desig, $etc, $other, $money('tip', 'チップ'), $payment === '' ? null : $payment,
         $memo === '' ? null : $memo, !empty($in['settled']) || (int) $t['settled'] === 1 ? 1 : 0, $weather, $dow, $hour, now(), $t['id']]
    );
    // 保存した営業は saved_trip で返す（duty_status() の trip は「今の実車中の営業」なので、同じ名前にしない）
    return ['saved_trip' => trip_row(trip_find_own((int) $t['id'], (int) $s['id']))] + duty_status();
}

/** 営業の記録を消す（押し間違えた営業開始の取り消しにも使う） */
function trip_delete(array $in): array
{
    $s = require_duty_crew();
    require_server_storage($s);
    $t = trip_find_own((int) ($in['id'] ?? 0), (int) $s['id']);
    q('DELETE FROM trips WHERE id = ?', [$t['id']]);
    return duty_status();
}

/** 過去の勤務の詳しい内容（勤務と、その営業の一覧） */
function duty_detail(int $id): array
{
    $s = require_duty_crew();
    $d = duty_find_own($id, (int) $s['id']);
    $row = duty_row($d);
    $trips = trips_for_duty((int) $s['id'], $d);
    return ['duty' => $row, 'trips' => $trips, 'summary' => duty_summary($row, $trips), 'trip_options' => trip_options(), 'crew_name' => (string) $s['name'], 'calc_defs' => nippou_defs()];
}
