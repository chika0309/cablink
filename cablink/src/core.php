<?php
declare(strict_types=1);

// 共通処理：設定、DB接続、日時、JSON応答
define('APP_ROOT', dirname(__DIR__));
require_once __DIR__ . '/version.php';

$GLOBALS['app_config'] = require APP_ROOT . '/config/config.php';
if (is_file(APP_ROOT . '/config/config.local.php')) {
    $GLOBALS['app_config'] = array_replace_recursive(
        $GLOBALS['app_config'],
        require APP_ROOT . '/config/config.local.php'
    );
}
date_default_timezone_set($GLOBALS['app_config']['timezone']);

class ApiError extends RuntimeException
{
    public function __construct(string $message, public int $status = 400)
    {
        parent::__construct($message);
    }
}

function cfg(string $key): mixed
{
    return $GLOBALS['app_config'][$key] ?? null;
}

function db(): PDO
{
    static $pdo = null;
    if ($pdo !== null) {
        return $pdo;
    }
    $c = cfg('db');
    $options = [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES => false,
    ];
    if ($c['driver'] === 'mysql') {
        $dsn = "mysql:host={$c['host']};port={$c['port']};dbname={$c['name']};charset=utf8mb4";
        $pdo = new PDO($dsn, $c['user'], $c['pass'], $options);
    } else {
        $dir = dirname($c['path']);
        if (!is_dir($dir)) {
            mkdir($dir, 0775, true);
        }
        $pdo = new PDO('sqlite:' . $c['path'], null, null, $options);
        $pdo->exec('PRAGMA foreign_keys = ON');
        $pdo->exec('PRAGMA journal_mode = WAL');
        $pdo->exec('PRAGMA busy_timeout = 5000');
    }
    return $pdo;
}

function q(string $sql, array $params = []): PDOStatement
{
    $stmt = db()->prepare($sql);
    $stmt->execute($params);
    return $stmt;
}

function placeholders(array $values): string
{
    return implode(',', array_fill(0, count($values), '?'));
}

// 日時はDB関数に頼らずPHPで生成する（SQLite/MySQL共通にするため）
function now(string $modify = ''): string
{
    $d = new DateTimeImmutable('now');
    return ($modify === '' ? $d : $d->modify($modify))->format('Y-m-d H:i:s');
}

function setting(string $key, string $default = ''): string
{
    $v = q('SELECT setting_value FROM settings WHERE setting_key = ?', [$key])->fetchColumn();
    return $v === false ? $default : (string) $v;
}

function set_setting(string $key, string $value): void
{
    db()->beginTransaction();
    q('DELETE FROM settings WHERE setting_key = ?', [$key]);
    q('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)', [$key, $value]);
    db()->commit();
}

function str_input(array $src, string $key, int $max, string $label, bool $required = true): string
{
    $v = $src[$key] ?? '';
    if (!is_string($v)) {
        throw new ApiError("{$label}の形式が正しくありません");
    }
    $v = trim($v);
    if ($required && $v === '') {
        throw new ApiError("{$label}を入力してください");
    }
    if (mb_strlen($v) > $max) {
        throw new ApiError("{$label}は{$max}文字以内にしてください");
    }
    return $v;
}

// 管理側の区分：運行管理者とオペレーターは同じ扱い
const STAFF_ROLES = ['admin', 'operator'];
const STAFF_ROLES_SQL = "('admin', 'operator')";

function is_staff(string $role): bool
{
    return in_array($role, STAFF_ROLES, true);
}

function role_label(string $role): string
{
    return ['admin' => '運行管理者', 'operator' => 'オペレーター', 'crew' => '乗務員'][$role] ?? $role;
}

// 無線番号：半角数字のみ、任意入力
function radio_input(array $src): ?string
{
    $v = $src['radio_no'] ?? '';
    if (!is_string($v)) {
        throw new ApiError('無線番号の形式が正しくありません');
    }
    $v = trim($v);
    if ($v === '') {
        return null;
    }
    if (!preg_match('/^[0-9]{1,6}$/', $v)) {
        throw new ApiError('無線番号は半角数字6桁以内で入力してください');
    }
    return $v;
}

// 表示名：乗務員は「氏名 (無線番号) (勤務形態)」、運行管理者は「氏名 (管理者)」、オペレーターは「氏名 (オペ)」
function display_name(string $name, string $role, ?string $radio, ?string $workType): string
{
    if ($role === 'admin') {
        return "{$name} (管理者)";
    }
    if ($role === 'operator') {
        return "{$name} (オペ)";
    }
    return $name . ($radio ? " ({$radio})" : '') . ($workType ? " ({$workType})" : '');
}

// 初回パスワード：数字6桁（スマホの数字キーだけで入力できる）。
// 初回ログイン後すぐに変更させ、5回失敗で15分ロックするので、短くても推測されにくい。
// 同じ数字の並びや連番など、推測しやすいものは避ける。
function generate_password(): string
{
    do {
        $pw = str_pad((string) random_int(0, 999999), 6, '0', STR_PAD_LEFT);
    } while (count(array_unique(str_split($pw))) < 3 || str_contains('01234567890', $pw) || str_contains('09876543210', $pw));
    return $pw;
}

// 期限切れのメッセージ・添付・セッションを削除する
function run_cleanup(): array
{
    $now = now();
    $files = q(
        'SELECT a.stored_name FROM attachments a
         JOIN messages m ON m.id = a.message_id WHERE m.expires_at <= ?',
        [$now]
    )->fetchAll(PDO::FETCH_COLUMN);
    $deleted = q('DELETE FROM messages WHERE expires_at <= ?', [$now])->rowCount();
    foreach ($files as $name) {
        $path = cfg('upload_dir') . '/' . basename($name);
        if (is_file($path)) {
            unlink($path);
        }
    }
    $sessions = q('DELETE FROM sessions WHERE expires_at <= ?', [$now])->rowCount();
    // 定期送信の実行記録も、メッセージと同じ保存期間で消す
    $days = (int) setting('retention_days', '7');
    q('DELETE FROM schedule_runs WHERE run_at <= ?', [now("-{$days} days")]);
    // 削除予定を過ぎた掲示資料を、ごみ箱フォルダへ移す
    $bulletins = function_exists('expire_bulletins') ? expire_bulletins() : 0;
    // 古い操作ログを消す
    if (function_exists('purge_old_audit_logs')) {
        purge_old_audit_logs();
    }
    $oldPush = purge_old_address_subscriptions();
    // 1年より前の日報を消す
    if (!function_exists('purge_old_duties') && is_file(APP_ROOT . '/src/duty.php')) {
        require_once APP_ROOT . '/src/duty.php';
    }
    if (function_exists('purge_old_duties')) {
        purge_old_duties();
    }
    set_setting('last_cleanup_at', $now);
    return ['messages' => $deleted, 'files' => count($files), 'sessions' => $sessions, 'bulletins' => $bulletins, 'old_push' => $oldPush];
}

/**
 * アドレスを変えたあと（設定の「CabLinkのアドレス」があるとき）、以前のアドレスで登録された通知の登録を消す。
 * 新しいアドレスで CabLink を開いた端末は、開くたびに新しいアドレスの印つきで登録し直されるので、
 * 印がない（または以前のアドレスの）まま7日たった登録だけを消す。以前のアドレスの端末に通知が2回届くのを止めるため
 */
function purge_old_address_subscriptions(): int
{
    $canon = (string) setting('canonical_url', '');
    $host = strtolower((string) (parse_url($canon, PHP_URL_HOST) ?? ''));
    $port = parse_url($canon, PHP_URL_PORT);
    if ($host === '') {
        return 0;
    }
    $siteHost = $host . ($port ? ':' . $port : '');
    return q(
        'DELETE FROM push_subscriptions WHERE (site_host IS NULL OR site_host <> ?) AND created_at < ?',
        [$siteHost, now('-7 days')]
    )->rowCount();
}

// cronが動いていない環境の保険：アクセス時に1時間に1回だけ掃除する
function cleanup_if_due(): void
{
    if (setting('last_cleanup_at') < now('-1 hour')) {
        run_cleanup();
    }
}
