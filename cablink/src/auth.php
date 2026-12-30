<?php
declare(strict_types=1);

// 認証：ログイン、セッション、パスワード変更
const SESSION_COOKIE = 'cablink_session';
// 2026年11月までのクッキーの名前。しばらくはこちらも読み、読めたら新しい名前で付け直す（ログインし直さなくて済むように）
const LEGACY_SESSION_COOKIE = 'crew_session';

function is_https(): bool
{
    return (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https';
}

function cookie_path(): string
{
    $dir = str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? '/'));
    return rtrim($dir, '/') . '/';
}

function send_session_cookie(string $value, int $expires): void
{
    setcookie(SESSION_COOKIE, $value, [
        'expires' => $expires,
        'path' => cookie_path(),
        'secure' => is_https(),
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function current_session(): ?array
{
    $token = $_COOKIE[SESSION_COOKIE] ?? '';
    $legacy = false;
    if (!is_string($token) || $token === '') {
        $token = $_COOKIE[LEGACY_SESSION_COOKIE] ?? '';
        $legacy = true;
    }
    if (!is_string($token) || $token === '') {
        return null;
    }
    $row = q(
        'SELECT s.token_hash, s.csrf_token, s.expires_at, s.created_at AS login_at, s.radio_no,
                s.office_id AS session_office_id,
                u.id, u.code, u.name, u.role, u.work_type_id, u.must_change_password, u.password_hash,
                u.notify_mode, u.notify_work_types, u.office_id AS user_office_id,
                w.name AS work_type, w.logout_hours, o.name AS office_name
         FROM sessions s JOIN users u ON u.id = s.user_id
         LEFT JOIN work_types w ON w.id = u.work_type_id
         LEFT JOIN offices o ON o.id = COALESCE(s.office_id, u.office_id)
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.is_active = 1',
        [hash('sha256', $token), now()]
    )->fetch();
    // 古い名前のクッキーで入ってきたら、新しい名前で付け直して古いほうを消す（1回のアクセスで1度だけ）
    if ($row && $legacy && PHP_SAPI !== 'cli' && !headers_sent()) {
        send_session_cookie($token, strtotime($row['expires_at']));
        setcookie(LEGACY_SESSION_COOKIE, '', ['expires' => time() - 3600, 'path' => cookie_path(), 'secure' => is_https(), 'httponly' => true, 'samesite' => 'Lax']);
        $_COOKIE[SESSION_COOKIE] = $token;
        unset($_COOKIE[LEGACY_SESSION_COOKIE]);
    }
    return $row ?: null;
}

function require_auth(bool $allowPasswordPending = false): array
{
    $s = current_session();
    if ($s === null) {
        throw new ApiError('ログインしてください', 401);
    }
    if (!$allowPasswordPending && (int) $s['must_change_password'] === 1) {
        throw new ApiError('パスワードを変更してください', 403);
    }
    return $s;
}

// メッセージの送受信・接続状況：運行管理者とオペレーター
function require_staff(): array
{
    $s = require_auth();
    if (!is_staff($s['role'])) {
        throw new ApiError('この操作は運行管理者・オペレーターのみ可能です', 403);
    }
    return $s;
}

// アカウント管理・設定：運行管理者だけ
function require_admin(): array
{
    $s = require_auth();
    if ($s['role'] !== 'admin') {
        throw new ApiError('この操作は運行管理者のみ可能です', 403);
    }
    return $s;
}

function require_crew(): array
{
    $s = require_auth();
    if ($s['role'] !== 'crew') {
        throw new ApiError('この操作は乗務員のみ可能です', 403);
    }
    return $s;
}

function require_csrf(): void
{
    $s = current_session();
    $sent = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? '';
    if ($s === null) {
        throw new ApiError('ログインしてください', 401);
    }
    if (!is_string($sent) || !hash_equals($s['csrf_token'], $sent)) {
        throw new ApiError('画面を再読み込みしてください', 403);
    }
}

function logout_hours_for(array $user): int
{
    if ($user['role'] === 'crew' && $user['work_type_id'] !== null) {
        $h = q('SELECT logout_hours FROM work_types WHERE id = ?', [$user['work_type_id']])->fetchColumn();
        if ($h !== false) {
            return (int) $h;
        }
    }
    return (int) setting('admin_logout_hours', '14');
}

function session_payload(?array $s): array
{
    $base = ['app_name' => APP_NAME, 'version' => APP_VERSION];
    if ($s === null) {
        return $base + ['user' => null];
    }
    $radio = $s['role'] === 'crew' ? $s['radio_no'] : null;
    $multi = multi_office();
    $officeId = session_office_id($s);
    return $base + [
        'user' => [
            'id' => (int) $s['id'],
            'code' => $s['code'],
            'name' => $s['name'],
            'role' => $s['role'],
            'work_type' => $s['work_type'],
            'radio_no' => $radio,
            'display_name' => display_name($s['name'], $s['role'], $radio, $s['work_type']),
            'must_change_password' => (int) $s['must_change_password'] === 1,
        ],
        // 会社名・営業所（営業所が1つの間は、画面に営業所を出さない）
        'company_name' => company_name(),
        'canonical_url' => canonical_url(),
        'android_app' => android_app_available(),
        'android_app_latest' => android_app_latest(),
        // 日報（乗務員だけ。会社の設定でオンのとき）
        'nippou_enabled' => $s['role'] === 'crew' && function_exists('nippou_enabled') && nippou_enabled(),
        // 乗務記録の営業・目標の保存場所（server／local）
        'nippou_storage' => $s['role'] === 'crew' && function_exists('duty_storage') ? duty_storage((int) $s['id']) : null,
        // 金額を入力しない使い方（時間と位置だけ記録。本人の設定）
        'nippou_no_money' => $s['role'] === 'crew' && function_exists('duty_no_money') ? duty_no_money((int) $s['id']) : null,
        'multi_office' => $multi,
        'office' => $officeId ? ['id' => $officeId, 'name' => (string) ($s['office_name'] ?? office_name($officeId))] : null,
        'offices' => $multi && is_staff($s['role']) ? array_map(fn($o) => ['id' => $o['id'], 'name' => $o['name']], offices_all()) : [],
        'office_scope' => office_scope($s),
        'logout_hours' => logout_hours_for($s),
        'retention_days' => (int) setting('retention_days', '7'),
        'push_public_key' => vapid_keys()['public'],
        'send_targets' => $s['role'] === 'crew' ? crew_send_targets() : [],
        // 電話の宛先：全営業所あて（office_id 0）と、その乗務員の営業所あてだけ
        'call_contacts' => $s['role'] === 'crew' && function_exists('call_contacts')
            ? array_values(array_filter(call_contacts(), fn($c) => (int) ($c['office_id'] ?? 0) === 0 || (int) $c['office_id'] === (int) $officeId))
            : [],
        'notify_mode' => is_staff($s['role']) ? $s['notify_mode'] : null,
        'notify_work_types' => is_staff($s['role']) ? array_values(array_filter(array_map('intval', explode(',', (string) $s['notify_work_types'])))) : [],
        'csrf' => $s['csrf_token'],
        'expires_at' => $s['expires_at'],
        'seconds_left' => strtotime($s['expires_at']) - time(),
        'poll_seconds' => cfg('poll_seconds'),
        'poll_hidden_seconds' => cfg('poll_hidden_seconds'),
        'max_file_mb' => cfg('max_file_mb'),
        'max_files' => cfg('max_files'),
        'allowed_extensions' => array_keys(cfg('allowed_extensions')),
    ];
}

function login(array $in): array
{
    $code = str_input($in, 'code', 30, '乗務員CD');
    $password = is_string($in['password'] ?? null) ? $in['password'] : '';
    $radio = radio_input($in);
    $failure = 'コードまたはパスワードが正しくないか、一時的にロックされています';

    $user = q('SELECT * FROM users WHERE code = ?', [$code])->fetch();
    if (!$user || (int) $user['is_active'] !== 1) {
        password_verify($password, '$2y$10$usesomesillystringforsaltuHkNhmDOpCxFYTUzFkY9N0MzHyoG2bK');
        throw new ApiError($failure, 401);
    }
    if ($user['locked_until'] !== null && $user['locked_until'] > now()) {
        throw new ApiError($failure, 401);
    }
    if (!password_verify($password, $user['password_hash'])) {
        $failures = (int) $user['failed_attempts'] + 1;
        $lock = $failures >= (int) cfg('max_login_failures');
        q(
            'UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?',
            [$lock ? 0 : $failures, $lock ? now('+' . cfg('lock_minutes') . ' minutes') : null, $user['id']]
        );
        throw new ApiError($failure, 401);
    }

    $now = now();
    if ($user['role'] !== 'crew') {
        $radio = null;
    }
    // 営業所：乗務員は所属営業所（ログイン画面の選択は使わない）。運行管理者・オペレーターは選んだ営業所（なければふだんの営業所）
    $officeId = (int) ($user['office_id'] ?? 0) ?: default_office_id();
    if ($user['role'] !== 'crew') {
        $picked = (int) ($in['office_id'] ?? 0);
        if ($picked > 0 && office_exists($picked)) {
            $officeId = $picked;
        } elseif (multi_office()) {
            // 営業所が2つ以上あって、まだ選んでいないとき：パスワードが正しいことを確かめてから、営業所を選んでもらう
            // （乗務員CDを入れただけで、運行管理者・オペレーターのCDかどうかが分からないようにするため、ここで聞く）
            return [
                'need_office' => true,
                'office_id' => $officeId,
                'offices' => array_map(fn($o) => ['id' => (int) $o['id'], 'name' => $o['name']], offices_all()),
            ];
        }
    }
    q(
        'UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, radio_no = ?, current_office_id = ? WHERE id = ?',
        [$now, $radio, $user['role'] === 'crew' ? null : $officeId, $user['id']]
    );
    $hours = logout_hours_for($user);
    // 0時間 ＝ 自動ログアウトしない（期限を十分先にする。手動のログアウト・ログアウトさせる操作では終わる）
    $expires = $hours > 0 ? now("+{$hours} hours") : now('+10 years');
    $token = bin2hex(random_bytes(32));
    $csrf = bin2hex(random_bytes(32));
    if ($radio !== null) {
        // 無線番号を入れてログインしたら、ほかの端末のログインも同じ番号にそろえる（乗っている車は1台）
        q('UPDATE sessions SET radio_no = ? WHERE user_id = ? AND expires_at > ?', [$radio, $user['id'], $now]);
    }
    q(
        'INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, last_seen_at, radio_no, office_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [hash('sha256', $token), $user['id'], $csrf, $now, $expires, $now, $radio, $officeId]
    );
    send_session_cookie($token, strtotime($expires));
    $_COOKIE[SESSION_COOKIE] = $token;
    return session_payload(current_session());
}

function logout(array $in = []): array
{
    $s = current_session();
    if ($s !== null) {
        q('DELETE FROM sessions WHERE token_hash = ?', [$s['token_hash']]);
        forget_device_subscription((int) $s['id'], $in);
    }
    send_session_cookie('', time() - 3600);
    setcookie(LEGACY_SESSION_COOKIE, '', ['expires' => time() - 3600, 'path' => cookie_path(), 'secure' => is_https(), 'httponly' => true, 'samesite' => 'Lax']);
    return [];
}

// 乗務員：ログインした後で無線番号を入力・変更する（このログインの記録と、一覧に出す最新の番号の両方を変える）
function update_radio(array $in): array
{
    $s = require_crew();
    $radio = radio_input($in);
    // 乗っている車は1台なので、この人のログイン中の端末すべての番号をそろえる
    q('UPDATE sessions SET radio_no = ? WHERE user_id = ? AND expires_at > ?', [$radio, $s['id'], now()]);
    q('UPDATE users SET radio_no = ?, updated_at = ? WHERE id = ?', [$radio, now(), $s['id']]);
    return session_payload(current_session());
}

/**
 * 新しいパスワードの規則（高齢の方でも作れる程度に、すぐ当てられるものだけを防ぐ）
 * ・半角で8文字以上（72バイトまで）・英字と数字を両方入れる
 * ・乗務員CD・よくある言葉（password など）を含めない
 * ・英字の部分も数字の部分も「同じ文字の繰り返し」か「並び（abc・123・987）」だけのものは使えない（abc12345・aaaa1111 など）
 * 問題があれば理由を返す。なければ null
 */
function password_problem(string $pw, string $code): ?string
{
    if (preg_match('/[^\x21-\x7e]/', $pw)) {
        return 'パスワードは半角の英字・数字（と記号）で入力してください（全角・空白は使えません）';
    }
    if (strlen($pw) < 8 || strlen($pw) > 72) {
        return 'パスワードは8文字以上にしてください';
    }
    if (!preg_match('/[A-Za-z]/', $pw) || !preg_match('/[0-9]/', $pw)) {
        return 'パスワードには英字と数字を両方入れてください（例：tsurumi58）';
    }
    $lower = strtolower($pw);
    if ($code !== '' && strlen($code) >= 3 && str_contains($lower, strtolower($code))) {
        return '乗務員CDを含むパスワードは使えません';
    }
    foreach (['password', 'passw0rd', 'qwerty', 'cablink', 'asdfgh'] as $word) {
        if (str_contains($lower, $word)) {
            return '「' . $word . '」のような、よく使われる言葉を含むパスワードは使えません';
        }
    }
    $simple = static function (string $s): bool {
        if (strlen($s) < 2) {
            return true;
        }
        $up = $down = $same = true;
        for ($i = 1, $n = strlen($s); $i < $n; $i++) {
            $d = ord($s[$i]) - ord($s[$i - 1]);
            $up = $up && $d === 1;
            $down = $down && $d === -1;
            $same = $same && $d === 0;
        }
        return $up || $down || $same;
    };
    $letters = preg_replace('/[^a-z]/', '', $lower);
    $digits = preg_replace('/[^0-9]/', '', $lower);
    if ($simple($letters) && $simple($digits)) {
        return '「abc12345」のような、並びや同じ文字の繰り返しだけのパスワードは使えません';
    }
    return null;
}

function change_password(array $in): array
{
    $s = require_auth(true);
    $current = is_string($in['current'] ?? null) ? $in['current'] : '';
    $next = is_string($in['next'] ?? null) ? $in['next'] : '';
    if (!password_verify($current, $s['password_hash'])) {
        throw new ApiError('現在のパスワードが正しくありません');
    }
    if ($next === $current) {
        throw new ApiError('現在とは異なるパスワードにしてください');
    }
    $problem = password_problem($next, (string) $s['code']);
    if ($problem !== null) {
        throw new ApiError($problem);
    }
    q(
        'UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?',
        [password_hash($next, PASSWORD_DEFAULT), now(), $s['id']]
    );
    // 他の端末のログインは無効にする
    q('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [$s['id'], $s['token_hash']]);
    return session_payload(current_session());
}
