<?php
declare(strict_types=1);

// 運行管理者向け：アカウント管理、接続状況、設定

function list_users(): array
{
    require_admin();
    $default = (int) default_office_id();
    $rows = q(
        "SELECT u.id, u.code, u.name, u.role, u.radio_no, u.work_type_id, w.name AS work_type, u.is_active,
                u.must_change_password, u.locked_until, u.last_login_at,
                COALESCE(u.office_id, {$default}) AS office_id, o.name AS office
         FROM users u LEFT JOIN work_types w ON w.id = u.work_type_id
         LEFT JOIN offices o ON o.id = COALESCE(u.office_id, {$default})
         ORDER BY u.role, u.code"
    )->fetchAll();
    $now = now();
    foreach ($rows as &$r) {
        $r['id'] = (int) $r['id'];
        $r['work_type_id'] = $r['work_type_id'] === null ? null : (int) $r['work_type_id'];
        $r['office_id'] = (int) $r['office_id'];
        $r['is_active'] = (int) $r['is_active'] === 1;
        $r['must_change_password'] = (int) $r['must_change_password'] === 1;
        $r['locked'] = $r['locked_until'] !== null && $r['locked_until'] > $now;
    }
    return ['users' => $rows];
}

function account_fields(array $in): array
{
    $role = in_array($in['role'] ?? '', STAFF_ROLES, true) ? $in['role'] : 'crew';
    $workType = $role === 'crew' ? (int) ($in['work_type_id'] ?? 0) : null;
    if ($role === 'crew') {
        $exists = q('SELECT 1 FROM work_types WHERE id = ?', [$workType])->fetchColumn();
        if (!$exists) {
            throw new ApiError('勤務形態を選択してください');
        }
    }
    return [
        'code' => str_input($in, 'code', 30, 'コード'),
        'name' => str_input($in, 'name', 100, '氏名'),
        'role' => $role,
        'work_type_id' => $workType,
        // 所属営業所（乗務員）・ふだんの営業所（運行管理者・オペレーター）。空なら最初の営業所
        'office_id' => office_input($in['office_id'] ?? 0),
    ];
}

function assert_code_free(string $code, int $exceptId = 0): void
{
    $used = q('SELECT 1 FROM users WHERE code = ? AND id <> ?', [$code, $exceptId])->fetchColumn();
    if ($used) {
        throw new ApiError('このコードは既に使われています');
    }
}

function create_user(array $in): array
{
    require_admin();
    $f = account_fields($in);
    assert_code_free($f['code']);
    $password = generate_password();
    $now = now();
    q(
        'INSERT INTO users (code, name, role, work_type_id, office_id, password_hash, must_change_password, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
        [$f['code'], $f['name'], $f['role'], $f['work_type_id'], $f['office_id'], password_hash($password, PASSWORD_DEFAULT), $now, $now]
    );
    return ['id' => (int) db()->lastInsertId(), 'password' => $password];
}

function target_user(array $in): array
{
    $u = q('SELECT * FROM users WHERE id = ?', [(int) ($in['id'] ?? 0)])->fetch();
    if (!$u) {
        throw new ApiError('アカウントが見つかりません', 404);
    }
    return $u;
}

function assert_keeps_an_admin(array $target): void
{
    if (!is_staff($target['role']) || (int) $target['is_active'] !== 1) {
        return;
    }
    $others = q(
        'SELECT COUNT(*) FROM users WHERE role IN ' . STAFF_ROLES_SQL . ' AND is_active = 1 AND id <> ?',
        [$target['id']]
    )->fetchColumn();
    if ((int) $others === 0) {
        throw new ApiError('有効な運行管理者・オペレーターが1人もいなくなる操作はできません');
    }
}

function update_user(array $in): array
{
    $s = require_admin();
    $u = target_user($in);
    $f = account_fields($in);
    assert_code_free($f['code'], (int) $u['id']);
    if ($f['role'] !== $u['role']) {
        if ((int) $u['id'] === (int) $s['id']) {
            throw new ApiError('自分の権限は変更できません');
        }
        if (!is_staff($f['role'])) {
            assert_keeps_an_admin($u);
        }
    }
    db()->beginTransaction();
    q(
        'UPDATE users SET code = ?, name = ?, role = ?, work_type_id = ?, office_id = ?, updated_at = ? WHERE id = ?',
        [$f['code'], $f['name'], $f['role'], $f['work_type_id'], $f['office_id'], now(), $u['id']]
    );
    // 乗務員の所属営業所を変えたら、ログイン中の営業所もそろえる（電話の宛先・見える範囲がすぐ切り替わる）
    if ($f['role'] === 'crew') {
        q('UPDATE sessions SET office_id = ? WHERE user_id = ?', [$f['office_id'], $u['id']]);
    }
    if ($f['role'] !== $u['role']) {
        purge_receipts_for_role((int) $u['id'], $f['role']);
        q('DELETE FROM sessions WHERE user_id = ?', [$u['id']]);
    }
    db()->commit();
    return [];
}

function set_user_active(array $in): array
{
    $s = require_admin();
    $u = target_user($in);
    $active = !empty($in['active']);
    if (!$active) {
        if ((int) $u['id'] === (int) $s['id']) {
            throw new ApiError('自分のアカウントは無効にできません');
        }
        assert_keeps_an_admin($u);
        q('DELETE FROM sessions WHERE user_id = ?', [$u['id']]);
        q('DELETE FROM push_subscriptions WHERE user_id = ?', [$u['id']]);
    }
    q('UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?', [$active ? 1 : 0, now(), $u['id']]);
    return [];
}

function delete_user(array $in): array
{
    $s = require_admin();
    $u = target_user($in);
    if ((int) $u['id'] === (int) $s['id']) {
        throw new ApiError('自分のアカウントは削除できません');
    }
    assert_keeps_an_admin($u);
    q('DELETE FROM thread_pins WHERE user_id = ? OR crew_id = ?', [$u['id'], $u['id']]);
    q('DELETE FROM users WHERE id = ?', [$u['id']]);
    return [];
}

function reset_password(array $in): array
{
    require_admin();
    $u = target_user($in);
    $password = generate_password();
    q(
        'UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0,
                          locked_until = NULL, updated_at = ? WHERE id = ?',
        [password_hash($password, PASSWORD_DEFAULT), now(), $u['id']]
    );
    q('DELETE FROM sessions WHERE user_id = ?', [$u['id']]);
    return ['password' => $password];
}

// 配布用紙の印刷用：選んだアカウントのパスワードをまとめて再発行する（自分は対象外）
function reset_passwords(array $in): array
{
    $s = require_admin();
    $ids = array_values(array_unique(array_filter(array_map('intval', (array) ($in['ids'] ?? [])))));
    $ids = array_values(array_diff($ids, [(int) $s['id']]));
    if (!$ids) {
        throw new ApiError('印刷するアカウントを選択してください（自分のアカウントは選べません）');
    }
    if (count($ids) > IMPORT_MAX_ROWS) {
        throw new ApiError('一度に選べるのは' . IMPORT_MAX_ROWS . '件までです');
    }
    $users = q(
        'SELECT u.id, u.code, u.name, u.role, w.name AS work_type, o.name AS office FROM users u
         LEFT JOIN work_types w ON w.id = u.work_type_id
         LEFT JOIN offices o ON o.id = COALESCE(u.office_id, ' . (int) default_office_id() . ')
         WHERE u.id IN (' . placeholders($ids) . ') ORDER BY u.code',
        $ids
    )->fetchAll();
    $now = now();
    $out = [];
    db()->beginTransaction();
    foreach ($users as $u) {
        $password = generate_password();
        q(
            'UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0,
                              locked_until = NULL, updated_at = ? WHERE id = ?',
            [password_hash($password, PASSWORD_DEFAULT), $now, $u['id']]
        );
        q('DELETE FROM sessions WHERE user_id = ?', [$u['id']]);
        $out[] = [
            'id' => (int) $u['id'], 'code' => $u['code'], 'name' => $u['name'], 'role' => $u['role'],
            'work_type' => is_staff($u['role']) ? '' : (string) $u['work_type'], 'password' => $password,
            'office' => multi_office() ? (string) $u['office'] : '',
        ];
    }
    db()->commit();
    return ['users' => $out];
}

function online_status(): array
{
    $s = require_staff();
    // 営業所だけを見るオペレーター：乗務員はその営業所の人だけ（運行管理者・オペレーターは全員出す）
    $scope = office_scope($s);
    $default = (int) default_office_id();
    $now = now();
    $sessions = [];
    $stmt = q(
        'SELECT user_id, MIN(created_at) AS login_at, MAX(expires_at) AS expires_at, MAX(last_seen_at) AS last_seen_at,
                MAX(radio_no) AS radio_no, COUNT(*) AS n
         FROM sessions WHERE expires_at > ? GROUP BY user_id',
        [$now]
    );
    foreach ($stmt as $row) {
        $sessions[$row['user_id']] = $row;
    }
    // 無線番号は、最後に使われていたログインの番号（トーク一覧と同じ考え方）
    foreach (q('SELECT user_id, radio_no FROM sessions WHERE expires_at > ? AND radio_no IS NOT NULL ORDER BY last_seen_at ASC', [$now]) as $row) {
        if (isset($sessions[$row['user_id']])) {
            $sessions[$row['user_id']]['radio_no'] = $row['radio_no'];
        }
    }
    // 通知を受け取る端末の数。アドレスを変えたあと（設定の「CabLinkのアドレス」があるとき）は、新しいアドレスで登録した端末だけを数え、
    // 以前のアドレスの登録（7日後に自動で消える）は別に数える（新しいアドレスで「通知をオンにする」を押し直したかを確かめられるように）
    $canonHost = function_exists('canonical_url') ? strtolower((string) (parse_url(canonical_url(), PHP_URL_HOST) ?? '')) : '';
    $canonPort = $canonHost !== '' ? parse_url(canonical_url(), PHP_URL_PORT) : null;
    $canonSite = $canonHost . ($canonPort ? ':' . $canonPort : '');
    $devices = [];
    $oldDevices = [];
    foreach (q('SELECT user_id, site_host FROM push_subscriptions') as $row) {
        if ($canonSite === '' || strtolower((string) $row['site_host']) === $canonSite) {
            $devices[$row['user_id']] = ($devices[$row['user_id']] ?? 0) + 1;
        } else {
            $oldDevices[$row['user_id']] = ($oldDevices[$row['user_id']] ?? 0) + 1;
        }
    }
    $viewing = now('-' . cfg('online_seconds') . ' seconds');
    $rows = q(
        "SELECT u.id, u.code, u.name, u.role, w.name AS work_type, u.last_login_at, o.name AS office,
                COALESCE(u.office_id, {$default}) AS office_id
         FROM users u LEFT JOIN work_types w ON w.id = u.work_type_id
         LEFT JOIN offices o ON o.id = COALESCE(u.office_id, {$default})
         WHERE u.is_active = 1 ORDER BY u.role DESC, u.code"
    )->fetchAll();
    $out = [];
    foreach ($rows as $r) {
        if ($scope !== null && $r['role'] === 'crew' && (int) $r['office_id'] !== $scope) {
            continue;
        }
        $sess = $sessions[$r['id']] ?? null;
        $status = 'offline';
        if ($sess !== null) {
            $status = $sess['last_seen_at'] >= $viewing ? 'viewing' : 'logged_in';
        }
        $out[] = [
            'id' => (int) $r['id'],
            'code' => $r['code'],
            'name' => $r['name'],
            'role' => $r['role'],
            'work_type' => $r['work_type'],
            'office' => $r['office'],
            'radio_no' => $r['role'] === 'crew' ? ($sess['radio_no'] ?? null) : null,
            'status' => $status,
            'push_devices' => $devices[$r['id']] ?? 0,
            'push_old_devices' => $oldDevices[$r['id']] ?? 0,
            'sessions' => (int) ($sess['n'] ?? 0),
            'login_at' => $sess['login_at'] ?? null,
            'expires_at' => $sess['expires_at'] ?? null,
            'last_seen_at' => $sess['last_seen_at'] ?? null,
            'last_login_at' => $r['last_login_at'],
        ];
    }
    return ['users' => $out];
}

// ---- CSVでの一括登録 ----
// 列：乗務員CD, 氏名, 区分（乗務員／運行管理者。空欄は乗務員）, 勤務形態
// 1行目が見出しなら列名で読み、なければこの順で読む。Excelで保存したShift_JISとUTF-8の両方に対応。
const IMPORT_MAX_ROWS = 500;

function import_clean(string $v): string
{
    return preg_replace('/^[\s　]+|[\s　]+$/u', '', $v) ?? '';
}

function parse_account_csv(string $raw): array
{
    $raw = preg_replace('/^\xEF\xBB\xBF/', '', $raw) ?? '';
    if (!mb_check_encoding($raw, 'UTF-8')) {
        $raw = mb_convert_encoding($raw, 'UTF-8', 'SJIS-win');
    }
    $fh = fopen('php://temp', 'r+');
    fwrite($fh, $raw);
    rewind($fh);
    $lines = [];
    $lineNo = 0;
    while (($cells = fgetcsv($fh, 0, ',', '"', '')) !== false) {
        $lineNo++;
        $cells = array_map(fn($c) => import_clean((string) $c), $cells);
        if (implode('', $cells) === '') {
            continue;
        }
        $lines[] = [$lineNo, $cells];
    }
    fclose($fh);

    $patterns = [
        'code' => '/^(乗務員CD|乗務員コード|社員番号|社員コード|コード|CD|code|ID)$/iu',
        'name' => '/^(氏名|名前|name)$/iu',
        'role' => '/^(区分|権限|役割|role)$/iu',
        'work' => '/^(勤務形態|勤務|work_?type)$/iu',
        'office' => '/^(営業所|所属営業所|事業所|office)$/iu',
    ];
    $map = ['code' => 0, 'name' => 1, 'role' => 2, 'work' => 3, 'office' => 4];
    if ($lines) {
        $header = [];
        foreach ($lines[0][1] as $i => $cell) {
            foreach ($patterns as $key => $re) {
                if (!isset($header[$key]) && preg_match($re, mb_convert_kana($cell, 'as'))) {
                    $header[$key] = $i;
                }
            }
        }
        if (isset($header['code']) || isset($header['name'])) {
            array_shift($lines);
            $map = $header + ['code' => -1, 'name' => -1, 'role' => -1, 'work' => -1, 'office' => -1];
        }
    }
    $rows = [];
    foreach ($lines as [$lineNo, $cells]) {
        $get = fn($key) => $map[$key] >= 0 ? ($cells[$map[$key]] ?? '') : '';
        $rows[] = [
            'line' => $lineNo,
            'code' => mb_convert_kana($get('code'), 'as'),
            'name' => mb_convert_kana($get('name'), 'KV'),
            'role_text' => $get('role'),
            'work_type' => mb_convert_kana($get('work'), 'asKV'),
            'office' => mb_convert_kana($get('office'), 'asKV'),
        ];
    }
    return $rows;
}

function import_users(array $in): array
{
    require_admin();
    $f = $_FILES['file'] ?? null;
    if (!$f || ($f['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK) {
        throw new ApiError('CSVファイルを選択してください');
    }
    if ($f['size'] > 1024 * 1024) {
        throw new ApiError('CSVファイルは1MBまでです');
    }
    $rows = parse_account_csv((string) file_get_contents($f['tmp_name']));
    if (!$rows) {
        throw new ApiError('CSVに登録する行がありません');
    }
    if (count($rows) > IMPORT_MAX_ROWS) {
        throw new ApiError('一度に登録できるのは' . IMPORT_MAX_ROWS . '件までです');
    }
    $dryRun = !empty($in['dry_run']);
    $types = array_column(q('SELECT id, name FROM work_types ORDER BY sort_order, id')->fetchAll(), 'id', 'name');
    $officeIds = array_column(q('SELECT id, name FROM offices ORDER BY sort_order, id')->fetchAll(), 'id', 'name');
    $defaultOffice = default_office_id();
    $existing = array_flip(q('SELECT code FROM users')->fetchAll(PDO::FETCH_COLUMN));
    $seen = [];

    foreach ($rows as &$r) {
        $errors = [];
        $role = match (true) {
            $r['role_text'] === '' || preg_match('/^(乗務員|crew)$/iu', $r['role_text']) === 1 => 'crew',
            preg_match('/^(運行管理者|管理者|admin)$/iu', $r['role_text']) === 1 => 'admin',
            preg_match('/^(オペレーター|オペレータ|operator)$/iu', $r['role_text']) === 1 => 'operator',
            default => null,
        };
        if ($role === null) {
            $errors[] = '区分は「乗務員」「運行管理者」「オペレーター」のどれかにしてください';
        }
        if ($r['code'] === '') {
            $errors[] = '乗務員CDがありません';
        } elseif (mb_strlen($r['code']) > 30) {
            $errors[] = '乗務員CDは30文字以内にしてください';
        }
        if ($r['name'] === '') {
            $errors[] = '氏名がありません';
        } elseif (mb_strlen($r['name']) > 100) {
            $errors[] = '氏名は100文字以内にしてください';
        }
        $workTypeId = null;
        if ($role === 'crew') {
            if ($r['work_type'] === '') {
                $errors[] = '勤務形態がありません';
            } elseif (!isset($types[$r['work_type']])) {
                $errors[] = "勤務形態「{$r['work_type']}」は登録されていません（" . implode('／', array_keys($types)) . '）';
            } else {
                $workTypeId = (int) $types[$r['work_type']];
            }
        }
        // 営業所：空欄なら最初の営業所
        $officeId = $defaultOffice;
        if ($r['office'] !== '') {
            if (!isset($officeIds[$r['office']])) {
                $errors[] = "営業所「{$r['office']}」は登録されていません（" . implode('／', array_keys($officeIds)) . '）';
            } else {
                $officeId = (int) $officeIds[$r['office']];
            }
        }
        $r['office_id'] = $officeId;
        $r['office'] = (string) array_search($officeId, array_map('intval', $officeIds), true);
        $r['role'] = $role;
        $r['work_type'] = $role !== null && is_staff($role) ? '' : $r['work_type'];
        $r['work_type_id'] = $workTypeId;
        if ($errors) {
            $r['status'] = 'error';
            $r['message'] = implode('。', $errors);
        } elseif (isset($existing[$r['code']])) {
            $r['status'] = 'skip';
            $r['message'] = 'この乗務員CDは登録済みのため、登録しません';
        } elseif (isset($seen[$r['code']])) {
            $r['status'] = 'error';
            $r['message'] = "{$seen[$r['code']]}行目と乗務員CDが重複しています";
        } else {
            $r['status'] = 'ok';
            $r['message'] = '';
            $seen[$r['code']] = $r['line'];
        }
    }
    unset($r);

    if (!$dryRun) {
        $now = now();
        db()->beginTransaction();
        foreach ($rows as &$r) {
            if ($r['status'] !== 'ok') {
                continue;
            }
            $r['password'] = generate_password();
            q(
                'INSERT INTO users (code, name, role, work_type_id, office_id, password_hash, must_change_password, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
                [$r['code'], $r['name'], $r['role'], $r['work_type_id'], $r['office_id'], password_hash($r['password'], PASSWORD_DEFAULT), $now, $now]
            );
            $r['status'] = 'created';
        }
        unset($r);
        db()->commit();
    }

    $out = array_map(fn($r) => [
        'line' => $r['line'], 'code' => $r['code'], 'name' => $r['name'],
        'role' => $r['role'], 'work_type' => $r['work_type'], 'office' => $r['office'],
        'status' => $r['status'], 'message' => $r['message'],
        'password' => $r['password'] ?? null,
    ], $rows);
    $count = fn($s) => count(array_filter($out, fn($r) => $r['status'] === $s));
    return [
        'rows' => $out,
        'counts' => ['ok' => $count('ok'), 'created' => $count('created'), 'skip' => $count('skip'), 'error' => $count('error')],
    ];
}

// 指定した利用者のログインをすべて解除する（その人の全端末）
function force_logout(array $in): array
{
    $s = require_staff();
    $u = target_user($in);
    if ((int) $u['id'] === (int) $s['id']) {
        throw new ApiError('自分は右上の「メニュー」からログアウトしてください');
    }
    $n = q('DELETE FROM sessions WHERE user_id = ?', [$u['id']])->rowCount();
    // ログアウトさせた人には、ログインし直すまで通知も送らない
    $p = q('DELETE FROM push_subscriptions WHERE user_id = ?', [$u['id']])->rowCount();
    return ['sessions' => $n, 'push_devices' => $p];
}

function work_types(): array
{
    $s = require_auth();
    // 人数は、営業所だけを見るオペレーターならその営業所の乗務員だけ数える
    [$sc, $sp] = scope_sql(office_scope($s), 'COALESCE(u.office_id, ' . (int) default_office_id() . ')');
    $rows = q(
        "SELECT w.id, w.name, w.logout_hours, w.restraint_minutes, w.break_alert_minutes, w.sort_order,
           (SELECT COUNT(*) FROM users u WHERE u.work_type_id = w.id AND u.is_active = 1{$sc}) AS crew_count
         FROM work_types w ORDER BY w.sort_order, w.id",
        $sp
    )->fetchAll();
    foreach ($rows as &$r) {
        foreach (['id', 'logout_hours', 'sort_order', 'crew_count'] as $k) {
            $r[$k] = (int) $r[$k];
        }
        $r['restraint_minutes'] = $r['restraint_minutes'] === null ? null : (int) $r['restraint_minutes'];
        $r['break_alert_minutes'] = empty($r['break_alert_minutes']) ? null : (int) $r['break_alert_minutes'];
    }
    return ['work_types' => $rows];
}

function hours_input(array $in, string $key): int
{
    // 0 は「自動ログアウトしない」
    $raw = $in[$key] ?? '';
    if ($raw === '' || $raw === null || !is_numeric($raw)) {
        throw new ApiError('自動ログアウト時間は0〜72時間で指定してください（0は自動ログアウトなし）');
    }
    $h = (int) $raw;
    if ($h < 0 || $h > 72) {
        throw new ApiError('自動ログアウト時間は0〜72時間で指定してください（0は自動ログアウトなし）');
    }
    return $h;
}

function save_work_type(array $in): array
{
    require_admin();
    $id = (int) ($in['id'] ?? 0);
    $name = str_input($in, 'name', 50, '勤務形態名');
    $hours = hours_input($in, 'logout_hours');
    // 最大拘束時間（日報の帰庫期限＝出庫時刻＋これ）。時間で入れる（0.5時間刻み）。空欄は既定（13時間）
    $restraint = null;
    $rawR = trim((string) ($in['restraint_hours'] ?? ''));
    if ($rawR !== '') {
        if (!is_numeric($rawR) || (float) $rawR < 1 || (float) $rawR > 30) {
            throw new ApiError('最大拘束時間は1〜30時間で指定してください');
        }
        $restraint = (int) round((float) $rawR * 2) * 30;
    }
    // 休憩の通知（出庫または前の休憩から、この時間たったら休憩をすすめる）。時間で入れる（0.5時間刻み）。空欄・0は通知しない
    $breakAlert = null;
    $rawB = trim((string) ($in['break_alert_hours'] ?? ''));
    if ($rawB !== '' && (float) $rawB != 0) {
        if (!is_numeric($rawB) || (float) $rawB < 0.5 || (float) $rawB > 12) {
            throw new ApiError('休憩の通知は0.5〜12時間で指定してください（空欄・0は通知しない）');
        }
        $breakAlert = (int) round((float) $rawB * 2) * 30;
    }
    $dup = q('SELECT 1 FROM work_types WHERE name = ? AND id <> ?', [$name, $id])->fetchColumn();
    if ($dup) {
        throw new ApiError('同じ名前の勤務形態があります');
    }
    if ($id > 0) {
        if (array_key_exists('restraint_hours', $in)) {
            q('UPDATE work_types SET name = ?, logout_hours = ?, restraint_minutes = ? WHERE id = ?', [$name, $hours, $restraint, $id]);
            if (array_key_exists('break_alert_hours', $in)) {
                q('UPDATE work_types SET break_alert_minutes = ? WHERE id = ?', [$breakAlert, $id]);
            }
        } else {
            q('UPDATE work_types SET name = ?, logout_hours = ? WHERE id = ?', [$name, $hours, $id]);
        }
    } else {
        $sort = (int) q('SELECT COALESCE(MAX(sort_order), 0) + 1 FROM work_types')->fetchColumn();
        q('INSERT INTO work_types (name, logout_hours, restraint_minutes, break_alert_minutes, sort_order) VALUES (?, ?, ?, ?, ?)', [$name, $hours, $restraint, $breakAlert, $sort]);
    }
    return [];
}

function delete_work_type(array $in): array
{
    require_admin();
    $id = (int) ($in['id'] ?? 0);
    $used = q('SELECT COUNT(*) FROM users WHERE work_type_id = ?', [$id])->fetchColumn();
    if ((int) $used > 0) {
        throw new ApiError('この勤務形態に所属する乗務員がいるため削除できません');
    }
    q('DELETE FROM work_types WHERE id = ?', [$id]);
    return [];
}

function get_settings(): array
{
    require_admin();
    $quick = ['crew' => [], 'admin' => []];
    foreach (q("SELECT audience, body FROM quick_messages WHERE audience IN ('crew', 'admin') ORDER BY sort_order, id") as $row) {
        $quick[$row['audience']][] = $row['body'];
    }
    return [
        'retention_days' => (int) setting('retention_days', '7'),
        'admin_logout_hours' => (int) setting('admin_logout_hours', '14'),
        'quick_messages' => $quick,
        'call_contacts' => call_contacts(),
        'call_contact_colors' => CALL_CONTACT_COLORS,
        'call_contacts_max' => CALL_CONTACTS_MAX,
        'nippou_enabled' => setting('nippou_enabled', '0') === '1',
        'trip_options' => function_exists('trip_options') ? trip_options() : null,
        'nippou_defs' => function_exists('nippou_defs') ? nippou_defs() : null,
        'closing_days' => function_exists('duty_closing_days') ? duty_closing_days() : null,
    ];
}

// 定型文：1行に1つ。保存すると対象の一覧をまるごと置き換える。
function save_quick_messages(array $in): array
{
    require_admin();
    $audience = ($in['audience'] ?? '') === 'admin' ? 'admin' : 'crew';
    $lines = is_array($in['lines'] ?? null) ? $in['lines'] : [];
    $bodies = [];
    foreach ($lines as $line) {
        $line = trim((string) $line);
        if ($line === '') {
            continue;
        }
        if (mb_strlen($line) > 40) {
            throw new ApiError("定型文は1つ40文字以内にしてください：{$line}");
        }
        $bodies[] = $line;
    }
    if (count($bodies) > 20) {
        throw new ApiError('定型文は20個までです');
    }
    db()->beginTransaction();
    q('DELETE FROM quick_messages WHERE audience = ?', [$audience]);
    foreach ($bodies as $i => $body) {
        q('INSERT INTO quick_messages (audience, body, sort_order) VALUES (?, ?, ?)', [$audience, $body, $i + 1]);
    }
    db()->commit();
    return [];
}

// ---- 乗務員の「電話する」の宛先（運行管理者が設定） ----
// ボタンの名前・ボタンの色・電話番号の組を CALL_CONTACTS_MAX 件まで。設定（settings）に JSON で持つ
const CALL_CONTACTS_MAX = 5;
const CALL_CONTACT_COLORS = ['#1d5a85', '#1a7f4b', '#b3261e', '#c26a00', '#6b3fa0', '#17666b', '#4a5560'];

function call_contacts(): array
{
    $list = json_decode((string) setting('call_contacts', '[]'), true);
    return is_array($list) ? array_values($list) : [];
}

function save_call_contacts(array $in): array
{
    require_admin();
    $rows = is_array($in['contacts'] ?? null) ? $in['contacts'] : [];
    $out = [];
    foreach ($rows as $i => $r) {
        $label = trim(preg_replace('/\s+/u', ' ', (string) ($r['label'] ?? '')) ?? '');
        $tel = preg_replace('/[^\d+]/', '', mb_convert_kana((string) ($r['tel'] ?? ''), 'n')) ?? '';
        if ($label === '' && $tel === '') {
            continue; // 空の行は無視
        }
        $n = $i + 1;
        if ($label === '') {
            throw new ApiError("{$n}行目：ボタンの名前を入力してください");
        }
        if (mb_strlen($label) > 20) {
            throw new ApiError("{$n}行目：ボタンの名前は20文字以内にしてください");
        }
        if (!preg_match('/^\+?\d{3,15}$/', $tel)) {
            throw new ApiError("{$n}行目：電話番号は数字で入力してください（3〜15桁。ハイフンは不要）");
        }
        $color = (string) ($r['color'] ?? '');
        if (!in_array($color, CALL_CONTACT_COLORS, true)) {
            $color = CALL_CONTACT_COLORS[0];
        }
        // どの営業所の乗務員に出すか（0＝全営業所）
        $office = (int) ($r['office_id'] ?? 0);
        if ($office !== 0 && !office_exists($office)) {
            $office = 0;
        }
        $out[] = ['label' => $label, 'tel' => $tel, 'color' => $color, 'office_id' => $office];
    }
    if (count($out) > CALL_CONTACTS_MAX) {
        throw new ApiError('電話の宛先は' . CALL_CONTACTS_MAX . '件までです');
    }
    set_setting('call_contacts', json_encode($out, JSON_UNESCAPED_UNICODE));
    return ['contacts' => $out];
}

function save_settings(array $in): array
{
    require_admin();
    $days = (int) ($in['retention_days'] ?? 0);
    if ($days < 1 || $days > 365) {
        throw new ApiError('保存期間は1〜365日で指定してください');
    }
    set_setting('retention_days', (string) $days);
    set_setting('admin_logout_hours', (string) hours_input($in, 'admin_logout_hours'));
    return [];
}
