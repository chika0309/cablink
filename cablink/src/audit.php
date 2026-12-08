<?php
declare(strict_types=1);

// 操作ログ：誰が・いつ・何をしたかを記録し、運行管理者が「操作ログ」画面で確かめる。
// ・api.php が、成功した操作（POST）を1件ずつ記録する。対象（相手の乗務員・資料の名前など）は操作の前に調べておく
// ・ログインの失敗、パスワード付き資料のパスワード違いなど、失敗も一部記録する
// ・資料の閲覧・ダウンロード、添付の保存も記録する
// ・保存期間は AUDIT_KEEP_DAYS 日（毎日の掃除で古いものを消す）

const AUDIT_KEEP_DAYS = 180;

// 操作の名前と分類。ここに無い操作（既読の記録など、頻繁で意味の薄いもの）は記録しない
const AUDIT_ACTIONS = [
    'login' => ['ログイン', 'login'],
    'login_failed' => ['ログイン失敗', 'login'],
    'logout' => ['ログアウト', 'login'],
    'change_password' => ['パスワード変更', 'login'],
    'radio_update' => ['無線番号の変更', 'login'],
    'send_to_admins' => ['メッセージ送信（乗務員）', 'message'],
    'send' => ['メッセージ送信', 'message'],
    'message_delete' => ['受信メッセージの削除', 'message'],
    'message_retract' => ['送信の取り消し', 'message'],
    'handle_thread' => ['対応済みにする', 'message'],
    'thread_pin' => ['ピン留め', 'message'],
    'thread_mark_read' => ['既読にする（開かずに）', 'message'],
    'thread_delete' => ['トークを削除', 'message'],
    'download' => ['添付ファイルの保存・表示', 'message'],
    'broadcast_quick_save' => ['まとめて送信の定型文の変更', 'message'],
    'schedule_save' => ['定期送信の登録・編集', 'schedule'],
    'schedule_set_active' => ['定期送信のオン・オフ', 'schedule'],
    'schedule_delete' => ['定期送信の削除', 'schedule'],
    'schedule_sent' => ['定期送信の自動送信', 'schedule'],
    'bulletin_create' => ['掲示資料の登録', 'bulletin'],
    'bulletin_update' => ['掲示資料の編集', 'bulletin'],
    'bulletin_replace' => ['掲示資料のファイル差し替え', 'bulletin'],
    'bulletin_delete' => ['掲示資料の削除', 'bulletin'],
    'bulletin_pause' => ['掲示資料の一時停止・再開', 'bulletin'],
    'bulletin_restore' => ['掲示資料を元に戻す', 'bulletin'],
    'bulletin_settings_save' => ['掲示資料の保存先の変更', 'bulletin'],
    'bulletin_group_create' => ['掲示資料のグループの追加', 'bulletin'],
    'bulletin_group_delete' => ['掲示資料のグループの削除', 'bulletin'],
    'bulletin_folder_create' => ['掲示資料のフォルダの作成', 'bulletin'],
    'bulletin_folder_rename' => ['掲示資料のフォルダの名前の変更', 'bulletin'],
    'bulletin_folder_delete' => ['掲示資料のフォルダの削除', 'bulletin'],
    'bulletin_move' => ['掲示資料のフォルダへの移動', 'bulletin'],
    'bulletin_view' => ['掲示資料の閲覧', 'bulletin'],
    'bulletin_download' => ['掲示資料のダウンロード', 'bulletin'],
    'bulletin_zip' => ['掲示資料のまとめてダウンロード', 'bulletin'],
    'bulletin_unlock' => ['パスワード付き資料の解除', 'bulletin'],
    'bulletin_unlock_failed' => ['パスワード付き資料のパスワード違い', 'bulletin'],
    'bulletin_expired' => ['掲示資料の期限切れ', 'bulletin'],
    'user_create' => ['アカウント追加', 'account'],
    'user_update' => ['アカウント修正', 'account'],
    'user_set_active' => ['アカウントの有効化・無効化', 'account'],
    'user_delete' => ['アカウント削除', 'account'],
    'user_reset_password' => ['パスワード再発行', 'account'],
    'users_reset_passwords' => ['パスワード一括再発行', 'account'],
    'force_logout' => ['ログアウトさせる', 'account'],
    'users_import' => ['CSV一括登録', 'account'],
    'work_type_save' => ['勤務形態の保存', 'settings'],
    'work_type_delete' => ['勤務形態の削除', 'settings'],
    'settings_save' => ['全体設定の変更', 'settings'],
    'nippou_settings_save' => ['乗務記録の設定の変更', 'settings'],
    'call_contacts_save' => ['電話の宛先の変更', 'settings'],
    'org_settings_save' => ['会社名・CabLinkのアドレス・オペレーターの見える範囲の変更', 'settings'],
    'office_save' => ['営業所の追加・名前の変更', 'settings'],
    'office_sort' => ['営業所の並べ替え', 'settings'],
    'office_delete' => ['営業所の削除', 'settings'],
    'quick_messages_save' => ['定型文の変更', 'settings'],
    'push_subscribe' => ['通知の登録', 'notify'],
    'push_unsubscribe' => ['通知の解除', 'notify'],
    'push_test' => ['テスト通知', 'notify'],
    'notify_prefs_save' => ['通知の受け取り範囲の変更', 'notify'],
];
// 関数の中で自分で記録する操作（api.php の自動の記録では二重にしない）
const AUDIT_SELF_LOGGED = ['bulletin_unlock'];
const AUDIT_CATEGORIES = [
    'login' => 'ログイン・ログアウト', 'message' => 'メッセージ', 'schedule' => '定期送信', 'bulletin' => '掲示資料',
    'account' => 'アカウント', 'settings' => '設定', 'notify' => '通知',
];

function audit_client_ip(): ?string
{
    $ip = $_SERVER['REMOTE_ADDR'] ?? null;
    return is_string($ip) ? substr($ip, 0, 45) : null;
}

// 1件記録する。$actor はセッション（current_session の結果）か、利用者の行。null ならシステム（cron など）
function audit_log(string $action, ?array $actor, array $target = [], string $detail = '', ?string $code = null): void
{
    if (!isset(AUDIT_ACTIONS[$action])) {
        return;
    }
    try {
        q(
            'INSERT INTO audit_logs (at, user_id, user_code, user_name, role, action, target_type, target_id, target, detail, ip, ua, office)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                now(),
                $actor ? (int) $actor['id'] : null,
                $actor ? $actor['code'] : $code,
                $actor ? $actor['name'] : ($code === null ? 'システム' : null),
                $actor ? $actor['role'] : null,
                $action,
                $target['type'] ?? null,
                isset($target['id']) ? (int) $target['id'] : null,
                isset($target['label']) ? mb_strimwidth((string) $target['label'], 0, 200, '…') : null,
                $detail === '' ? null : mb_strimwidth($detail, 0, 500, '…'),
                PHP_SAPI === 'cli' ? null : audit_client_ip(),
                PHP_SAPI === 'cli' ? 'cron' : mb_substr((string) ($_SERVER['HTTP_USER_AGENT'] ?? ''), 0, 200),
                audit_actor_office($actor),
            ]
        );
    } catch (Throwable $e) {
        error_log('操作ログを記録できませんでした：' . $e->getMessage()); // 記録の失敗で本来の操作は止めない
    }
}

// 操作した人の営業所名（ログイン中ならそのログインの営業所、そうでなければ所属営業所）
function audit_actor_office(?array $actor): ?string
{
    if (!$actor) {
        return null;
    }
    if (!empty($actor['office_name'])) {
        return mb_substr((string) $actor['office_name'], 0, 40);
    }
    try {
        $n = q('SELECT o.name FROM users u JOIN offices o ON o.id = u.office_id WHERE u.id = ?', [(int) $actor['id']])->fetchColumn();
        return $n === false ? null : mb_substr((string) $n, 0, 40);
    } catch (Throwable $e) {
        return null; // 営業所の表がまだない（DB更新前）
    }
}

function audit_user_label(int $id): string
{
    $u = q('SELECT code, name FROM users WHERE id = ?', [$id])->fetch();
    return $u ? "{$u['code']} {$u['name']}" : "（ID {$id}）";
}

function audit_body_head(mixed $body): string
{
    $b = trim(preg_replace('/\s+/u', ' ', (string) ($body ?? '')) ?? '');
    return $b === '' ? '' : '本文：' . mb_strimwidth($b, 0, 60, '…');
}

// グループの指定（配列か「1,2」）を「　グループ：A、B」にする。$showNone なら、なしのときも「グループ：なし」と書く
function audit_group_names(mixed $raw, bool $showNone): string
{
    $ids = array_values(array_unique(array_filter(array_map('intval', is_string($raw) ? explode(',', $raw) : (array) ($raw ?? [])))));
    $names = $ids ? q('SELECT name FROM bulletin_groups WHERE id IN (' . placeholders($ids) . ') ORDER BY id', $ids)->fetchAll(PDO::FETCH_COLUMN) : [];
    if (!$names) {
        return $showNone ? '　グループ：なし' : '';
    }
    return '　グループ：' . implode('、', $names);
}

// 操作の前に、対象と内容を調べておく（削除のあとでは名前が分からないため）
function audit_describe(string $action, array $in): array
{
    $id = (int) ($in['id'] ?? 0);
    $userId = (int) ($in['user_id'] ?? 0);
    switch ($action) {
        case 'send':
            $type = (string) ($in['target_type'] ?? '');
            $label = match ($type) {
                'user' => audit_user_label((int) ($in['target_id'] ?? 0)),
                'all' => '全乗務員', 'online' => 'ログイン中の乗務員',
                'group' => (q('SELECT name FROM work_types WHERE id = ?', [(int) ($in['target_id'] ?? 0)])->fetchColumn() ?: '?') . 'グループ',
                'multi' => '選択した乗務員（' . count((array) ($in['user_ids'] ?? [])) . '人）',
                default => $type,
            };
            $files = empty($_FILES['files']) ? 0 : count(array_filter((array) $_FILES['files']['name']));
            return [['type' => $type === 'user' ? 'user' : 'message', 'id' => $type === 'user' ? (int) ($in['target_id'] ?? 0) : null, 'label' => $label],
                trim(audit_body_head($in['body'] ?? '') . ($files ? "　添付{$files}件" : '') . (!empty($in['quick']) ? '　［定型文］' : ''))];
        case 'send_to_admins':
            $files = empty($_FILES['files']) ? 0 : count(array_filter((array) $_FILES['files']['name']));
            return [['label' => '送信先：' . ($in['to'] ?? 'default')], trim(audit_body_head($in['body'] ?? '') . ($files ? "　添付{$files}件" : ''))];
        case 'message_delete':
        case 'message_retract':
            $m = q('SELECT id, target_label, body FROM messages WHERE id = ?', [$id])->fetch();
            return [['type' => 'message', 'id' => $id, 'label' => $m ? "メッセージ #{$id}（{$m['target_label']}）" : "メッセージ #{$id}"], $m ? audit_body_head($m['body']) : ''];
        case 'handle_thread':
        case 'thread_mark_read':
        case 'thread_delete':
            return [['type' => 'user', 'id' => $userId, 'label' => audit_user_label($userId)], ''];
        case 'thread_pin':
            return [['type' => 'user', 'id' => $userId, 'label' => audit_user_label($userId)], !empty($in['pinned']) ? 'ピン留めした' : 'ピン留めを外した'];
        case 'user_update':
        case 'user_set_active':
        case 'user_delete':
        case 'user_reset_password':
        case 'force_logout':
            $detail = match ($action) {
                'user_set_active' => !empty($in['active']) ? '有効にした' : '無効にした',
                'user_update' => '区分：' . ($in['role'] ?? '') . '　氏名：' . ($in['name'] ?? ''),
                default => '',
            };
            return [['type' => 'user', 'id' => $id, 'label' => audit_user_label($id)], $detail];
        case 'user_create':
            return [['type' => 'user', 'label' => ($in['code'] ?? '') . ' ' . ($in['name'] ?? '')], '区分：' . ($in['role'] ?? '')];
        case 'users_reset_passwords':
            return [['label' => count((array) ($in['ids'] ?? [])) . '人'], ''];
        case 'schedule_save':
            return [['type' => 'schedule', 'id' => $id ?: null, 'label' => ($in['name'] ?? '') !== '' ? $in['name'] : sprintf('%02d:%02d', (int) ($in['hour'] ?? 0), (int) ($in['minute'] ?? 0))],
                sprintf('%02d:%02d　送信先：%s　%s', (int) ($in['hour'] ?? 0), (int) ($in['minute'] ?? 0), $in['target_type'] ?? '', audit_body_head($in['body'] ?? '')) . ($id ? '（編集）' : '（新規）')];
        case 'schedule_set_active':
        case 'schedule_delete':
            $r = q('SELECT name, send_hour, send_minute FROM schedules WHERE id = ?', [$id])->fetch();
            $label = $r ? ($r['name'] !== '' ? $r['name'] : sprintf('%02d:%02d', $r['send_hour'], $r['send_minute'])) : "#{$id}";
            return [['type' => 'schedule', 'id' => $id, 'label' => $label], $action === 'schedule_set_active' ? (!empty($in['active']) ? 'オンにした' : '一時停止した') : ''];
        case 'bulletin_create':
            $names = empty($_FILES['files']) ? [] : array_values(array_filter((array) $_FILES['files']['name']));
            return [['type' => 'bulletin', 'label' => implode('、', array_map(fn($i, $n) => trim((string) (((array) ($in['titles'] ?? []))[$i] ?? '')) ?: $n, array_keys($names), $names))],
                (count($names) . '件') . (!empty($in['protect']) ? '　🔒パスワード付き' : '') . audit_group_names($in['group_ids'] ?? [], false)];
        case 'bulletin_pause':
            $b = q('SELECT title FROM bulletins WHERE id = ?', [$id])->fetch();
            return [['type' => 'bulletin', 'id' => $id, 'label' => $b ? $b['title'] : "#{$id}"], !empty($in['paused']) ? '一時停止した' : '再開した'];
        case 'bulletin_update':
        case 'bulletin_replace':
        case 'bulletin_delete':
        case 'bulletin_restore':
            $b = q('SELECT title, password_hash, original_name FROM bulletins WHERE id = ?', [$id])->fetch();
            $detail = '';
            if ($action === 'bulletin_update') {
                $parts = [];
                if (array_key_exists('expire_at', $in)) {
                    $parts[] = '削除予定：' . (($in['expire_at'] ?? '') === '' ? '無期限' : str_replace('T', ' ', (string) $in['expire_at']));
                }
                $mode = $in['password_mode'] ?? 'keep';
                if ($mode === 'set') {
                    $parts[] = 'パスワードを設定・変更';
                } elseif ($mode === 'remove') {
                    $parts[] = 'パスワード保護を外した';
                }
                // グループは、変わったときだけ書く
                if (array_key_exists('group_ids', $in)) {
                    $before = array_map('intval', q('SELECT group_id FROM bulletin_group_links WHERE bulletin_id = ? ORDER BY group_id', [$id])->fetchAll(PDO::FETCH_COLUMN));
                    $after = array_values(array_unique(array_filter(array_map('intval', is_string($in['group_ids']) ? explode(',', $in['group_ids']) : (array) $in['group_ids']))));
                    sort($after);
                    if ($before !== $after) {
                        $parts[] = trim(audit_group_names($in['group_ids'], true));
                    }
                }
                $detail = implode('　', $parts);
            } elseif ($action === 'bulletin_replace') {
                $new = is_array($_FILES['file']['name'] ?? null) ? '' : (string) ($_FILES['file']['name'] ?? '');
                $detail = ($b ? $b['original_name'] : '') . ' → ' . $new . (!empty($in['reset_reads']) ? '　既読をリセット' : '');
            } elseif ($action === 'bulletin_delete' && $b && $b['password_hash'] !== null) {
                $detail = 'パスワード付きのため完全に削除';
            }
            return [['type' => 'bulletin', 'id' => $id, 'label' => $b ? $b['title'] : "#{$id}"], $detail];
        case 'bulletin_group_create':
            return [['type' => 'bulletin_group', 'label' => trim((string) ($in['name'] ?? ''))], ''];
        case 'bulletin_group_delete':
            $g = q('SELECT name FROM bulletin_groups WHERE id = ?', [$id])->fetchColumn();
            $n = (int) q('SELECT COUNT(*) FROM bulletin_group_links WHERE group_id = ?', [$id])->fetchColumn();
            return [['type' => 'bulletin_group', 'id' => $id, 'label' => $g ?: "#{$id}"], $n ? "{$n}件の資料から外した" : ''];
        case 'bulletin_folder_create':
            return [['type' => 'bulletin_folder', 'label' => trim((string) ($in['name'] ?? ''))], ''];
        case 'bulletin_folder_rename':
        case 'bulletin_folder_delete':
            $fname = q('SELECT name FROM bulletin_folders WHERE id = ?', [$id])->fetchColumn();
            return [['type' => 'bulletin_folder', 'id' => $id, 'label' => $fname ?: "#{$id}"], $action === 'bulletin_folder_rename' ? '→ ' . trim((string) ($in['name'] ?? '')) : ''];
        case 'bulletin_move':
            $mids = array_values(array_filter(array_map('intval', is_string($in['ids'] ?? null) ? explode(',', $in['ids']) : (array) ($in['ids'] ?? []))));
            $to = (int) ($in['folder_id'] ?? 0);
            $toName = $to ? (q('SELECT name FROM bulletin_folders WHERE id = ?', [$to])->fetchColumn() ?: "#{$to}") : 'いちばん上';
            return [['type' => 'bulletin', 'label' => count($mids) . '件'], "移動先：{$toName}"];
        case 'bulletin_settings_save':
            return [['label' => ($in['dir'] ?? '') === '' ? '（標準）' : (string) $in['dir']], ''];
        case 'org_settings_save':
            $parts = [];
            if (array_key_exists('company_name', $in)) {
                $parts[] = '会社名：' . (trim((string) $in['company_name']) === '' ? '（なし）' : trim((string) $in['company_name']));
            }
            if (array_key_exists('operator_scope', $in)) {
                $parts[] = 'オペレーターの見える範囲：' . (($in['operator_scope'] ?? '') === 'office' ? '自分の営業所だけ' : '全体');
            }
            if (array_key_exists('canonical_url', $in)) {
                $parts[] = 'CabLinkのアドレス：' . (trim((string) $in['canonical_url']) === '' ? '（なし）' : trim((string) $in['canonical_url']));
            }
            return [[], implode('　', $parts)];
        case 'office_save':
            $old = $id ? q('SELECT name FROM offices WHERE id = ?', [$id])->fetchColumn() : false;
            return [['type' => 'office', 'id' => $id ?: null, 'label' => trim((string) ($in['name'] ?? ''))], $old !== false ? "名前の変更（{$old} → " . trim((string) ($in['name'] ?? '')) . '）' : '追加'];
        case 'office_delete':
            return [['type' => 'office', 'id' => $id, 'label' => (string) (q('SELECT name FROM offices WHERE id = ?', [$id])->fetchColumn() ?: "#{$id}")], ''];
        case 'office_sort':
            return [[], ''];
        case 'call_contacts_save':
            $list = array_filter((array) ($in['contacts'] ?? []), fn($r) => is_array($r) && trim((string) ($r['label'] ?? '')) !== '');
            return [['label' => '乗務員の「電話する」'], $list ? implode('、', array_map(fn($r) => trim((string) $r['label']) . '（' . trim((string) ($r['tel'] ?? '')) . '）', $list)) : 'なし'];
        case 'settings_save':
            return [[], '保存期間：' . ($in['retention_days'] ?? '') . '日　運行管理側の自動ログアウト：' . ($in['admin_logout_hours'] ?? '') . '時間'];
        case 'work_type_save':
            return [['label' => (string) ($in['name'] ?? '')], '自動ログアウト：' . ($in['logout_hours'] ?? '') . '時間'
                . (isset($in['restraint_hours']) && $in['restraint_hours'] !== '' ? '　最大拘束時間：' . $in['restraint_hours'] . '時間' : '')
                . (array_key_exists('break_alert_hours', $in) ? '　休憩の通知：' . ((float) ($in['break_alert_hours'] ?: 0) > 0 ? $in['break_alert_hours'] . '時間' : 'なし') : '')];
        case 'nippou_settings_save':
            if (isset($in['defs'])) {
                return [['label' => '売上・営業収入の定義'], ''];
            }
            if (!array_key_exists('enabled', $in)) {
                return [['label' => '配車の種類・支払い方法'], ''];
            }
            return [['label' => !empty($in['enabled']) ? '乗務記録を使う' : '乗務記録を使わない'], ''];
        case 'work_type_delete':
            return [['label' => (string) (q('SELECT name FROM work_types WHERE id = ?', [$id])->fetchColumn() ?: "#{$id}")], ''];
        case 'quick_messages_save':
            return [['label' => ($in['audience'] ?? '') === 'admin' ? '運行管理者・オペレーター用' : '乗務員用'], ''];
        case 'radio_update':
            return [[], '無線番号：' . (($in['radio_no'] ?? '') === '' ? '（なし）' : $in['radio_no'])];
        case 'notify_prefs_save':
            return [[], '受け取り：' . ($in['mode'] ?? '')];
    }
    return [[], ''];
}

// 運行管理者：操作ログの一覧（新しい順。before_id より前を limit 件）
function audit_query_parts(array $query): array
{
    $where = ['1 = 1'];
    $params = [];
    if (!empty($query['from']) && preg_match('/^\d{4}-\d{2}-\d{2}$/', (string) $query['from'])) {
        $where[] = 'a.at >= ?';
        $params[] = $query['from'] . ' 00:00:00';
    }
    if (!empty($query['to']) && preg_match('/^\d{4}-\d{2}-\d{2}$/', (string) $query['to'])) {
        $where[] = 'a.at <= ?';
        $params[] = $query['to'] . ' 23:59:59';
    }
    if (!empty($query['category']) && isset(AUDIT_CATEGORIES[$query['category']])) {
        $actions = array_keys(array_filter(AUDIT_ACTIONS, fn($a) => $a[1] === $query['category']));
        $where[] = 'a.action IN (' . placeholders($actions) . ')';
        array_push($params, ...$actions);
    }
    // 操作の種類（URLの action は API の名前に使うので、絞り込みは act で受け取る）
    if (!empty($query['act']) && isset(AUDIT_ACTIONS[$query['act']])) {
        $where[] = 'a.action = ?';
        $params[] = $query['act'];
    }
    if (!empty($query['target_type']) && !empty($query['target_id'])) {
        $where[] = 'a.target_type = ? AND a.target_id = ?';
        $params[] = (string) $query['target_type'];
        $params[] = (int) $query['target_id'];
    }
    $user = trim((string) ($query['user'] ?? ''));
    if ($user !== '') {
        $where[] = '(a.user_code LIKE ? OR a.user_name LIKE ?)';
        $params[] = "%{$user}%";
        $params[] = "%{$user}%";
    }
    $text = trim((string) ($query['q'] ?? ''));
    if ($text !== '') {
        $where[] = '(a.target LIKE ? OR a.detail LIKE ?)';
        $params[] = "%{$text}%";
        $params[] = "%{$text}%";
    }
    return [implode(' AND ', $where), $params];
}

function audit_row(array $r): array
{
    return [
        'id' => (int) $r['id'],
        'at' => $r['at'],
        'user_code' => $r['user_code'],
        'user_name' => $r['user_name'],
        'role' => $r['role'],
        'action' => $r['action'],
        'action_label' => AUDIT_ACTIONS[$r['action']][0] ?? $r['action'],
        'category' => AUDIT_ACTIONS[$r['action']][1] ?? '',
        'target_type' => $r['target_type'],
        'target_id' => $r['target_id'] === null ? null : (int) $r['target_id'],
        'target' => $r['target'],
        'bulletin_no' => isset($r['bulletin_no']) ? (int) $r['bulletin_no'] : null,
        'detail' => $r['detail'],
        'ip' => $r['ip'],
        'ua' => $r['ua'],
        'office' => $r['office'] ?? null,
    ];
}

function audit_logs(array $query): array
{
    require_admin();
    [$where, $params] = audit_query_parts($query);
    $before = (int) ($query['before_id'] ?? 0);
    if ($before > 0) {
        $where .= ' AND a.id < ?';
        $params[] = $before;
    }
    $limit = max(1, min(500, (int) ($query['limit'] ?? 200)));
    $rows = q("SELECT a.*, bl.doc_no AS bulletin_no FROM audit_logs a LEFT JOIN bulletins bl ON a.target_type = 'bulletin' AND bl.id = a.target_id WHERE {$where} ORDER BY a.id DESC LIMIT " . ($limit + 1), $params)->fetchAll();
    $more = count($rows) > $limit;
    return [
        'logs' => array_map('audit_row', array_slice($rows, 0, $limit)),
        'more' => $more,
        'categories' => AUDIT_CATEGORIES,
        'actions' => array_map(fn($a) => ['label' => $a[0], 'category' => $a[1]], AUDIT_ACTIONS),
        'keep_days' => AUDIT_KEEP_DAYS,
    ];
}

// CSV（Excelで開けるよう BOM付き UTF-8）。条件に合うものを最大5万件
function audit_csv(array $query): void
{
    $s = require_admin();
    [$where, $params] = audit_query_parts($query);
    $rows = q("SELECT a.*, bl.doc_no AS bulletin_no FROM audit_logs a LEFT JOIN bulletins bl ON a.target_type = 'bulletin' AND bl.id = a.target_id WHERE {$where} ORDER BY a.id DESC LIMIT 50000", $params)->fetchAll();
    $role = ['admin' => '運行管理者', 'operator' => 'オペレーター', 'crew' => '乗務員'];
    $out = fopen('php://temp', 'w+');
    fwrite($out, "\xEF\xBB\xBF");
    fputcsv($out, ['日時', '乗務員CD', '氏名', '区分', '営業所', '操作', '対象', '内容', 'IPアドレス', '端末']);
    foreach ($rows as $r) {
        fputcsv($out, [$r['at'], $r['user_code'], $r['user_name'], $role[$r['role']] ?? ($r['role'] ?? ''), $r['office'] ?? '',
            AUDIT_ACTIONS[$r['action']][0] ?? $r['action'],
            (isset($r['bulletin_no']) ? 'No.' . sprintf('%04d', $r['bulletin_no']) . ' ' : '') . $r['target'], $r['detail'], $r['ip'], $r['ua']]);
    }
    rewind($out);
    $csv = stream_get_contents($out);
    fclose($out);
    header('Content-Type: text/csv; charset=utf-8');
    header("Content-Disposition: attachment; filename*=UTF-8''" . rawurlencode('操作ログ_' . date('Ymd-His') . '.csv'));
    header('Cache-Control: private, no-store');
    echo $csv;
}

function purge_old_audit_logs(): int
{
    return q('DELETE FROM audit_logs WHERE at < ?', [now('-' . AUDIT_KEEP_DAYS . ' days')])->rowCount();
}
