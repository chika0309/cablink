<?php
declare(strict_types=1);

// メッセージ：送信、一覧、既読、添付
const TIMELINE_LIMIT = 300;

function validated_uploads(): array
{
    if (empty($_FILES['files'])) {
        return [];
    }
    $f = $_FILES['files'];
    $names = (array) $f['name'];
    $list = [];
    foreach ($names as $i => $name) {
        $error = ((array) $f['error'])[$i];
        if ($error === UPLOAD_ERR_NO_FILE) {
            continue;
        }
        if ($error === UPLOAD_ERR_INI_SIZE || $error === UPLOAD_ERR_FORM_SIZE) {
            throw new ApiError('ファイルサイズが大きすぎます');
        }
        if ($error !== UPLOAD_ERR_OK) {
            throw new ApiError('ファイルのアップロードに失敗しました');
        }
        $tmp = ((array) $f['tmp_name'])[$i];
        $size = (int) ((array) $f['size'])[$i];
        $name = mb_substr(basename(str_replace('\\', '/', (string) $name)), -200);
        $ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
        $mime = cfg('allowed_extensions')[$ext] ?? null;
        if ($mime === null) {
            throw new ApiError("送信できないファイル形式です：{$name}");
        }
        if ($size > (int) cfg('max_file_mb') * 1024 * 1024) {
            throw new ApiError("1ファイル" . cfg('max_file_mb') . "MBまでです：{$name}");
        }
        $list[] = ['tmp' => $tmp, 'name' => $name, 'ext' => $ext, 'mime' => $mime, 'size' => $size];
    }
    if (count($list) > (int) cfg('max_files')) {
        throw new ApiError('添付は' . cfg('max_files') . 'ファイルまでです');
    }
    return $list;
}

function create_message(
    array $sender,
    string $targetType,
    ?int $targetUserId,
    string $targetLabel,
    array $recipientIds,
    string $body,
    array $uploads,
    bool $isQuick = false,
    ?array $notifyIds = null
): int {
    if ($body === '' && !$uploads) {
        throw new ApiError('本文を入力するか、ファイルを添付してください');
    }
    if (!$recipientIds) {
        throw new ApiError('送信先に該当する相手がいません');
    }
    $dir = cfg('upload_dir');
    if (!is_dir($dir)) {
        mkdir($dir, 0775, true);
    }
    $now = now();
    $days = (int) setting('retention_days', '7');
    $moved = [];
    db()->beginTransaction();
    try {
        q(
            'INSERT INTO messages (sender_id, sender_name, sender_role, target_type, target_user_id,
                                   target_label, body, created_at, expires_at, is_quick)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [$sender['id'], sender_label($sender), $sender['role'], $targetType, $targetUserId,
             $targetLabel, $body, $now, now("+{$days} days"), $isQuick ? 1 : 0]
        );
        $id = (int) db()->lastInsertId();
        $stmt = db()->prepare('INSERT INTO message_recipients (message_id, user_id) VALUES (?, ?)');
        foreach ($recipientIds as $uid) {
            $stmt->execute([$id, $uid]);
        }
        foreach ($uploads as $u) {
            $stored = bin2hex(random_bytes(16)) . '.' . $u['ext'];
            $path = $dir . '/' . $stored;
            if (!move_uploaded_file($u['tmp'], $path)) {
                throw new ApiError('ファイルの保存に失敗しました', 500);
            }
            $moved[] = $path;
            q(
                'INSERT INTO attachments (message_id, original_name, stored_name, mime, size_bytes, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)',
                [$id, $u['name'], $stored, $u['mime'], $u['size'], $now]
            );
        }
        db()->commit();
        // 通知には送った人と本文を入れる（端末で暗号を解いて、そのまま表示する）
        $from = is_staff($sender['role']) ? role_label($sender['role']) . '・' . sender_label($sender) : sender_label($sender);
        push_queue($notifyIds ?? $recipientIds, push_payload($from, $body !== '' ? $body : '（添付ファイル）'));
        return $id;
    } catch (Throwable $e) {
        db()->rollBack();
        foreach ($moved as $path) {
            unlink($path);
        }
        throw $e;
    }
}

function body_input(array $in): string
{
    return str_input($in, 'body', (int) cfg('max_body'), '本文', false);
}

// 乗務員の「今の」無線番号：有効なログインに入力されている番号（いくつかあれば最後に使われていたもの）。
// 車両を乗り換えると番号が変わるため、ログアウトした前の日のログインの番号は使わない（ログイン中に番号が無ければ NULL＝未入力）。
// 無線番号を入れてログインしたとき・変更したときは、その人のログイン中の端末すべてに同じ番号を入れる（車は1台なので）。
// 使うときは、プレースホルダ（現在時刻）を1つ渡す。
const CURRENT_RADIO_SQL = '(SELECT s.radio_no FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ? AND s.radio_no IS NOT NULL
    ORDER BY s.last_seen_at DESC LIMIT 1)';

// 受信の種類を区分で限定する：乗務員は管理者宛てを受け取らず、管理者は管理者宛てだけを受け取る。
// 区分を変更した利用者に、変更前の区分で受け取ったメッセージを見せないための条件。
function role_filter(string $role): string
{
    return is_staff($role) ? " AND m.target_type = 'admins'" : " AND m.target_type <> 'admins'";
}

// 区分を変更したとき、変更前の区分で受け取ったメッセージの受信記録を消す
function purge_receipts_for_role(int $userId, string $newRole): void
{
    $cond = is_staff($newRole) ? "target_type <> 'admins'" : "target_type = 'admins'";
    q("DELETE FROM message_recipients WHERE user_id = ? AND message_id IN (SELECT id FROM messages WHERE {$cond})", [$userId]);
}

// 送信者名の記録：乗務員はその時点の無線番号も残す
function sender_label(array $s): string
{
    return $s['role'] === 'crew' && !empty($s['radio_no']) ? "{$s['name']} ({$s['radio_no']})" : $s['name'];
}

// 乗務員が選べる送信先。宛先は運行管理者・オペレーターに限るので、乗務員同士の送信はできない。
const CREW_SEND_TARGETS = [
    'default' => ['label' => '運行管理者グループ', 'roles' => STAFF_ROLES],
    'admin' => ['label' => '運行管理者', 'roles' => ['admin']],
    'operator' => ['label' => 'オペレーター', 'roles' => ['operator']],
];

function active_staff_ids(array $roles): array
{
    return array_map('intval', q(
        'SELECT id FROM users WHERE role IN (' . placeholders($roles) . ') AND is_active = 1',
        $roles
    )->fetchAll(PDO::FETCH_COLUMN));
}

// 乗務員からのメッセージを受け取る運行管理者・オペレーターを、乗務員の営業所で絞る。
// オペレーターの見える範囲が「自分の営業所だけ」のときは、その営業所を担当している（最後のログインで選んだ。
// まだなら、ふだんの営業所）オペレーターだけに届ける。運行管理者には、いつも届ける
function staff_ids_for_crew_office(array $staffIds, ?int $crewOfficeId): array
{
    if (!$staffIds || !function_exists('operator_scope_setting') || operator_scope_setting() !== 'office' || $crewOfficeId === null) {
        return $staffIds;
    }
    $default = default_office_id();
    $rows = q('SELECT id, role, office_id, current_office_id FROM users WHERE id IN (' . placeholders($staffIds) . ')', $staffIds)->fetchAll();
    return array_values(array_map(fn($r) => (int) $r['id'], array_filter($rows, fn($r) => $r['role'] !== 'operator'
        || (int) ($r['current_office_id'] ?: ($r['office_id'] ?: $default)) === $crewOfficeId)));
}

// 乗務員に見せる送信先の選択肢（該当者がいないものは出さない）
function crew_send_targets(): array
{
    $out = [['value' => 'default', 'label' => '標準設定']];
    foreach (['admin', 'operator'] as $key) {
        if (active_staff_ids(CREW_SEND_TARGETS[$key]['roles'])) {
            $out[] = ['value' => $key, 'label' => CREW_SEND_TARGETS[$key]['label']];
        }
    }
    return $out;
}

// 通知を送る相手：受け取り範囲の設定で絞る。誰にも通知されなくなる場合は全員に通知する（見落とし防止）。
function staff_notify_targets(array $staffIds, ?int $crewWorkTypeId): array
{
    if (!$staffIds) {
        return [];
    }
    $rows = q(
        'SELECT id, notify_mode, notify_work_types FROM users WHERE id IN (' . placeholders($staffIds) . ')',
        $staffIds
    )->fetchAll();
    $targets = [];
    foreach ($rows as $r) {
        $types = array_filter(array_map('intval', explode(',', (string) $r['notify_work_types'])));
        if ($r['notify_mode'] === 'all'
            || ($r['notify_mode'] === 'types' && $crewWorkTypeId !== null && in_array($crewWorkTypeId, $types, true))) {
            $targets[] = (int) $r['id'];
        }
    }
    return $targets ?: $staffIds;
}

function send_to_admins(array $in): array
{
    $s = require_crew();
    $to = is_string($in['to'] ?? null) && isset(CREW_SEND_TARGETS[$in['to']]) ? $in['to'] : 'default';
    $target = CREW_SEND_TARGETS[$to];
    $recipients = staff_ids_for_crew_office(active_staff_ids($target['roles']), session_office_id($s));
    if (!$recipients) {
        throw new ApiError("送信先（{$target['label']}）に登録されている人がいません。送信先を「標準設定」にしてください");
    }
    $notify = staff_notify_targets($recipients, $s['work_type_id'] === null ? null : (int) $s['work_type_id']);
    $id = create_message($s, 'admins', null, $target['label'], $recipients, body_input($in), validated_uploads(), !empty($in['quick']), $notify);
    return ['id' => $id];
}

// 運行管理者・オペレーター本人の「乗務員からの通知」の受け取り範囲
function save_notify_prefs(array $in): array
{
    $s = require_staff();
    $mode = in_array($in['mode'] ?? '', ['all', 'types', 'none'], true) ? $in['mode'] : 'all';
    $types = [];
    if ($mode === 'types') {
        $valid = array_map('intval', q('SELECT id FROM work_types')->fetchAll(PDO::FETCH_COLUMN));
        $types = array_values(array_intersect(array_map('intval', (array) ($in['work_types'] ?? [])), $valid));
        if (!$types) {
            throw new ApiError('担当する勤務形態を1つ以上選んでください');
        }
    }
    q('UPDATE users SET notify_mode = ?, notify_work_types = ?, updated_at = ? WHERE id = ?',
        [$mode, $types ? implode(',', $types) : null, now(), $s['id']]);
    return [];
}

// まとめて送信の定型文（audience = 'broadcast'）。運行管理者・オペレーターが、まとめて送信の画面から追加・編集する。
// ふだんの定型文（1つ40文字）より長い連絡文も入れられるようにする
const BROADCAST_QUICK_MAX_LEN = 300;
const BROADCAST_QUICK_MAX_COUNT = 30;

function broadcast_quick_messages(): array
{
    require_staff();
    $rows = q("SELECT body FROM quick_messages WHERE audience = 'broadcast' ORDER BY sort_order, id")->fetchAll(PDO::FETCH_COLUMN);
    return ['quick_messages' => $rows];
}

// 一覧をまるごと置き換える（画面で並べ替え・追加・削除したものをそのまま保存する）
function save_broadcast_quick_messages(array $in): array
{
    require_staff();
    $items = is_array($in['items'] ?? null) ? $in['items'] : [];
    $bodies = [];
    foreach ($items as $item) {
        $body = trim(str_replace(["\r\n", "\r"], "\n", (string) $item));
        if ($body === '') {
            continue;
        }
        if (mb_strlen($body) > BROADCAST_QUICK_MAX_LEN) {
            throw new ApiError('定型文は1つ' . BROADCAST_QUICK_MAX_LEN . '文字以内にしてください：' . mb_strimwidth($body, 0, 40, '…'));
        }
        $bodies[] = $body;
    }
    if (count($bodies) > BROADCAST_QUICK_MAX_COUNT) {
        throw new ApiError('定型文は' . BROADCAST_QUICK_MAX_COUNT . '個までです');
    }
    db()->beginTransaction();
    q("DELETE FROM quick_messages WHERE audience = 'broadcast'");
    foreach ($bodies as $i => $body) {
        q("INSERT INTO quick_messages (audience, body, sort_order) VALUES ('broadcast', ?, ?)", [$body, $i + 1]);
    }
    db()->commit();
    return ['quick_messages' => $bodies];
}

function quick_messages(): array
{
    $s = require_auth();
    $audience = is_staff($s['role']) ? 'admin' : 'crew';
    $rows = q('SELECT body FROM quick_messages WHERE audience = ? ORDER BY sort_order, id', [$audience])->fetchAll(PDO::FETCH_COLUMN);
    return ['quick_messages' => $rows];
}

function send_from_admin(array $in): array
{
    $s = require_staff();
    $type = (string) ($in['target_type'] ?? '');
    [$label, $ids, $targetUserId] = resolve_crew_targets($type, (int) ($in['target_id'] ?? 0), (array) ($in['user_ids'] ?? []), office_scope($s));
    $id = create_message($s, $type, $targetUserId, $label, $ids, body_input($in), validated_uploads(), !empty($in['quick']));
    if ($targetUserId !== null) {
        mark_thread_handled($targetUserId, $s['name']);
    }
    return ['id' => $id];
}

// 運行管理側から乗務員への送信先を、宛先名・受け取る乗務員のID・個別あての相手 に変える
// （まとめて送信・トーク・定期送信で共通。該当者がいなければ ApiError）
// $scope：営業所の id を渡すと、その営業所の乗務員だけに送る（営業所だけを見るオペレーター・その営業所の定期送信）
function resolve_crew_targets(string $type, int $targetId, array $userIds, ?int $scope = null): array
{
    $targetUserId = null;
    // 営業所が決まっていない乗務員（古いデータ）は、最初の営業所の所属として扱う
    [$sc, $sp] = scope_sql($scope, 'COALESCE(office_id, ' . (int) ($scope === null ? 0 : default_office_id()) . ')');
    $officeLabel = $scope !== null && multi_office() ? '（' . office_name($scope) . '）' : '';
    switch ($type) {
        case 'all':
            $label = '全乗務員' . $officeLabel;
            $ids = q("SELECT id FROM users WHERE role = 'crew' AND is_active = 1{$sc}", $sp)->fetchAll(PDO::FETCH_COLUMN);
            break;
        case 'online':
            // 送信した時点でログインしている乗務員だけ（接続状況・トーク一覧の●が緑の人と同じ判定）。
            // 後からログインした人には届かない
            $ids = q(
                "SELECT u.id FROM users u WHERE u.role = 'crew' AND u.is_active = 1{$sc}
                   AND EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?)",
                array_merge($sp, [now()])
            )->fetchAll(PDO::FETCH_COLUMN);
            if (!$ids) {
                throw new ApiError('いまログインしている乗務員はいません');
            }
            $label = 'ログイン中の乗務員（' . count($ids) . '人）' . $officeLabel;
            break;
        case 'group':
            $name = q('SELECT name FROM work_types WHERE id = ?', [$targetId])->fetchColumn();
            if ($name === false) {
                throw new ApiError('勤務形態が見つかりません');
            }
            $label = $name . 'グループ' . $officeLabel;
            $ids = q(
                "SELECT id FROM users WHERE role = 'crew' AND is_active = 1 AND work_type_id = ?{$sc}",
                array_merge([$targetId], $sp)
            )->fetchAll(PDO::FETCH_COLUMN);
            break;
        case 'multi':
            // 選択した乗務員。ログイン中かどうかに関係なく送り、未ログインの人は次回ログイン時に表示される。
            $picked = array_values(array_unique(array_filter(array_map('intval', $userIds))));
            if (count($picked) > 500) {
                throw new ApiError('選択できる乗務員が多すぎます');
            }
            $ids = $picked ? q(
                "SELECT id FROM users WHERE role = 'crew' AND is_active = 1 AND id IN (" . placeholders($picked) . "){$sc}",
                array_merge($picked, $sp)
            )->fetchAll(PDO::FETCH_COLUMN) : [];
            if (!$ids) {
                throw new ApiError('送信する乗務員を選択してください');
            }
            // 宛先名は他の乗務員にも見えるので、氏名は入れない
            $label = '選択した乗務員（' . count($ids) . '人）';
            break;
        case 'user':
            $u = q("SELECT id, name FROM users WHERE id = ? AND role = 'crew' AND is_active = 1{$sc}", array_merge([$targetId], $sp))->fetch();
            if (!$u) {
                throw new ApiError('乗務員が見つかりません');
            }
            $label = $u['name'];
            $ids = [$u['id']];
            $targetUserId = (int) $u['id'];
            break;
        default:
            throw new ApiError('送信先を選択してください');
    }
    return [$label, array_map('intval', $ids), $targetUserId];
}

function mark_thread_handled(int $crewId, string $adminName): void
{
    q(
        'UPDATE messages SET handled_by_name = ?, handled_at = ? WHERE sender_id = ? AND handled_at IS NULL',
        [$adminName, now(), $crewId]
    );
}

// トークの画面に出す「既読」の情報（メッセージの番号 => receipt）
//   ・乗務員が送ったメッセージ：運行管理側の誰かが読んだら既読。
//       count＝読んだ人数、at＝最初に読んだ日時。運行管理側の画面には names（読んだ順の氏名）も付ける（乗務員の画面には付けない）
//   ・運行管理側が送ったメッセージ（運行管理側の画面で、その乗務員とのトークを見ているとき）：その乗務員が読んだら既読。at＝読んだ日時
//   乗務員の画面では、乗務員あてのメッセージ（自分が受け取った側）には付けない
function message_receipts(array $rows, string $viewerRole, ?int $threadCrewId): array
{
    $fromCrew = [];
    $fromStaff = [];
    foreach ($rows as $m) {
        if ($m['retracted_at'] !== null) {
            continue;
        }
        if ($m['sender_role'] === 'crew') {
            $fromCrew[] = (int) $m['id'];
        } elseif ($threadCrewId !== null) {
            $fromStaff[] = (int) $m['id'];
        }
    }
    $out = [];
    if ($fromCrew) {
        foreach ($fromCrew as $id) {
            $out[$id] = ['read' => false, 'at' => null, 'count' => 0];
        }
        $stmt = q(
            'SELECT r.message_id, r.read_at, u.name FROM message_recipients r JOIN users u ON u.id = r.user_id
             WHERE r.message_id IN (' . placeholders($fromCrew) . ') AND r.read_at IS NOT NULL AND r.silent_read = 0
             ORDER BY r.read_at, r.user_id',
            $fromCrew
        );
        foreach ($stmt as $r) {
            $rc = &$out[(int) $r['message_id']];
            if (!$rc['read']) {
                $rc['read'] = true;
                $rc['at'] = $r['read_at'];
            }
            $rc['count']++;
            if ($viewerRole !== 'crew') {
                $rc['names'][] = $r['name'];
            }
            unset($rc);
        }
    }
    if ($fromStaff) {
        $stmt = q(
            'SELECT message_id, read_at FROM message_recipients
             WHERE user_id = ? AND message_id IN (' . placeholders($fromStaff) . ')',
            array_merge([$threadCrewId], $fromStaff)
        );
        foreach ($stmt as $r) {
            $out[(int) $r['message_id']] = ['read' => $r['read_at'] !== null, 'at' => $r['read_at']];
        }
    }
    return $out;
}

function decorate_messages(array $rows, int $viewerId, string $viewerRole, ?int $threadCrewId = null): array
{
    if (!$rows) {
        return [];
    }
    $ids = array_column($rows, 'id');
    $attachments = [];
    $stmt = q(
        'SELECT id, message_id, original_name, mime, size_bytes FROM attachments
         WHERE message_id IN (' . placeholders($ids) . ') ORDER BY id',
        $ids
    );
    foreach ($stmt as $a) {
        $attachments[$a['message_id']][] = [
            'id' => (int) $a['id'],
            'name' => $a['original_name'],
            'size' => (int) $a['size_bytes'],
            'is_image' => in_array($a['mime'], ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], true),
        ];
    }
    $receipts = message_receipts($rows, $viewerRole, $threadCrewId);
    $out = [];
    foreach ($rows as $m) {
        $retracted = $m['retracted_at'] !== null;
        $mine = (int) $m['sender_id'] === $viewerId;
        $receipt = $retracted ? null : ($receipts[$m['id']] ?? null);
        $out[] = [
            'id' => (int) $m['id'],
            'receipt' => $receipt,
            'sender_name' => $m['sender_name'],
            'sender_role' => $m['sender_role'],
            'target_type' => $m['target_type'],
            'target_label' => $m['target_label'],
            'body' => $m['body'],
            'created_at' => $m['created_at'],
            'expires_at' => $m['expires_at'],
            'is_mine' => $mine,
            'is_quick' => (int) $m['is_quick'] === 1,
            'read_at' => $m['read_at'] ?? null,
            'handled_by_name' => $m['handled_by_name'],
            'handled_at' => $m['handled_at'],
            'retracted_at' => $m['retracted_at'],
            // 受信者は自分の画面から削除できる。送信者は取り消せる（相手の画面からも消える）。
            'can_delete' => $m['my_rcpt'] !== null,
            'can_retract' => $mine && !$retracted,
            'attachments' => $retracted ? [] : ($attachments[$m['id']] ?? []),
        ];
    }
    return $out;
}

// 1人の乗務員に関わるメッセージ（送信したもの＋受信したもの）を時系列で返す
function crew_timeline(int $crewId, int $viewerId, string $viewerRole): array
{
    $rows = q(
        'SELECT m.*, r.read_at, r.user_id AS my_rcpt FROM messages m
         LEFT JOIN message_recipients r ON r.message_id = m.id AND r.user_id = ?
         WHERE m.expires_at > ?
           AND (m.sender_id = ? OR (m.target_type <> \'admins\' AND EXISTS (
                SELECT 1 FROM message_recipients x WHERE x.message_id = m.id AND x.user_id = ?)))
           AND (r.deleted_at IS NULL)
         ORDER BY m.id DESC LIMIT ' . TIMELINE_LIMIT,
        [$viewerId, now(), $crewId, $crewId]
    )->fetchAll();
    return decorate_messages(array_reverse($rows), $viewerId, $viewerRole, $viewerRole === 'crew' ? null : $crewId);
}

function timeline(): array
{
    $s = require_crew();
    return ['messages' => crew_timeline((int) $s['id'], (int) $s['id'], 'crew')];
}

function mark_read_crew(): array
{
    $s = require_crew();
    q('UPDATE message_recipients SET read_at = ? WHERE user_id = ? AND read_at IS NULL', [now(), $s['id']]);
    return [];
}

function threads(): array
{
    $s = require_staff();
    $now = now();
    // 営業所だけを見るオペレーターは、その営業所の乗務員だけ
    $default = (int) default_office_id();
    [$sc, $sp] = scope_sql(office_scope($s), "COALESCE(u.office_id, {$default})");
    $rows = q(
        "SELECT u.id, u.code, u.name, u.work_type_id, w.name AS work_type,
           COALESCE(u.office_id, {$default}) AS office_id, o.name AS office,
           " . CURRENT_RADIO_SQL . " AS radio_no,
           (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS online,
           (SELECT COUNT(*) FROM messages m JOIN message_recipients r ON r.message_id = m.id
             WHERE m.sender_id = u.id AND r.user_id = ? AND r.read_at IS NULL AND m.expires_at > ?) AS unread,
           (SELECT COUNT(*) FROM messages m
             WHERE m.sender_id = u.id AND m.handled_at IS NULL AND m.retracted_at IS NULL AND m.expires_at > ?) AS pending,
           (SELECT MAX(m.created_at) FROM messages m
             WHERE (m.sender_id = u.id OR m.target_user_id = u.id) AND m.expires_at > ?) AS last_at,
           (SELECT COUNT(*) FROM thread_pins p WHERE p.user_id = ? AND p.crew_id = u.id) AS pinned
         FROM users u LEFT JOIN work_types w ON w.id = u.work_type_id
         LEFT JOIN offices o ON o.id = COALESCE(u.office_id, {$default})
         WHERE u.role = 'crew' AND u.is_active = 1{$sc}",
        array_merge([$now, $now, $s['id'], $now, $now, $now, $s['id']], $sp)
    )->fetchAll();
    usort($rows, function ($a, $b) {
        return [(int) $b['pending'] > 0, $b['last_at'] ?? '', $a['code']]
            <=> [(int) $a['pending'] > 0, $a['last_at'] ?? '', $b['code']];
    });
    foreach ($rows as &$r) {
        $r['id'] = (int) $r['id'];
        $r['work_type_id'] = $r['work_type_id'] === null ? null : (int) $r['work_type_id'];
        $r['office_id'] = (int) $r['office_id'];
        $r['unread'] = (int) $r['unread'];
        $r['pending'] = (int) $r['pending'];
        $r['online'] = (int) $r['online'] > 0;
        $r['pinned'] = (int) $r['pinned'] > 0;
    }
    return ['threads' => $rows];
}

function thread(int $crewId): array
{
    $s = require_staff();
    assert_crew_in_scope($s, $crewId);
    $crew = q(
        "SELECT u.id, u.code, u.name, " . CURRENT_RADIO_SQL . " AS radio_no, w.name AS work_type FROM users u
         LEFT JOIN work_types w ON w.id = u.work_type_id WHERE u.id = ? AND u.role = 'crew'",
        [now(), $crewId]
    )->fetch();
    if (!$crew) {
        throw new ApiError('乗務員が見つかりません', 404);
    }
    $crew['id'] = (int) $crew['id'];
    // 開いた時点で既読にしてから読み出す（自分が読んだことも「既読」の表示に入る）。
    // 一覧の「既読にする」で消しただけのもの（silent_read）も、開いたら本当の既読にする
    $now = now();
    q(
        'UPDATE message_recipients SET read_at = ?, silent_read = 0
         WHERE user_id = ? AND (read_at IS NULL OR silent_read = 1)
           AND message_id IN (SELECT id FROM messages WHERE sender_id = ?)',
        [$now, $s['id'], $crewId]
    );
    $messages = crew_timeline($crewId, (int) $s['id'], 'admin');
    return ['crew' => $crew, 'messages' => $messages];
}

// 一覧の「📌 ピン留め」：運行管理者・オペレーターごと。ピン留めした乗務員は一覧のいちばん上に出る
function set_thread_pin(array $in): array
{
    $s = require_staff();
    $crewId = (int) ($in['user_id'] ?? 0);
    if (!q("SELECT 1 FROM users WHERE id = ? AND role = 'crew'", [$crewId])->fetchColumn()) {
        throw new ApiError('乗務員が見つかりません', 404);
    }
    assert_crew_in_scope($s, $crewId);
    q('DELETE FROM thread_pins WHERE user_id = ? AND crew_id = ?', [$s['id'], $crewId]);
    if (!empty($in['pinned'])) {
        q('INSERT INTO thread_pins (user_id, crew_id, created_at) VALUES (?, ?, ?)', [$s['id'], $crewId, now()]);
    }
    return [];
}

// 一覧の「既読にする」：トークを開かずに、自分の未読の数字だけを消す。
// 中身を見ていないので、乗務員の画面の「既読」には数えない（silent_read = 1）。「未対応」もそのまま残す
function mark_thread_read_quietly(array $in): array
{
    $s = require_staff();
    assert_crew_in_scope($s, (int) ($in['user_id'] ?? 0));
    $n = q(
        'UPDATE message_recipients SET read_at = ?, silent_read = 1
         WHERE user_id = ? AND read_at IS NULL AND message_id IN (SELECT id FROM messages WHERE sender_id = ?)',
        [now(), $s['id'], (int) ($in['user_id'] ?? 0)]
    )->rowCount();
    return ['count' => $n];
}

function handle_thread(array $in): array
{
    $s = require_staff();
    assert_crew_in_scope($s, (int) ($in['user_id'] ?? 0));
    mark_thread_handled((int) ($in['user_id'] ?? 0), $s['name']);
    return [];
}

// 営業所だけを見るオペレーター：乗務員から届いたメッセージのうち、その営業所の乗務員のものだけを数える条件
function scope_msg_sql(array $s): array
{
    $scope = is_staff($s['role']) && function_exists('office_scope') ? office_scope($s) : null;
    if ($scope === null) {
        return ['', []];
    }
    return [' AND m.sender_id IN (SELECT id FROM users WHERE COALESCE(office_id, ' . (int) default_office_id() . ') = ' . (int) $scope . ')', []];
}

function broadcasts(): array
{
    $s = require_staff();
    // 営業所だけを見るオペレーター：その営業所の乗務員に届いた連絡だけ
    $scope = office_scope($s);
    [$bc, $bp] = $scope === null ? ['', []] : [
        ' AND EXISTS (SELECT 1 FROM message_recipients r2 JOIN users u2 ON u2.id = r2.user_id
                      WHERE r2.message_id = m.id AND COALESCE(u2.office_id, ' . (int) default_office_id() . ') = ' . (int) $scope . ')', []];
    $rows = q(
        "SELECT m.id, m.sender_id, m.sender_name, m.target_type, m.target_label, m.body, m.created_at, m.retracted_at,
           (SELECT COUNT(*) FROM message_recipients r WHERE r.message_id = m.id) AS total,
           (SELECT COUNT(*) FROM message_recipients r WHERE r.message_id = m.id AND r.read_at IS NOT NULL) AS read_count,
           (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) AS attachment_count
         FROM messages m
         WHERE m.sender_role IN " . STAFF_ROLES_SQL . " AND m.target_type IN ('online', 'all', 'group', 'multi') AND m.expires_at > ?{$bc}
         ORDER BY m.id DESC LIMIT 100",
        array_merge([now()], $bp)
    )->fetchAll();
    $me = (int) current_session()['id'];
    // 勤務形態あての送信は「〇〇グループ」の名前で残っているので、名前から勤務形態を探す（再送のときに送信先を合わせるため）
    $groupIds = [];
    foreach (q('SELECT id, name FROM work_types')->fetchAll() as $w) {
        $groupIds[$w['name'] . 'グループ'] = (int) $w['id'];
    }
    foreach ($rows as &$r) {
        foreach (['id', 'total', 'read_count', 'attachment_count'] as $k) {
            $r[$k] = (int) $r[$k];
        }
        $r['can_retract'] = ($r['sender_id'] === null || (int) $r['sender_id'] === $me) && $r['retracted_at'] === null;
        unset($r['sender_id']);
        // 再送用：送信先（勤務形態の id、選んだ乗務員の一覧）
        // 営業所で絞った送信は「日勤グループ（本社営業所）」のように営業所名が付いているので、外して探す
        $r['target_id'] = $r['target_type'] === 'group' ? ($groupIds[preg_replace('/（[^（）]*）$/u', '', $r['target_label'])] ?? null) : null;
        $r['user_ids'] = $r['target_type'] === 'multi'
            ? array_map('intval', q('SELECT user_id FROM message_recipients WHERE message_id = ?', [$r['id']])->fetchAll(PDO::FETCH_COLUMN))
            : [];
    }
    return ['broadcasts' => $rows];
}

function readers(int $messageId): array
{
    require_staff();
    $rows = q(
        'SELECT u.code, u.name, r.read_at FROM message_recipients r
         JOIN users u ON u.id = r.user_id WHERE r.message_id = ? ORDER BY u.code',
        [$messageId]
    )->fetchAll();
    return ['readers' => $rows];
}

function poll(array $query): array
{
    $s = require_auth();
    if (($query['visible'] ?? '0') === '1') {
        q('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', [now(), $s['token_hash']]);
    }
    cleanup_if_due();
    $now = now();
    [$mc, $mp] = scope_msg_sql($s);
    $unread = (int) q(
        'SELECT COUNT(*) FROM message_recipients r JOIN messages m ON m.id = r.message_id
         WHERE r.user_id = ? AND r.read_at IS NULL AND m.expires_at > ?' . role_filter($s['role']) . $mc,
        array_merge([$s['id'], $now], $mp)
    )->fetchColumn();
    if (is_staff($s['role'])) {
        $latest = q('SELECT MAX(id) FROM messages')->fetchColumn();
    } else {
        $latest = q(
            'SELECT MAX(m.id) FROM messages m
             LEFT JOIN message_recipients r ON r.message_id = m.id AND r.user_id = ?
             WHERE m.sender_id = ? OR r.user_id IS NOT NULL',
            [$s['id'], $s['id']]
        )->fetchColumn();
    }
    // 取り消しや既読があったら画面を更新するための目印
    //   既読：運行管理側は誰かが読んだらいつでも（トークの「既読」表示を新しくする）、乗務員は自分が送ったメッセージが読まれたとき
    if (is_staff($s['role'])) {
        $readMark = (string) q('SELECT COUNT(read_at) FROM message_recipients')->fetchColumn();
    } else {
        $readMark = (string) q(
            'SELECT COUNT(r.read_at) FROM message_recipients r JOIN messages m ON m.id = r.message_id WHERE m.sender_id = ?',
            [$s['id']]
        )->fetchColumn();
    }
    $rev = (int) $latest . ':' . (int) q('SELECT COUNT(retracted_at) FROM messages')->fetchColumn() . ':' . $readMark;
    return [
        'unread' => $unread,
        'latest_id' => (int) $latest,
        'rev' => $rev,
        'seconds_left' => strtotime($s['expires_at']) - time(),
        'version' => APP_VERSION,
    ];
}

// トークの削除：その乗務員が送ったメッセージと、その乗務員あての個別メッセージを、添付ごと完全に消す。
// 乗務員の画面からも消える。全員・グループ・選択送信は他の人にも届いているので消さない（まとめて送信の履歴で取り消せる）。
function delete_thread(array $in): array
{
    $s = require_staff();
    $crewId = (int) ($in['user_id'] ?? 0);
    $crew = q("SELECT id FROM users WHERE id = ? AND role = 'crew'", [$crewId])->fetch();
    if (!$crew) {
        throw new ApiError('乗務員が見つかりません', 404);
    }
    assert_crew_in_scope($s, $crewId);
    $ids = array_map('intval', q(
        "SELECT id FROM messages WHERE sender_id = ? OR (target_type = 'user' AND target_user_id = ?)",
        [$crewId, $crewId]
    )->fetchAll(PDO::FETCH_COLUMN));
    if (!$ids) {
        return ['deleted' => 0];
    }
    $files = q('SELECT stored_name FROM attachments WHERE message_id IN (' . placeholders($ids) . ')', $ids)->fetchAll(PDO::FETCH_COLUMN);
    db()->beginTransaction();
    q('DELETE FROM messages WHERE id IN (' . placeholders($ids) . ')', $ids);
    db()->commit();
    foreach ($files as $name) {
        $path = cfg('upload_dir') . '/' . basename($name);
        if (is_file($path)) {
            unlink($path);
        }
    }
    return ['deleted' => count($ids)];
}

// 受信したメッセージを自分の画面から削除する（送信者やほかの受信者の画面には残る）
function delete_received(array $in): array
{
    $s = require_auth();
    $now = now();
    $n = q(
        'UPDATE message_recipients SET deleted_at = ?, read_at = COALESCE(read_at, ?)
         WHERE message_id = ? AND user_id = ? AND deleted_at IS NULL',
        [$now, $now, (int) ($in['id'] ?? 0), $s['id']]
    )->rowCount();
    if ($n === 0) {
        throw new ApiError('削除できるメッセージが見つかりません', 404);
    }
    return [];
}

// 送信したメッセージを取り消す。本文と添付を消し、相手の画面には「取り消されました」と表示する。
function retract_message(array $in): array
{
    $s = require_auth();
    // 自分が送ったもの。定期送信（送信者なし）は、運行管理者・オペレーターの誰でも取り消せる
    $m = q(
        'SELECT id FROM messages WHERE id = ? AND retracted_at IS NULL
           AND (sender_id = ? OR (sender_id IS NULL AND ? = 1 AND target_type <> \'admins\'))',
        [(int) ($in['id'] ?? 0), $s['id'], is_staff($s['role']) ? 1 : 0]
    )->fetch();
    if (!$m) {
        throw new ApiError('取り消せるメッセージが見つかりません', 404);
    }
    $files = q('SELECT stored_name FROM attachments WHERE message_id = ?', [$m['id']])->fetchAll(PDO::FETCH_COLUMN);
    $now = now();
    db()->beginTransaction();
    q(
        "UPDATE messages SET retracted_at = ?, body = '', is_quick = 0,
                handled_at = COALESCE(handled_at, ?) WHERE id = ?",
        [$now, $now, $m['id']]
    );
    q('DELETE FROM attachments WHERE message_id = ?', [$m['id']]);
    q('UPDATE message_recipients SET read_at = ? WHERE message_id = ? AND read_at IS NULL', [$now, $m['id']]);
    db()->commit();
    foreach ($files as $name) {
        $path = cfg('upload_dir') . '/' . basename($name);
        if (is_file($path)) {
            unlink($path);
        }
    }
    return [];
}

function download(int $id, bool $inline): void
{
    $s = require_auth();
    $a = q(
        'SELECT a.*, m.sender_id, m.expires_at FROM attachments a
         JOIN messages m ON m.id = a.message_id WHERE a.id = ?',
        [$id]
    )->fetch();
    if (!$a || $a['expires_at'] <= now()) {
        throw new ApiError('ファイルが見つかりません', 404);
    }
    // 営業所だけを見るオペレーター：ほかの営業所の乗務員とのやり取りの添付は見せない
    if (is_staff($s['role']) && office_scope($s) !== null) {
        $crewIds = array_map('intval', q(
            "SELECT u.id FROM messages m JOIN users u ON u.role = 'crew' AND (u.id = m.sender_id OR u.id = m.target_user_id) WHERE m.id = ?",
            [$a['message_id']]
        )->fetchAll(PDO::FETCH_COLUMN));
        foreach ($crewIds as $cid) {
            try {
                assert_crew_in_scope($s, $cid);
            } catch (ApiError $e) {
                throw new ApiError('ファイルが見つかりません', 404);
            }
        }
    }
    if (!is_staff($s['role']) && (int) $a['sender_id'] !== (int) $s['id']) {
        $allowed = q(
            "SELECT 1 FROM message_recipients r JOIN messages m ON m.id = r.message_id
             WHERE r.message_id = ? AND r.user_id = ? AND m.target_type <> 'admins' AND r.deleted_at IS NULL",
            [$a['message_id'], $s['id']]
        )->fetchColumn();
        if (!$allowed) {
            throw new ApiError('ファイルが見つかりません', 404);
        }
    }
    $path = cfg('upload_dir') . '/' . basename($a['stored_name']);
    if (!is_file($path)) {
        throw new ApiError('ファイルが見つかりません', 404);
    }
    $viewable = in_array($a['mime'], ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], true);
    $disposition = ($inline && $viewable) ? 'inline' : 'attachment';
    header('Content-Type: ' . $a['mime']);
    header('Content-Length: ' . filesize($path));
    header("Content-Disposition: {$disposition}; filename*=UTF-8''" . rawurlencode($a['original_name']));
    header('X-Content-Type-Options: nosniff');
    header('Cache-Control: private, max-age=3600');
    if (function_exists('audit_log')) {
        audit_log('download', $s, ['type' => 'message', 'id' => (int) $a['message_id'], 'label' => $a['original_name']], ($inline && $viewable) ? '表示' : '保存');
    }
    readfile($path);
}
