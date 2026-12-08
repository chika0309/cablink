<?php
declare(strict_types=1);

// プッシュ通知（Web Push）。
// 通知には送った人と本文を暗号化（RFC 8291 aes128gcm）して入れる。本文入りの通知は急ぎとして扱われやすく、
// 端末側でサーバーへ問い合わせなくても表示できる（Android の Chrome は、本文なしの通知を裏では後回しにすることがある）。
// 暗号化できないとき・本文を渡さなかったときは空の通知を送り、端末側のサービスワーカーが notify_summary を取得して表示する。

function b64url(string $data): string
{
    return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
}

function b64url_decode(string $data): string
{
    return (string) base64_decode(strtr($data, '-_', '+/') . str_repeat('=', (4 - strlen($data) % 4) % 4), true);
}

// 端末の公開鍵（非圧縮の点 65バイト）を OpenSSL の鍵にする
function ec_public_key_from_raw(string $point)
{
    if (strlen($point) !== 65 || $point[0] !== "\x04") {
        return false;
    }
    $der = hex2bin('3059301306072a8648ce3d020106082a8648ce3d030107034200') . $point;
    $pem = "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PUBLIC KEY-----\n";
    return openssl_pkey_get_public($pem);
}

/**
 * 通知の中身を暗号化する（RFC 8291 / RFC 8188 aes128gcm）。できないときは null。
 * $p256dh・$auth は端末が登録した鍵（base64url）
 */
function push_encrypt(string $payload, string $p256dh, string $auth): ?string
{
    $uaPublic = b64url_decode($p256dh);
    $authSecret = b64url_decode($auth);
    if (strlen($uaPublic) !== 65 || strlen($authSecret) < 16 || !function_exists('openssl_pkey_derive')) {
        return null;
    }
    $asKey = openssl_pkey_new(['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC] + openssl_config_args());
    if ($asKey === false) {
        return null;
    }
    return push_encrypt_with($payload, $uaPublic, $authSecret, $asKey, random_bytes(16));
}

// 暗号化の本体（鍵と salt を外から渡せるようにして、RFC 8291 の例で確かめられるようにしてある）
function push_encrypt_with(string $payload, string $uaPublic, string $authSecret, $asKey, string $salt): ?string
{
    $uaKey = ec_public_key_from_raw($uaPublic);
    if ($uaKey === false) {
        return null;
    }
    $d = openssl_pkey_get_details($asKey)['ec'];
    $asPublic = "\x04" . str_pad($d['x'], 32, "\0", STR_PAD_LEFT) . str_pad($d['y'], 32, "\0", STR_PAD_LEFT);
    $shared = openssl_pkey_derive($uaKey, $asKey, 32);
    if ($shared === false || strlen($shared) !== 32) {
        return null;
    }
    $ikm = hash_hkdf('sha256', $shared, 32, "WebPush: info\0" . $uaPublic . $asPublic, $authSecret);
    $cek = hash_hkdf('sha256', $ikm, 16, "Content-Encoding: aes128gcm\0", $salt);
    $nonce = hash_hkdf('sha256', $ikm, 12, "Content-Encoding: nonce\0", $salt);
    // 最後の（1つだけの）レコードなので、区切りの 0x02 を付ける
    $cipher = openssl_encrypt($payload . "\x02", 'aes-128-gcm', $cek, OPENSSL_RAW_DATA, $nonce, $tag);
    if ($cipher === false) {
        return null;
    }
    return $salt . pack('N', 4096) . chr(65) . $asPublic . $cipher . $tag;
}

/** 通知に入れる中身（送った人・本文）。端末側の表示に合わせて短くする */
function push_payload(string $title, string $body): string
{
    return (string) json_encode([
        'title' => mb_strimwidth($title, 0, 60, '…'),
        'body' => mb_strimwidth($body, 0, 160, '…'),
    ], JSON_UNESCAPED_UNICODE);
}

function push_host_allowed(string $host): bool
{
    foreach (['.googleapis.com', '.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'] as $suffix) {
        if (str_ends_with($host, $suffix)) {
            return true;
        }
    }
    return false;
}

function openssl_config_args(): array
{
    if (getenv('OPENSSL_CONF')) {
        return [];
    }
    $candidate = dirname(PHP_BINARY) . '/extras/ssl/openssl.cnf';
    return is_file($candidate) ? ['config' => $candidate] : [];
}

// VAPIDの鍵。初回に作成し storage/vapid.json に保存する。
function vapid_keys(): array
{
    static $keys = null;
    if ($keys !== null) {
        return $keys;
    }
    $file = cfg('storage_dir') . '/vapid.json';
    if (!is_file($file)) {
        $args = ['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC] + openssl_config_args();
        $key = openssl_pkey_new($args);
        if ($key === false || !openssl_pkey_export($key, $pem, null, openssl_config_args())) {
            throw new RuntimeException('通知用の鍵を作成できません: ' . openssl_error_string());
        }
        $d = openssl_pkey_get_details($key)['ec'];
        $public = "\x04" . str_pad($d['x'], 32, "\0", STR_PAD_LEFT) . str_pad($d['y'], 32, "\0", STR_PAD_LEFT);
        $fh = @fopen($file, 'x');
        if ($fh !== false) {
            fwrite($fh, json_encode(['public' => b64url($public), 'private_pem' => $pem]));
            fclose($fh);
            @chmod($file, 0600);
        }
    }
    $keys = json_decode((string) file_get_contents($file), true);
    return $keys;
}

// ES256署名（DER形式）を JWT用の r||s 64バイトに変換する
function der_to_raw_signature(string $der): string
{
    $pos = 2;
    if (ord($der[1]) & 0x80) {
        $pos += ord($der[1]) & 0x7f;
    }
    $raw = '';
    for ($i = 0; $i < 2; $i++) {
        $pos++;
        $len = ord($der[$pos]);
        $pos++;
        $part = ltrim(substr($der, $pos, $len), "\0");
        $pos += $len;
        $raw .= str_pad($part, 32, "\0", STR_PAD_LEFT);
    }
    return $raw;
}

function push_subject(): string
{
    $s = (string) cfg('push_subject');
    if ($s !== '') {
        return $s;
    }
    // 画面からの操作（Web）では、開いているサイトのアドレスを使い、cron 用に覚えておく
    $host = strtolower((string) ($_SERVER['HTTP_HOST'] ?? ''));
    if ($host !== '' && preg_match('/^[a-z0-9.-]+(:\d+)?$/', $host)) {
        $url = 'https://' . $host . (function_exists('cookie_path') ? cookie_path() : '/');
        if (function_exists('setting') && setting('push_subject_url') !== $url) {
            set_setting('push_subject_url', $url);
        }
        return $url;
    }
    // cron（定期送信）など Web ではないとき：覚えておいたアドレスを使う。
    // 以前は https://localhost/ になり、Apple（iPhone）に「BadJwtToken」で断られていた
    $saved = function_exists('setting') ? (string) setting('push_subject_url') : '';
    return $saved !== '' ? $saved : 'https://localhost/';
}

function vapid_jwt(string $audience): string
{
    $keys = vapid_keys();
    $header = b64url(json_encode(['typ' => 'JWT', 'alg' => 'ES256']));
    $claims = b64url(json_encode(['aud' => $audience, 'exp' => time() + 12 * 3600, 'sub' => push_subject()]));
    $input = "{$header}.{$claims}";
    if (!openssl_sign($input, $der, $keys['private_pem'], OPENSSL_ALGO_SHA256)) {
        throw new RuntimeException('通知の署名に失敗しました');
    }
    return $input . '.' . b64url(der_to_raw_signature($der));
}

/** 通知を送る相手を積む。$payload（push_payload() の結果）を渡すと、暗号化して通知に入れる */
function push_queue(array $userIds, ?string $payload = null): void
{
    $GLOBALS['push_queue'] = array_merge($GLOBALS['push_queue'] ?? [], array_map('intval', $userIds));
    foreach ($userIds as $uid) {
        // 同じ相手に1回の処理で何通も届くときは、最後のものを入れる
        $GLOBALS['push_payloads'][(int) $uid] = $payload;
    }
}

function push_pending(): bool
{
    return !empty($GLOBALS['push_queue']);
}

function push_log(string $line): void
{
    $file = cfg('storage_dir') . '/push.log';
    if (is_file($file) && filesize($file) > 1024 * 1024) {
        rename($file, $file . '.1');
    }
    file_put_contents($file, now() . ' ' . $line . "\n", FILE_APPEND);
}

function push_flush(): void
{
    $ids = array_values(array_unique($GLOBALS['push_queue'] ?? []));
    $payloads = $GLOBALS['push_payloads'] ?? [];
    $GLOBALS['push_queue'] = [];
    $GLOBALS['push_payloads'] = [];
    if (!$ids) {
        return;
    }
    // その端末のログインが続いている登録だけに送る（ログアウト・自動ログアウトした端末には送らない）。
    // 結び付けのない古い登録（session_hash が NULL）は、これまでどおり送る
    $subs = q(
        'SELECT s.id, s.user_id, s.endpoint, s.p256dh, s.auth FROM push_subscriptions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN sessions se ON se.token_hash = s.session_hash AND se.expires_at > ?
         WHERE u.is_active = 1 AND s.user_id IN (' . placeholders($ids) . ')
           AND (s.session_hash IS NULL OR se.token_hash IS NOT NULL)',
        array_merge([now()], $ids)
    )->fetchAll();
    if (!$subs) {
        return;
    }
    if (getenv('CREW_PUSH_DRY')) {
        foreach ($subs as $s) {
            push_log('DRY ' . $s['endpoint']);
        }
        return;
    }
    $public = vapid_keys()['public'];
    $jwts = [];
    $mh = curl_multi_init();
    $handles = [];
    foreach ($subs as $s) {
        $p = parse_url($s['endpoint']);
        $aud = $p['scheme'] . '://' . $p['host'];
        $jwts[$aud] ??= vapid_jwt($aud);
        // 本文を暗号化して入れる（できなければ空の通知）
        $payload = $payloads[(int) $s['user_id']] ?? null;
        $encrypted = null;
        if ($payload !== null && $s['p256dh'] !== '' && $s['auth'] !== '') {
            try {
                $encrypted = push_encrypt($payload, (string) $s['p256dh'], (string) $s['auth']);
            } catch (Throwable $e) {
                $encrypted = null;
            }
        }
        $headers = [
            'TTL: 86400',
            'Urgency: high',
            "Authorization: vapid t={$jwts[$aud]}, k={$public}",
        ];
        if ($encrypted !== null) {
            $headers[] = 'Content-Encoding: aes128gcm';
            $headers[] = 'Content-Type: application/octet-stream';
            $headers[] = 'Content-Length: ' . strlen($encrypted);
        } else {
            $headers[] = 'Content-Length: 0';
        }
        $ch = curl_init($s['endpoint']);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $encrypted ?? '',
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 10,
            CURLOPT_HTTPHEADER => $headers,
        ]);
        curl_multi_add_handle($mh, $ch);
        $handles[] = [$ch, $s];
    }
    do {
        $status = curl_multi_exec($mh, $running);
        if ($running) {
            curl_multi_select($mh, 1.0);
        }
    } while ($running && $status === CURLM_OK);

    foreach ($handles as [$ch, $s]) {
        $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        if ($code >= 200 && $code < 300) {
            q('UPDATE push_subscriptions SET last_success_at = ? WHERE id = ?', [now(), $s['id']]);
        } elseif ($code === 404 || $code === 410) {
            q('DELETE FROM push_subscriptions WHERE id = ?', [$s['id']]);
        } else {
            push_log("NG {$code} " . parse_url($s['endpoint'], PHP_URL_HOST) . ' ' . substr((string) curl_multi_getcontent($ch), 0, 200) . ' ' . curl_error($ch));
        }
        curl_multi_remove_handle($mh, $ch);
        curl_close($ch);
    }
    curl_multi_close($mh);
}

function push_subscribe(array $in): array
{
    $s = require_auth();
    $endpoint = is_string($in['endpoint'] ?? null) ? $in['endpoint'] : '';
    $p = parse_url($endpoint);
    if (!$p || ($p['scheme'] ?? '') !== 'https' || !push_host_allowed(strtolower($p['host'] ?? '')) || strlen($endpoint) > 1000) {
        throw new ApiError('この端末の通知サービスには対応していません');
    }
    $keys = is_array($in['keys'] ?? null) ? $in['keys'] : [];
    $hash = hash('sha256', $endpoint);
    // 端末ID：ブラウザごとに作る識別子。同じ端末で登録し直したときに古い登録を消すのに使う。
    $device = is_string($in['device_id'] ?? null) && preg_match('/^[A-Za-z0-9-]{8,64}$/', $in['device_id']) ? $in['device_id'] : null;
    db()->beginTransaction();
    q('DELETE FROM push_subscriptions WHERE endpoint_hash = ?', [$hash]);
    if ($device !== null) {
        q('DELETE FROM push_subscriptions WHERE device_id = ?', [$device]);
    }
    $siteHost = strtolower(substr(preg_replace('/[^A-Za-z0-9.:-]/', '', (string) ($_SERVER['HTTP_HOST'] ?? '')), 0, 255)) ?: null;
    q(
        'INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth, created_at, device_id, site_host, session_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [$s['id'], $endpoint, $hash, substr((string) ($keys['p256dh'] ?? ''), 0, 200), substr((string) ($keys['auth'] ?? ''), 0, 100), now(), $device, $siteHost, $s['token_hash'] ?? null]
    );
    db()->commit();
    return [];
}

function push_unsubscribe(array $in): array
{
    $s = require_auth(true);
    $endpoint = is_string($in['endpoint'] ?? null) ? $in['endpoint'] : '';
    q('DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND user_id = ?', [hash('sha256', $endpoint), $s['id']]);
    return [];
}

// ログアウトした端末の通知登録を消す（その端末にはログインし直すまで通知しない）
function forget_device_subscription(int $userId, array $in): void
{
    $endpoint = is_string($in['endpoint'] ?? null) ? $in['endpoint'] : '';
    $device = is_string($in['device_id'] ?? null) ? $in['device_id'] : '';
    if ($endpoint !== '') {
        q('DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND user_id = ?', [hash('sha256', $endpoint), $userId]);
    }
    if ($device !== '') {
        q('DELETE FROM push_subscriptions WHERE device_id = ? AND user_id = ?', [$device, $userId]);
    }
}

// 運行ナビなど同じサイトの画面が、新着の有無を確かめるための要約（ログインしていなくてもエラーにしない）
function unread_summary(): array
{
    $s = current_session();
    if ($s === null || (int) $s['must_change_password'] === 1) {
        return ['logged_in' => false];
    }
    $now = now();
    // 営業所だけを見るオペレーターは、その営業所の乗務員からのメッセージだけ（運行ナビのお知らせもこれで絞られる）
    [$mc, $mp] = function_exists('scope_msg_sql') ? scope_msg_sql($s) : ['', []];
    $filter = ' AND r.deleted_at IS NULL AND m.retracted_at IS NULL' . role_filter($s['role']) . $mc;
    $count = (int) q(
        'SELECT COUNT(*) FROM message_recipients r JOIN messages m ON m.id = r.message_id
         WHERE r.user_id = ? AND r.read_at IS NULL AND m.expires_at > ?' . $filter,
        array_merge([$s['id'], $now], $mp)
    )->fetchColumn();
    $latest = null;
    if ($count > 0) {
        $m = q(
            'SELECT m.id, m.sender_name, m.sender_role, m.body, m.created_at,
               (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) AS files
             FROM message_recipients r JOIN messages m ON m.id = r.message_id
             WHERE r.user_id = ? AND r.read_at IS NULL AND m.expires_at > ?' . $filter . '
             ORDER BY m.id DESC LIMIT 1',
            array_merge([$s['id'], $now], $mp)
        )->fetch();
        if ($m) {
            $latest = [
                'id' => (int) $m['id'],
                'from' => is_staff($m['sender_role']) ? role_label($m['sender_role']) . '・' . $m['sender_name'] : $m['sender_name'],
                'body' => $m['body'] !== '' ? mb_strimwidth($m['body'], 0, 80, '…') : ((int) $m['files'] > 0 ? '（添付ファイル）' : ''),
                'created_at' => $m['created_at'],
            ];
        }
    }
    // 既読・未読にかかわらず、自分あてのいちばん新しいメッセージの番号。
    // 運行ナビが「この端末では読み終えた」ことを、ほかの端末のお知らせを閉じる合図に使う
    $latestId = (int) q(
        'SELECT COALESCE(MAX(m.id), 0) FROM message_recipients r JOIN messages m ON m.id = r.message_id
         WHERE r.user_id = ? AND m.expires_at > ?' . $filter,
        array_merge([$s['id'], $now], $mp)
    )->fetchColumn();
    return ['logged_in' => true, 'name' => $s['name'], 'role' => $s['role'], 'count' => $count, 'latest' => $latest, 'latest_id' => $latestId];
}

// テスト通知：自分の端末すべてに通知を送る
function push_test(): array
{
    $s = require_auth();
    $n = (int) q('SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ?', [$s['id']])->fetchColumn();
    if ($n === 0) {
        throw new ApiError('この利用者の通知の登録がありません。先に「通知をオンにする」を押してください。');
    }
    set_setting('push_test_' . $s['id'], now());
    push_queue([(int) $s['id']], push_payload(APP_NAME, 'テスト通知です。この端末に通知が届いています。'));
    return ['devices' => $n];
}

// 通知に表示する内容（サービスワーカーが受信時に取得する）
function notify_summary(): array
{
    $s = require_auth();
    $now = now();
    $testKey = 'push_test_' . $s['id'];
    if (setting($testKey) !== '' && setting($testKey) > now('-5 minutes')) {
        q('DELETE FROM settings WHERE setting_key = ?', [$testKey]);
        return ['count' => 0, 'title' => APP_NAME, 'body' => 'テスト通知です。この端末に通知が届いています。'];
    }
    [$mc, $mp] = function_exists('scope_msg_sql') ? scope_msg_sql($s) : ['', []];
    $count = (int) q(
        'SELECT COUNT(*) FROM message_recipients r JOIN messages m ON m.id = r.message_id
         WHERE r.user_id = ? AND r.read_at IS NULL AND m.expires_at > ?' . role_filter($s['role']) . $mc,
        array_merge([$s['id'], $now], $mp)
    )->fetchColumn();
    $m = q(
        'SELECT m.sender_name, m.sender_role, m.body,
           (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) AS files
         FROM message_recipients r JOIN messages m ON m.id = r.message_id
         WHERE r.user_id = ? AND r.read_at IS NULL AND r.deleted_at IS NULL AND m.retracted_at IS NULL
           AND m.expires_at > ?' . role_filter($s['role']) . $mc . '
         ORDER BY m.id DESC LIMIT 1',
        array_merge([$s['id'], $now], $mp)
    )->fetch();
    if (!$m) {
        return ['count' => 0, 'title' => APP_NAME, 'body' => '新着メッセージがあります'];
    }
    $from = is_staff($m['sender_role']) ? role_label($m['sender_role']) . '・' . $m['sender_name'] : $m['sender_name'];
    $body = $m['body'] !== '' ? mb_strimwidth($m['body'], 0, 120, '…') : '（添付ファイル）';
    if ($count > 1) {
        $body .= "\n（未読 {$count}件）";
    }
    return ['count' => $count, 'title' => $from, 'body' => $body];
}
