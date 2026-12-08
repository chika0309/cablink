<?php
declare(strict_types=1);

// 掲示資料：点呼場などで掲示した画像・PDFを、あとから見返せるようにする。
// ・登録・編集・削除・元に戻す：運行管理者だけ
// ・見る・ダウンロード：乗務員とオペレーター（公開中のものだけ）。運行管理者は公開前・終了したものも見られる
// ・ファイルは保存先フォルダ（設定で変更可）の「登録年/月」フォルダに置く。削除・期限切れで「trash/登録年/月」へ移す
//   ごみ箱のファイルは手作業で消す（プログラムでは消さない）。ごみ箱にあるうちは「元に戻す」で戻せる
// ・ブラウザから直接は開けない場所に置き、api.php を通して、ログインした人にだけ渡す

const BULLETIN_TYPES = [
    'jpg' => 'image/jpeg', 'jpeg' => 'image/jpeg', 'png' => 'image/png', 'webp' => 'image/webp', 'pdf' => 'application/pdf',
];
const BULLETIN_MAX_FILES = 10;      // 1回に登録できるファイル数
const BULLETIN_NEW_DAYS = 3;        // 公開からこの日数は「NEW」
const BULLETIN_RESTORE_DAYS = 7;    // 期限切れを元に戻したときの、新しい削除予定（今から何日後）
// パスワード付きの資料：パスワードが合ったときに渡す「閲覧用の合い言葉」の有効時間。開くたびにパスワードを入れてもらう
const BULLETIN_TOKEN_MINUTES = 10;
// パスワード付きの資料（個人情報を含むもの）は、削除・期限切れでごみ箱に残さず、ファイルを完全に消す（deleted_reason が purged_…）

function bulletin_protected(array $b): bool
{
    return ($b['password_hash'] ?? null) !== null;
}

function bulletin_purged(array $b): bool
{
    return str_starts_with((string) ($b['deleted_reason'] ?? ''), 'purged');
}

// ---- 資料番号（0001〜9999） ----
// 前に付けた番号の次から順に、使っていない番号を割り当てる。9999 の次は 1 に戻る。
// 「使っている」＝一覧にある資料と、ごみ箱にある資料（元に戻せるため）。完全に削除した資料（パスワード付き）の番号は空く
const BULLETIN_NO_MAX = 9999;

function bulletin_no_text(array $b): string
{
    return sprintf('%04d', (int) ($b['doc_no'] ?? 0));
}

function bulletin_next_no(): int
{
    $used = array_flip(array_map('intval', q(
        "SELECT doc_no FROM bulletins WHERE doc_no IS NOT NULL AND (deleted_reason IS NULL OR deleted_reason NOT LIKE 'purged%')"
    )->fetchAll(PDO::FETCH_COLUMN)));
    if (count($used) >= BULLETIN_NO_MAX) {
        throw new ApiError('資料番号（0001〜9999）が空いていません。使わない資料を削除してください');
    }
    $n = (int) setting('bulletin_last_no', '0');
    do {
        $n = $n >= BULLETIN_NO_MAX ? 1 : $n + 1;
    } while (isset($used[$n]));
    // 登録の途中（トランザクションの中）で呼ぶので、set_setting は使わずに直接書く
    q('DELETE FROM settings WHERE setting_key = ?', ['bulletin_last_no']);
    q('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)', ['bulletin_last_no', (string) $n]);
    return $n;
}

// 合い言葉の署名に使う、このサーバーだけの秘密の値（最初に使うときに作る）
function app_secret(): string
{
    $s = setting('app_secret');
    if ($s === '') {
        $s = bin2hex(random_bytes(32));
        set_setting('app_secret', $s);
    }
    return $s;
}

function bulletin_token(int $bulletinId, int $userId): string
{
    $exp = time() + BULLETIN_TOKEN_MINUTES * 60;
    $payload = "{$bulletinId}.{$userId}.{$exp}";
    return $payload . '.' . hash_hmac('sha256', $payload, app_secret());
}

function bulletin_token_ok(string $token, int $bulletinId, int $userId): bool
{
    $parts = explode('.', $token);
    if (count($parts) !== 4) {
        return false;
    }
    [$b, $u, $exp, $sig] = $parts;
    return (int) $b === $bulletinId && (int) $u === $userId && (int) $exp >= time()
        && hash_equals(hash_hmac('sha256', "{$b}.{$u}.{$exp}", app_secret()), $sig);
}

// パスワード付きの資料を開く：パスワードが合えば、閲覧用の合い言葉を返す。違えば記録して断る
// （3回までの制限は画面側。ロックはしない。失敗は操作ログに残り、運行管理者が確かめられる）
function bulletin_unlock(array $in): array
{
    $s = require_auth();
    $id = (int) ($in['id'] ?? 0);
    $b = q('SELECT * FROM bulletins WHERE id = ?', [$id])->fetch();
    $status = $b ? bulletin_status($b, now()) : '';
    if (!$b || ($s['role'] === 'admin' ? $b['deleted_at'] !== null : $status !== 'published')) {
        throw new ApiError(bulletin_unavailable_message($status), 404);
    }
    if (bulletin_protected($b) && !password_verify((string) ($in['password'] ?? ''), $b['password_hash'])) {
        if (function_exists('audit_log')) {
            audit_log('bulletin_unlock_failed', $s, ['type' => 'bulletin', 'id' => $id, 'label' => $b['title']]);
        }
        throw new ApiError('パスワードが違います', 400);
    }
    if (function_exists('audit_log') && bulletin_protected($b)) {
        audit_log('bulletin_unlock', $s, ['type' => 'bulletin', 'id' => $id, 'label' => $b['title']]);
    }
    return ['token' => bulletin_token($id, (int) $s['id']), 'minutes' => BULLETIN_TOKEN_MINUTES];
}

// ---- 保存先フォルダ ----
function bulletin_default_dir(): string
{
    return cfg('storage_dir') . '/bulletins';
}

function bulletin_dir(): string
{
    $dir = setting('bulletin_dir');
    return $dir !== '' ? $dir : bulletin_default_dir();
}

// 保存先として使えるか確かめる（無ければ作る）。公開フォルダ（ブラウザから開ける場所）の中は使わせない
function validate_bulletin_dir(string $dir): string
{
    $dir = rtrim(str_replace('\\', '/', trim($dir)), '/');
    if ($dir === '' || !preg_match('#^(/|[A-Za-z]:/)#', $dir)) {
        throw new ApiError('保存先は「/」から始まるフォルダのパス（絶対パス）で指定してください');
    }
    if (strlen($dir) > 240) {
        throw new ApiError('保存先のパスが長すぎます');
    }
    if (str_contains($dir, '/../') || str_ends_with($dir, '/..')) {
        throw new ApiError('保存先に「..」は使えません');
    }
    // フォルダを作る前に、公開フォルダの中でないか確かめる（まだ無いフォルダは、ある所までさかのぼって実際の場所を調べる）
    $probe = $dir;
    $rest = '';
    while (!file_exists($probe) && dirname($probe) !== $probe) {
        $rest = '/' . basename($probe) . $rest;
        $probe = dirname($probe);
    }
    $resolved = rtrim(str_replace('\\', '/', (string) realpath($probe)), '/') . $rest;
    $docRoot = str_replace('\\', '/', (string) realpath((string) ($_SERVER['DOCUMENT_ROOT'] ?? '')));
    $publicRoots = array_filter([$docRoot, str_replace('\\', '/', (string) realpath(dirname(__DIR__) . '/public'))]);
    foreach ($publicRoots as $root) {
        $root = rtrim($root, '/');
        if ($root !== '' && ($resolved === $root || str_starts_with($resolved . '/', $root . '/'))) {
            throw new ApiError('公開フォルダ（ブラウザから開ける場所）の中は保存先にできません');
        }
    }
    if (!is_dir($dir) && !@mkdir($dir, 0775, true)) {
        throw new ApiError("フォルダを作れませんでした：{$dir}");
    }
    $real = str_replace('\\', '/', (string) realpath($dir));
    if (!is_writable($real)) {
        throw new ApiError("フォルダに書き込めません：{$dir}");
    }
    return $real;
}

function bulletin_settings(): array
{
    require_admin();
    return ['dir' => bulletin_dir(), 'default_dir' => bulletin_default_dir()];
}

function save_bulletin_settings(array $in): array
{
    require_admin();
    $raw = trim((string) ($in['dir'] ?? ''));
    $dir = $raw === '' ? validate_bulletin_dir(bulletin_default_dir()) : validate_bulletin_dir($raw);
    set_setting('bulletin_dir', $raw === '' ? '' : $dir);
    return ['dir' => bulletin_dir()];
}

// ---- 表示用 ----
// $page：PDFをページごとの画像にした資料のページ番号（1から）。rel_path は1ページ目（…_p1.png）
function bulletin_path(array $b, bool $trash = false, int $page = 1): string
{
    $rel = $b['rel_path'];
    if ((int) ($b['page_count'] ?? 1) > 1 && $page > 1) {
        $rel = preg_replace('/_p1\.(\w+)$/', "_p{$page}.$1", $rel);
    }
    return rtrim($b['base_dir'], '/') . ($trash ? '/trash/' : '/') . $rel;
}

// その資料のファイルすべて（ページごとの画像なら全ページ）
function bulletin_paths(array $b, bool $trash = false): array
{
    return array_map(fn($p) => bulletin_path($b, $trash, $p), range(1, max(1, (int) ($b['page_count'] ?? 1))));
}

// 保存しているファイルの拡張子（PDFを画像にしたものは png）
function bulletin_ext(array $b): string
{
    return strtolower(pathinfo($b['rel_path'], PATHINFO_EXTENSION));
}

// 状態：scheduled（公開前）／published（公開中）／ended（期限切れ）／deleted（削除）
function bulletin_status(array $b, string $now): string
{
    if ($b['deleted_at'] !== null) {
        return in_array($b['deleted_reason'], ['expired', 'purged_expired'], true) ? 'ended' : 'deleted';
    }
    if ($b['expire_at'] !== null && $b['expire_at'] <= $now) {
        return 'ended';
    }
    if (($b['paused_at'] ?? null) !== null) {
        return 'paused'; // 一時停止中（公開前・公開中のどちらでも止められる。削除予定日時は止めない）
    }
    return $b['publish_at'] > $now ? 'scheduled' : 'published';
}

// 乗務員・オペレーターが見られないときの理由
function bulletin_unavailable_message(string $status, ?array $b = null): string
{
    return match ($status) {
        'scheduled' => 'この資料はまだ公開されていません' . ($b ? '（公開 ' . substr($b['publish_at'], 0, 16) . '）' : ''),
        'paused' => 'この資料は一時停止中です（運行管理者が公開を止めています）',
        default => 'この資料は公開を終了しました',
    };
}

// ---- 乗務員：新しい掲示資料のお知らせ（アプリを開いたとき・ログインしたとき） ----
// 前に知らせた日時より後に追加（公開）・更新（ファイル差し替え）された、公開中でまだ開いていない資料。
// 一度も知らせていない人は、ここ BULLETIN_NEW_DAYS 日の分だけ（昔の資料までまとめて知らせない）
function bulletin_notice(): array
{
    $s = require_auth();
    if ($s['role'] !== 'crew') {
        return ['items' => []];
    }
    $now = now();
    $since = q('SELECT bulletin_notice_at FROM users WHERE id = ?', [$s['id']])->fetchColumn()
        ?: date('Y-m-d H:i:s', strtotime($now) - BULLETIN_NEW_DAYS * 86400);
    $rows = q(
        "SELECT b.id, b.title, b.publish_at, b.replaced_at FROM bulletins b
         WHERE b.deleted_at IS NULL AND b.paused_at IS NULL AND b.publish_at <= ? AND (b.expire_at IS NULL OR b.expire_at > ?)
           AND (b.publish_at > ? OR (b.replaced_at IS NOT NULL AND b.replaced_at > ?))
           AND NOT EXISTS (SELECT 1 FROM bulletin_reads r WHERE r.bulletin_id = b.id AND r.user_id = ?)
         ORDER BY b.publish_at DESC, b.id DESC",
        [$now, $now, $since, $since, $s['id']]
    )->fetchAll();
    return ['items' => array_map(fn($b) => [
        'id' => (int) $b['id'],
        'title' => $b['title'],
        'updated' => $b['replaced_at'] !== null && $b['replaced_at'] > $since && $b['publish_at'] <= $since,
    ], $rows)];
}

// 知らせたことを記録する（以後、同じ資料は知らせない）
function bulletin_notice_seen(): array
{
    $s = require_auth();
    if ($s['role'] === 'crew') {
        q('UPDATE users SET bulletin_notice_at = ? WHERE id = ?', [now(), $s['id']]);
    }
    return [];
}

// 一時停止・再開（運行管理者）。paused が 1 なら止め、0 なら再開する。資料番号・リンク・既読はそのまま
function pause_bulletin(array $in): array
{
    require_admin();
    $b = q('SELECT * FROM bulletins WHERE id = ? AND deleted_at IS NULL', [(int) ($in['id'] ?? 0)])->fetch();
    $now = now();
    if (!$b || bulletin_status($b, $now) === 'ended') {
        throw new ApiError('資料が見つかりません（削除・期限切れの可能性があります）', 404);
    }
    $pause = !empty($in['paused']);
    if ($pause && $b['paused_at'] === null) {
        q('UPDATE bulletins SET paused_at = ? WHERE id = ?', [$now, $b['id']]);
        $b['paused_at'] = $now;
    } elseif (!$pause && $b['paused_at'] !== null) {
        q('UPDATE bulletins SET paused_at = NULL WHERE id = ?', [$b['id']]);
        $b['paused_at'] = null;
    }
    return ['status' => bulletin_status($b, $now)];
}

// ---- グループ（資料の種類。1つの資料に BULLETIN_GROUPS_PER_DOC 個まで） ----
const BULLETIN_GROUP_MAX = 30;        // 作れるグループの数
const BULLETIN_GROUPS_PER_DOC = 2;    // 1つの資料に付けられるグループの数
const BULLETIN_GROUP_NAME_MAX = 20;
const BULLETIN_GROUP_COLORS = 8;      // 色は作った順に 0〜7 を順に割り当てる（画面側に色の一覧がある）

// すべてのグループ（作った順）。count は、一覧・ごみ箱にある資料（完全に削除したものを除く）のうち、そのグループが付いている数
function bulletin_groups_all(): array
{
    $rows = q(
        "SELECT g.id, g.name, g.color,
                (SELECT COUNT(*) FROM bulletin_group_links l JOIN bulletins b ON b.id = l.bulletin_id
                  WHERE l.group_id = g.id AND (b.deleted_reason IS NULL OR b.deleted_reason NOT LIKE 'purged%')) AS cnt
         FROM bulletin_groups g ORDER BY g.id"
    )->fetchAll();
    return array_map(fn($g) => ['id' => (int) $g['id'], 'name' => $g['name'], 'color' => (int) $g['color'], 'count' => (int) $g['cnt']], $rows);
}

// 資料ごとのグループ：[資料id => [['id','name','color'], …]]
function bulletin_group_map(array $ids): array
{
    $ids = array_values(array_unique(array_map('intval', $ids)));
    if (!$ids) {
        return [];
    }
    $map = [];
    foreach (array_chunk($ids, 500) as $chunk) {
        $rows = q(
            'SELECT l.bulletin_id, g.id, g.name, g.color FROM bulletin_group_links l JOIN bulletin_groups g ON g.id = l.group_id
             WHERE l.bulletin_id IN (' . placeholders($chunk) . ') ORDER BY g.id',
            $chunk
        )->fetchAll();
        foreach ($rows as $r) {
            $map[(int) $r['bulletin_id']][] = ['id' => (int) $r['id'], 'name' => $r['name'], 'color' => (int) $r['color']];
        }
    }
    return $map;
}

// 画面から来たグループの指定（配列か「1,2」）を確かめる
function bulletin_group_ids_input(mixed $raw): array
{
    if (is_string($raw)) {
        $raw = $raw === '' ? [] : explode(',', $raw);
    }
    $ids = array_values(array_unique(array_filter(array_map('intval', (array) ($raw ?? [])), fn($v) => $v > 0)));
    if (count($ids) > BULLETIN_GROUPS_PER_DOC) {
        throw new ApiError('グループは1つの資料に' . BULLETIN_GROUPS_PER_DOC . 'つまでです');
    }
    if ($ids && (int) q('SELECT COUNT(*) FROM bulletin_groups WHERE id IN (' . placeholders($ids) . ')', $ids)->fetchColumn() !== count($ids)) {
        throw new ApiError('選んだグループが見つかりません（削除された可能性があります）。選び直してください');
    }
    return $ids;
}

function bulletin_set_groups(int $bulletinId, array $groupIds): void
{
    q('DELETE FROM bulletin_group_links WHERE bulletin_id = ?', [$bulletinId]);
    foreach ($groupIds as $gid) {
        q('INSERT INTO bulletin_group_links (bulletin_id, group_id) VALUES (?, ?)', [$bulletinId, $gid]);
    }
}

function bulletin_group_name_input(mixed $raw): string
{
    $name = trim(preg_replace('/\s+/u', ' ', (string) ($raw ?? '')) ?? '');
    if ($name === '') {
        throw new ApiError('グループ名を入力してください');
    }
    if (mb_strlen($name) > BULLETIN_GROUP_NAME_MAX) {
        throw new ApiError('グループ名は' . BULLETIN_GROUP_NAME_MAX . '文字以内にしてください');
    }
    return $name;
}

function bulletin_groups(): array
{
    require_auth();
    return ['groups' => bulletin_groups_all(), 'max' => BULLETIN_GROUP_MAX, 'per_doc' => BULLETIN_GROUPS_PER_DOC];
}

function create_bulletin_group(array $in): array
{
    require_admin();
    $name = bulletin_group_name_input($in['name'] ?? '');
    $all = bulletin_groups_all();
    foreach ($all as $g) {
        if (mb_strtolower($g['name']) === mb_strtolower($name)) {
            throw new ApiError("「{$g['name']}」というグループはもうあります");
        }
    }
    if (count($all) >= BULLETIN_GROUP_MAX) {
        throw new ApiError('グループは' . BULLETIN_GROUP_MAX . '個までです。使っていないグループを削除してから追加してください');
    }
    $last = q('SELECT color FROM bulletin_groups ORDER BY id DESC LIMIT 1')->fetchColumn();
    $color = $last === false ? 0 : ((int) $last + 1) % BULLETIN_GROUP_COLORS;
    q('INSERT INTO bulletin_groups (name, color, created_at) VALUES (?, ?, ?)', [$name, $color, now()]);
    return ['group' => ['id' => (int) db()->lastInsertId(), 'name' => $name, 'color' => $color, 'count' => 0]];
}

// グループを削除する。付いていた資料はそのまま残し、グループだけを外す
function delete_bulletin_group(array $in): array
{
    require_admin();
    $id = (int) ($in['id'] ?? 0);
    if (!q('SELECT 1 FROM bulletin_groups WHERE id = ?', [$id])->fetchColumn()) {
        throw new ApiError('グループが見つかりません（削除された可能性があります）', 404);
    }
    db()->beginTransaction();
    try {
        $removed = q('DELETE FROM bulletin_group_links WHERE group_id = ?', [$id])->rowCount();
        q('DELETE FROM bulletin_groups WHERE id = ?', [$id]);
        db()->commit();
    } catch (Throwable $e) {
        db()->rollBack();
        throw $e;
    }
    return ['removed' => $removed];
}

function bulletin_row(array $b, string $now, bool $admin, int $crewTotal, array $groups = []): array
{
    $row = [
        'id' => (int) $b['id'],
        'no' => (int) ($b['doc_no'] ?? 0),
        'title' => $b['title'],
        'memo' => $b['memo'],
        'kind' => $b['mime'] === 'application/pdf' ? 'pdf' : 'image',
        'ext' => bulletin_ext($b),
        'size' => (int) $b['size_bytes'],
        'publish_at' => $b['publish_at'],
        'expire_at' => $b['expire_at'],
        'status' => bulletin_status($b, $now),
        'paused_at' => $b['paused_at'] ?? null,
        'is_new' => $b['publish_at'] > date('Y-m-d H:i:s', strtotime($now) - BULLETIN_NEW_DAYS * 86400),
        // ファイルを差し替えてから BULLETIN_NEW_DAYS 日は「更新」と出す
        'replaced_at' => $b['replaced_at'] ?? null,
        'is_updated' => ($b['replaced_at'] ?? null) !== null && $b['replaced_at'] > date('Y-m-d H:i:s', strtotime($now) - BULLETIN_NEW_DAYS * 86400),
        'protected' => bulletin_protected($b),
        'pages' => max(1, (int) ($b['page_count'] ?? 1)),
        'from_pdf' => str_ends_with(strtolower($b['original_name']), '.pdf') && $b['mime'] !== 'application/pdf',
        'groups' => $groups,
        'folder_id' => isset($b['folder_id']) && $b['folder_id'] !== null ? (int) $b['folder_id'] : null,
    ];
    if ($admin) {
        $row['purged'] = bulletin_purged($b);
        $row['pw_failures'] = bulletin_protected($b) || bulletin_purged($b)
            ? (int) q("SELECT COUNT(*) FROM audit_logs WHERE action = 'bulletin_unlock_failed' AND target_type = 'bulletin' AND target_id = ?", [$b['id']])->fetchColumn()
            : 0;
        $row += [
            'original_name' => $b['original_name'],
            'created_by_name' => $b['created_by_name'],
            'updated_by_name' => $b['updated_by_name'],
            'created_at' => $b['created_at'],
            'updated_at' => $b['updated_at'],
            'deleted_at' => $b['deleted_at'],
            'path' => bulletin_path($b, $b['deleted_at'] !== null),
            'in_trash' => $b['deleted_at'] !== null && !bulletin_purged($b) && is_file(bulletin_path($b, true)),
            'read_count' => (int) ($b['read_count'] ?? 0),
            'crew_total' => $crewTotal,
        ];
    }
    return $row;
}

// 一覧。乗務員・オペレーターは公開中だけ。運行管理者は scope=active（公開前＋公開中）／ended（終了・削除済み）
function bulletins(array $query): array
{
    $s = require_auth();
    $admin = $s['role'] === 'admin';
    $now = now();
    if ($admin && ($query['scope'] ?? '') === 'ended') {
        $where = '(b.deleted_at IS NOT NULL OR (b.expire_at IS NOT NULL AND b.expire_at <= ?))';
        $params = [$now];
    } elseif ($admin) {
        $where = 'b.deleted_at IS NULL AND (b.expire_at IS NULL OR b.expire_at > ?)';
        $params = [$now];
    } else {
        $where = 'b.deleted_at IS NULL AND b.paused_at IS NULL AND b.publish_at <= ? AND (b.expire_at IS NULL OR b.expire_at > ?)';
        $params = [$now, $now];
    }
    $rows = q(
        "SELECT b.*, (SELECT COUNT(*) FROM bulletin_reads r JOIN users u ON u.id = r.user_id
                       WHERE r.bulletin_id = b.id AND u.role = 'crew') AS read_count
         FROM bulletins b WHERE {$where} ORDER BY b.publish_at DESC, b.id DESC LIMIT 500",
        $params
    )->fetchAll();
    $crewTotal = $admin ? (int) q("SELECT COUNT(*) FROM users WHERE role = 'crew' AND is_active = 1")->fetchColumn() : 0;
    $groups = bulletin_group_map(array_column($rows, 'id'));
    return [
        'bulletins' => array_map(fn($b) => bulletin_row($b, $now, $admin, $crewTotal, $groups[(int) $b['id']] ?? []), $rows),
        'groups' => bulletin_groups_all(),
        'folders' => bulletin_folders_all(),
        'folder_depth' => BULLETIN_FOLDER_DEPTH,
        'group_max' => BULLETIN_GROUP_MAX,
        'groups_per_doc' => BULLETIN_GROUPS_PER_DOC,
        'now' => $now,
    ];
}

// 1件（リンクから開いたとき）。見られないものは理由を返す
function bulletin_info(int $id): array
{
    $s = require_auth();
    $b = q('SELECT * FROM bulletins WHERE id = ?', [$id])->fetch();
    $now = now();
    if (!$b) {
        throw new ApiError('資料が見つかりません', 404);
    }
    $status = bulletin_status($b, $now);
    if ($s['role'] !== 'admin' && $status !== 'published') {
        throw new ApiError(bulletin_unavailable_message($status, $b), 404);
    }
    return ['bulletin' => bulletin_row($b, $now, $s['role'] === 'admin', 0, bulletin_group_map([$b['id']])[(int) $b['id']] ?? [])];
}

// 見られる資料を取り出す（乗務員・オペレーターは公開中だけ、運行管理者は削除されていないもの）。
// パスワード付きは、運行管理者以外は閲覧用の合い言葉（bulletin_unlock で受け取る）が必要
function bulletin_for_view(array $s, int $id, string $token = ''): array
{
    $b = q('SELECT * FROM bulletins WHERE id = ?', [$id])->fetch();
    if (!$b) {
        throw new ApiError('資料が見つかりません', 404);
    }
    $status = bulletin_status($b, now());
    $ok = $s['role'] === 'admin' ? $b['deleted_at'] === null : $status === 'published';
    if (!$ok) {
        throw new ApiError(bulletin_unavailable_message($status), 404);
    }
    if (bulletin_protected($b) && $s['role'] !== 'admin' && !bulletin_token_ok($token, (int) $b['id'], (int) $s['id'])) {
        throw new ApiError('パスワードを入力してから開いてください（時間がたった場合は、もう一度開いてください）', 403);
    }
    if (!is_file(bulletin_path($b))) {
        throw new ApiError('資料のファイルが見つかりません（保存先を確認してください）', 404);
    }
    return $b;
}

function mark_bulletin_read(array $s, int $id): void
{
    if ($s['role'] !== 'crew') {
        return;
    }
    if (!q('SELECT 1 FROM bulletin_reads WHERE bulletin_id = ? AND user_id = ?', [$id, $s['id']])->fetchColumn()) {
        q('INSERT INTO bulletin_reads (bulletin_id, user_id, read_at) VALUES (?, ?, ?)', [$id, $s['id'], now()]);
    }
}

// ダウンロード用のファイル名：タイトル＋元の拡張子（使えない文字は置き換える）
function bulletin_download_name(array $b): string
{
    $name = preg_replace('/[\\\\\/:*?"<>|\x00-\x1F]/u', '_', $b['title']) ?: 'document';
    $ext = bulletin_ext($b);
    return str_ends_with(strtolower($name), ".{$ext}") ? $name : "{$name}.{$ext}";
}

function bulletin_file(int $id, bool $download, string $token = '', int $page = 1): void
{
    $s = require_auth();
    $b = bulletin_for_view($s, $id, $token);
    $pages = max(1, (int) ($b['page_count'] ?? 1));
    $page = max(1, min($pages, $page));
    $watermark = bulletin_protected($b) && $s['role'] !== 'admin';
    // パスワード付きは、運行管理者以外は「見るだけ」（保存用の渡し方はしない）
    if ($watermark) {
        $download = false;
    }
    if ($page === 1) {
        mark_bulletin_read($s, (int) $b['id']);
        if (function_exists('audit_log')) {
            audit_log($download ? 'bulletin_download' : 'bulletin_view', $s, ['type' => 'bulletin', 'id' => (int) $b['id'], 'label' => $b['title']],
                $watermark ? '透かし入りで表示' : '');
        }
    }
    // 運行管理者が、ページごとの画像にした資料をダウンロード → 全ページをZIPで
    if ($download && $pages > 1) {
        bulletin_send_zip([$b], 'No' . bulletin_no_text($b) . '_' . pathinfo(bulletin_download_name($b), PATHINFO_FILENAME) . '.zip');
        return;
    }
    $path = bulletin_path($b, false, $page);
    if (!is_file($path)) {
        throw new ApiError('資料のファイルが見つかりません', 404);
    }
    if ($watermark) {
        bulletin_output_watermarked($b, $path, $s);
        return;
    }
    header('Content-Type: ' . $b['mime']);
    header('Content-Length: ' . filesize($path));
    header(($download ? 'Content-Disposition: attachment' : 'Content-Disposition: inline') . "; filename*=UTF-8''" . rawurlencode(bulletin_download_name($b)));
    header('X-Content-Type-Options: nosniff');
    header('Cache-Control: private, max-age=600');
    readfile($path);
}

// 選んだ資料をまとめて ZIP でダウンロードする
function bulletin_zip(string $idsRaw): void
{
    $s = require_auth();
    $ids = array_slice(array_values(array_unique(array_filter(array_map('intval', explode(',', $idsRaw))))), 0, 100);
    if (!$ids) {
        throw new ApiError('ダウンロードする資料を選んでください');
    }
    if (!class_exists('ZipArchive')) {
        throw new ApiError('このサーバーでは、まとめてダウンロードを使えません', 500);
    }
    $list = [];
    foreach ($ids as $id) {
        try {
            $list[] = bulletin_for_view($s, $id);
        } catch (ApiError $e) {
            continue; // 公開が終わったもの・パスワード付きのもの（運行管理者以外）は入れない
        }
    }
    if (!$list) {
        throw new ApiError('ダウンロードできる資料がありません（公開が終わった可能性があります）', 404);
    }
    foreach ($list as $b) {
        mark_bulletin_read($s, (int) $b['id']);
    }
    if (function_exists('audit_log')) {
        audit_log('bulletin_zip', $s, ['type' => 'bulletin', 'label' => implode('、', array_map(fn($b) => 'No.' . bulletin_no_text($b) . " {$b['title']}", $list))], count($list) . '件');
    }
    bulletin_send_zip($list, '掲示資料_' . date('Ymd-His') . '.zip');
}

// 資料をZIPにまとめて送る。ページごとの画像にした資料は「タイトル_p1.png」…のように全ページを入れる
function bulletin_send_zip(array $list, string $fileName): void
{
    if (!class_exists('ZipArchive')) {
        throw new ApiError('このサーバーでは、まとめてダウンロードを使えません', 500);
    }
    $tmp = tempnam(sys_get_temp_dir(), 'bltn');
    $zip = new ZipArchive();
    if ($zip->open($tmp, ZipArchive::OVERWRITE) !== true) {
        throw new ApiError('ZIPファイルを作れませんでした', 500);
    }
    $used = [];
    foreach ($list as $b) {
        $name = bulletin_download_name($b);
        $base = pathinfo($name, PATHINFO_FILENAME);
        $ext = pathinfo($name, PATHINFO_EXTENSION);
        $pages = bulletin_paths($b);
        foreach ($pages as $i => $path) {
            $entry = count($pages) > 1 ? "{$base}_p" . ($i + 1) . ".{$ext}" : $name;
            $eb = pathinfo($entry, PATHINFO_FILENAME);
            for ($n = 2; isset($used[mb_strtolower($entry)]); $n++) {
                $entry = "{$eb} ({$n}).{$ext}";
            }
            $used[mb_strtolower($entry)] = true;
            if (is_file($path)) {
                $zip->addFile($path, $entry);
            }
        }
    }
    $zip->close();
    header('Content-Type: application/zip');
    header('Content-Length: ' . filesize($tmp));
    header("Content-Disposition: attachment; filename*=UTF-8''" . rawurlencode($fileName));
    header('Cache-Control: private, no-store');
    readfile($tmp);
    @unlink($tmp);
}

// ---- 透かし（パスワード付きの画像を、運行管理者以外に見せるとき） ----
// 「乗務員CD 氏名 日時」を画像全体に薄く斜めに焼き込み、下に帯で同じ内容を入れてから渡す（保存した元の画像は変えない）。
// スクリーンショットや撮影は止められないが、誰がいつ見たものか分かるようにして持ち出しを防ぐ
const BULLETIN_WATERMARK_MAX = 2000; // 長い辺をこの大きさまで縮めてから焼き込む

function bulletin_watermark_font(): ?string
{
    foreach ([
        '/usr/share/fonts/vlgothic/VL-PGothic-Regular.ttf', '/usr/share/fonts/vlgothic/VL-Gothic-Regular.ttf',
        '/usr/share/fonts/google-droid/DroidSansJapanese.ttf', '/usr/share/fonts/google-droid/DroidSansFallback.ttf',
        'C:/Windows/Fonts/meiryo.ttc', 'C:/Windows/Fonts/msgothic.ttc', 'C:/Windows/Fonts/YuGothM.ttc',
    ] as $f) {
        if (is_file($f)) {
            return $f;
        }
    }
    return null;
}

function bulletin_output_watermarked(array $b, string $path, array $viewer): void
{
    if (!function_exists('imagecreatefromstring')) {
        throw new ApiError('このサーバーでは透かしを入れられないため、表示できません', 500);
    }
    $src = @imagecreatefromstring((string) file_get_contents($path));
    if (!$src) {
        throw new ApiError('画像を読み込めませんでした', 500);
    }
    $w = imagesx($src);
    $h = imagesy($src);
    $scale = min(1, BULLETIN_WATERMARK_MAX / max($w, $h));
    if ($scale < 1) {
        $nw = (int) round($w * $scale);
        $nh = (int) round($h * $scale);
        $dst = imagecreatetruecolor($nw, $nh);
        imagecopyresampled($dst, $src, 0, 0, 0, 0, $nw, $nh, $w, $h);
        imagedestroy($src);
        $src = $dst;
        [$w, $h] = [$nw, $nh];
    } elseif (!imageistruecolor($src)) {
        imagepalettetotruecolor($src);
    }
    imagealphablending($src, true);
    $text = "{$viewer['code']} {$viewer['name']}  " . date('Y/m/d H:i') . '  No.' . bulletin_no_text($b);
    $font = bulletin_watermark_font();
    $size = max(12, (int) round(min($w, $h) / 28));
    $faint = imagecolorallocatealpha($src, 120, 120, 120, 96);   // 薄い灰色（透明度 0〜127）
    $faint2 = imagecolorallocatealpha($src, 255, 255, 255, 100);
    if ($font !== null) {
        // 斜めに繰り返し並べる（どこを切り取っても入るように）
        $stepX = (int) ($size * mb_strlen($text) * 0.75);
        $stepY = $size * 5;
        for ($y = -$h; $y < $h * 2; $y += $stepY) {
            for ($x = -$w; $x < $w * 2; $x += $stepX) {
                imagettftext($src, $size, 25, $x + 1, $y + 1, $faint2, $font, $text);
                imagettftext($src, $size, 25, $x, $y, $faint, $font, $text);
            }
        }
    } else {
        for ($y = 0; $y < $h; $y += 40) {
            for ($x = ($y / 40 % 2) * 120; $x < $w; $x += 360) {
                imagestring($src, 3, $x, $y, $viewer['code'] . ' ' . date('Y/m/d H:i'), $faint);
            }
        }
    }
    // 下の帯：誰がいつ見たか（はっきり読める大きさで）
    $band = max(22, (int) round($size * 1.6));
    $bg = imagecolorallocatealpha($src, 0, 0, 0, 50);
    $fg = imagecolorallocate($src, 255, 255, 255);
    imagefilledrectangle($src, 0, $h - $band, $w, $h, $bg);
    $label = "閲覧：{$text}　CabLink（持ち出し禁止）";
    if ($font !== null) {
        imagettftext($src, max(10, (int) round($band * 0.5)), 0, 8, $h - (int) round($band * 0.28), $fg, $font, $label);
    } else {
        imagestring($src, 3, 6, $h - $band + 4, $viewer['code'] . ' ' . date('Y/m/d H:i') . ' No.' . bulletin_no_text($b), $fg);
    }
    ob_start();
    imagejpeg($src, null, 82);
    $out = (string) ob_get_clean();
    imagedestroy($src);
    header('Content-Type: image/jpeg');
    header('Content-Length: ' . strlen($out));
    header('Content-Disposition: inline');
    header('X-Content-Type-Options: nosniff');
    header('Cache-Control: private, no-store');
    echo $out;
}

// ---- PDFをページごとの画像にする（パスワード付きで登録するとき。Imagick と Ghostscript が必要） ----
const BULLETIN_PDF_MAX_PAGES = 30;

function bulletin_pdf_supported(): bool
{
    if (!class_exists('Imagick')) {
        return false;
    }
    try {
        return (bool) Imagick::queryFormats('PDF');
    } catch (Throwable $e) {
        return false;
    }
}

// $pathBase：拡張子を除いた保存先（…/20261115-0700_面談記録）。…_p1.png, _p2.png … を作り、ページ数と合計の大きさを返す
function bulletin_pdf_to_images(string $pdf, string $pathBase): array
{
    $made = [];
    try {
        $probe = new Imagick();
        $probe->pingImage($pdf);
        $count = $probe->getNumberImages();
        $probe->clear();
        if ($count < 1) {
            throw new ApiError('PDFのページを読み込めませんでした');
        }
        if ($count > BULLETIN_PDF_MAX_PAGES) {
            throw new ApiError('パスワード付きにできるPDFは' . BULLETIN_PDF_MAX_PAGES . 'ページまでです');
        }
        $size = 0;
        for ($i = 0; $i < $count; $i++) {
            $im = new Imagick();
            $im->setResolution(130, 130);
            $im->readImage($pdf . "[{$i}]");
            $im->setImageBackgroundColor('white');
            $im = $im->mergeImageLayers(Imagick::LAYERMETHOD_FLATTEN);
            $im->setImageFormat('png');
            $file = "{$pathBase}_p" . ($i + 1) . '.png';
            $im->writeImage($file);
            $im->clear();
            $made[] = $file;
            $size += filesize($file);
        }
        return ['pages' => $count, 'size' => $size, 'files' => $made];
    } catch (ApiError $e) {
        array_map('unlink', array_filter($made, 'is_file'));
        throw $e;
    } catch (Throwable $e) {
        array_map('unlink', array_filter($made, 'is_file'));
        throw new ApiError('PDFを画像に変換できませんでした（' . $e->getMessage() . '）');
    }
}

function bulletin_readers(int $id): array
{
    require_admin();
    $rows = q(
        "SELECT u.code, u.name, r.read_at FROM users u
         LEFT JOIN bulletin_reads r ON r.user_id = u.id AND r.bulletin_id = ?
         WHERE u.role = 'crew' AND (u.is_active = 1 OR r.read_at IS NOT NULL) ORDER BY u.code",
        [$id]
    )->fetchAll();
    // 閲覧の回数（操作ログから。ログは AUDIT_KEEP_DAYS 日で消えるので、その期間の数）
    $stats = q(
        "SELECT SUM(CASE WHEN action = 'bulletin_view' THEN 1 ELSE 0 END) AS views,
                SUM(CASE WHEN action = 'bulletin_download' THEN 1 ELSE 0 END) AS downloads,
                COUNT(DISTINCT user_id) AS people, MAX(at) AS last_at
         FROM audit_logs WHERE target_type = 'bulletin' AND target_id = ? AND action IN ('bulletin_view', 'bulletin_download')",
        [$id]
    )->fetch();
    $zips = (int) q("SELECT COUNT(*) FROM audit_logs WHERE action = 'bulletin_zip' AND target LIKE ?", ['%No.' . bulletin_no_text(['doc_no' => (int) q('SELECT doc_no FROM bulletins WHERE id = ?', [$id])->fetchColumn()]) . ' %'])->fetchColumn();
    // この資料のリンクを入れて送ったメッセージの数（保存期間内。#doc=12 と #doc=123 を取り違えないよう、PHP で確かめる）
    $shares = count(array_filter(
        q("SELECT body FROM messages WHERE body LIKE ? AND retracted_at IS NULL", ['%#doc=' . $id . '%'])->fetchAll(PDO::FETCH_COLUMN),
        fn($body) => (bool) preg_match('/#doc=' . $id . '(?!\d)/', (string) $body)
    ));
    return ['readers' => $rows, 'stats' => [
        'views' => (int) ($stats['views'] ?? 0),
        'downloads' => (int) ($stats['downloads'] ?? 0),
        'zips' => $zips,
        'people' => (int) ($stats['people'] ?? 0),
        'last_at' => $stats['last_at'] ?? null,
        'shares' => $shares,
        'keep_days' => defined('AUDIT_KEEP_DAYS') ? AUDIT_KEEP_DAYS : 180,
    ]];
}

// ---- 登録・編集（運行管理者） ----
function datetime_input(mixed $raw, string $label, bool $nullable): ?string
{
    $v = trim((string) ($raw ?? ''));
    if ($v === '') {
        if ($nullable) {
            return null;
        }
        throw new ApiError("{$label}を指定してください");
    }
    $v = str_replace('T', ' ', $v);
    $d = DateTimeImmutable::createFromFormat('Y-m-d H:i', substr($v, 0, 16));
    if (!$d) {
        throw new ApiError("{$label}の形式が正しくありません");
    }
    return $d->format('Y-m-d H:i:00');
}

function bulletin_title_input(mixed $raw): string
{
    $t = trim(preg_replace('/\s+/u', ' ', (string) ($raw ?? '')) ?? '');
    if ($t === '') {
        throw new ApiError('タイトルを入力してください');
    }
    if (mb_strlen($t) > 200) {
        throw new ApiError('タイトルは200文字以内にしてください');
    }
    return $t;
}

function bulletin_memo_input(mixed $raw): ?string
{
    $m = trim(str_replace(["\r\n", "\r"], "\n", (string) ($raw ?? '')));
    if (mb_strlen($m) > 500) {
        throw new ApiError('メモは500文字以内にしてください');
    }
    return $m === '' ? null : $m;
}

// ファイルの中身が、拡張子どおりの種類か確かめる（名前だけ変えたファイルを受け付けない）
function bulletin_sniff(string $path, string $ext): bool
{
    $head = (string) file_get_contents($path, false, null, 0, 16);
    return match ($ext) {
        'jpg', 'jpeg' => str_starts_with($head, "\xFF\xD8\xFF"),
        'png' => str_starts_with($head, "\x89PNG\r\n\x1A\n"),
        'webp' => str_starts_with($head, 'RIFF') && substr($head, 8, 4) === 'WEBP',
        'pdf' => str_starts_with($head, '%PDF'),
        default => false,
    };
}

function bulletin_safe_filename(string $name): string
{
    $name = preg_replace('/[\\\\\/:*?"<>|\x00-\x1F]/u', '_', $name) ?? 'file';
    $name = trim($name, " .");
    $base = mb_substr(pathinfo($name, PATHINFO_FILENAME), 0, 80);
    $ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
    return ($base === '' ? 'file' : $base) . '.' . $ext;
}

// アップロードされた1ファイルを確かめる（選ばれていなければ null）
function bulletin_upload_check(string $name, string $tmp, int $size, int $error): ?array
{
    if ($error === UPLOAD_ERR_NO_FILE) {
        return null;
    }
    if ($error === UPLOAD_ERR_INI_SIZE || $error === UPLOAD_ERR_FORM_SIZE) {
        throw new ApiError("ファイルサイズが大きすぎます：{$name}");
    }
    if ($error !== UPLOAD_ERR_OK) {
        throw new ApiError("ファイルのアップロードに失敗しました：{$name}");
    }
    $name = mb_substr(basename(str_replace('\\', '/', $name)), -200);
    $ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
    if (!isset(BULLETIN_TYPES[$ext])) {
        throw new ApiError("登録できるのは画像（jpg・png・webp）とPDFだけです：{$name}");
    }
    if ($size > (int) cfg('max_file_mb') * 1024 * 1024) {
        throw new ApiError('1ファイル' . cfg('max_file_mb') . "MBまでです：{$name}");
    }
    if (!bulletin_sniff($tmp, $ext)) {
        throw new ApiError("ファイルの中身が拡張子と合いません：{$name}");
    }
    return ['tmp' => $tmp, 'name' => $name, 'ext' => $ext, 'size' => $size];
}

// 保存するファイル名を決める（登録年/月のフォルダの中で重ならないように）
function bulletin_stored_name(string $dir, string $stamp, string $name): string
{
    $safe = bulletin_safe_filename($name);
    $stored = "{$stamp}_{$safe}";
    for ($n = 2; is_file("{$dir}/{$stored}") || is_file("{$dir}/" . pathinfo($stored, PATHINFO_FILENAME) . '_p1.png'); $n++) {
        $stored = "{$stamp}-{$n}_{$safe}";
    }
    return $stored;
}

// ファイルを保存する。パスワード付きのPDFは、元のPDFを残さずページごとの画像（…_p1.png …）にする。
// 返り値：rel_path 用のファイル名、mime、大きさ、ページ数、作ったファイル（失敗したときに消す用）
function bulletin_store_file(array $file, string $dir, string $stored, bool $protected): array
{
    if ($protected && $file['ext'] === 'pdf') {
        $conv = bulletin_pdf_to_images($file['tmp'], "{$dir}/" . pathinfo($stored, PATHINFO_FILENAME));
        return ['stored' => pathinfo($stored, PATHINFO_FILENAME) . '_p1.png', 'mime' => 'image/png', 'size' => $conv['size'], 'pages' => $conv['pages'], 'files' => $conv['files']];
    }
    $path = "{$dir}/{$stored}";
    if (!move_uploaded_file($file['tmp'], $path)) {
        throw new ApiError('ファイルの保存に失敗しました', 500);
    }
    return ['stored' => $stored, 'mime' => BULLETIN_TYPES[$file['ext']], 'size' => $file['size'], 'pages' => 1, 'files' => [$path]];
}

function create_bulletins(array $in): array
{
    $s = require_admin();
    if (empty($_FILES['files'])) {
        throw new ApiError('登録するファイルを選んでください');
    }
    $f = $_FILES['files'];
    $names = (array) $f['name'];
    $titles = (array) ($in['titles'] ?? []);
    $memo = bulletin_memo_input($in['memo'] ?? '');
    $publishAt = datetime_input($in['publish_at'] ?? '', '公開日時', true) ?? now();
    $expireAt = datetime_input($in['expire_at'] ?? '', '削除予定日時', true);
    if ($expireAt !== null && $expireAt <= $publishAt) {
        throw new ApiError('削除予定日時は公開日時より後にしてください');
    }
    $groupIds = bulletin_group_ids_input($in['group_ids'] ?? []); // 一度に登録した資料すべてに付ける
    $folderId = bulletin_folder_id_input($in['folder_id'] ?? null);   // 一度に登録した資料すべてを、このフォルダに入れる
    $passwordHash = null;
    if (!empty($in['protect'])) {
        $pw = (string) ($in['password'] ?? '');
        if ($pw === '') {
            throw new ApiError('パスワードを入力してください');
        }
        $passwordHash = password_hash($pw, PASSWORD_DEFAULT);
    }
    $files = [];
    foreach ($names as $i => $name) {
        $file = bulletin_upload_check((string) $name, ((array) $f['tmp_name'])[$i], (int) ((array) $f['size'])[$i], ((array) $f['error'])[$i]);
        if ($file === null) {
            continue;
        }
        $title = isset($titles[$i]) && trim((string) $titles[$i]) !== '' ? $titles[$i] : pathinfo($file['name'], PATHINFO_FILENAME);
        $files[] = $file + ['title' => bulletin_title_input($title)];
    }
    if (!$files) {
        throw new ApiError('登録するファイルを選んでください');
    }
    if (count($files) > BULLETIN_MAX_FILES) {
        throw new ApiError('一度に登録できるのは' . BULLETIN_MAX_FILES . 'ファイルまでです');
    }
    // パスワード付きは画像だけ（透かしを入れて、この画面の中だけで見せるため）。PDFはページごとの画像に変えて保存する
    if ($passwordHash !== null) {
        foreach ($files as $file) {
            if ($file['ext'] === 'pdf' && !bulletin_pdf_supported()) {
                throw new ApiError("このサーバーではPDFを画像に変換できないため、パスワード付きにできません。画像（jpg・png・webp）にしてから登録してください：{$file['name']}");
            }
        }
    }
    $base = validate_bulletin_dir(bulletin_dir());
    $month = date('Y/m');
    $dir = "{$base}/{$month}";
    if (!is_dir($dir) && !@mkdir($dir, 0775, true)) {
        throw new ApiError("フォルダを作れませんでした：{$dir}", 500);
    }
    $now = now();
    $stamp = date('Ymd-His');
    $ids = [];
    $moved = [];
    db()->beginTransaction();
    try {
        foreach ($files as $file) {
            $saved = bulletin_store_file($file, $dir, bulletin_stored_name($dir, $stamp, $file['name']), $passwordHash !== null);
            array_push($moved, ...$saved['files']);
            ['stored' => $stored, 'mime' => $mime, 'size' => $size, 'pages' => $pages] = $saved;
            q(
                'INSERT INTO bulletins (doc_no, title, memo, original_name, mime, size_bytes, base_dir, rel_path, publish_at, expire_at,
                    password_hash, page_count, folder_id, created_by_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [bulletin_next_no(), $file['title'], $memo, $file['name'], $mime, $size, $base, "{$month}/{$stored}",
                 $publishAt, $expireAt, $passwordHash, $pages, $folderId, $s['name'], $now, $now]
            );
            $ids[] = (int) db()->lastInsertId();
            bulletin_set_groups(end($ids), $groupIds);
        }
        db()->commit();
    } catch (Throwable $e) {
        db()->rollBack();
        foreach ($moved as $p) {
            @unlink($p);
        }
        throw $e;
    }
    return ['ids' => $ids];
}

function update_bulletin(array $in): array
{
    $s = require_admin();
    $b = q('SELECT * FROM bulletins WHERE id = ? AND deleted_at IS NULL', [(int) ($in['id'] ?? 0)])->fetch();
    if (!$b) {
        throw new ApiError('資料が見つかりません（削除された可能性があります）', 404);
    }
    $title = array_key_exists('title', $in) ? bulletin_title_input($in['title']) : $b['title'];
    $memo = array_key_exists('memo', $in) ? bulletin_memo_input($in['memo']) : $b['memo'];
    $publishAt = array_key_exists('publish_at', $in) ? (datetime_input($in['publish_at'], '公開日時', true) ?? $b['publish_at']) : $b['publish_at'];
    $expireAt = array_key_exists('expire_at', $in) ? datetime_input($in['expire_at'], '削除予定日時', true) : $b['expire_at'];
    if ($expireAt !== null && $expireAt <= $publishAt) {
        throw new ApiError('削除予定日時は公開日時より後にしてください');
    }
    // パスワード：keep（変えない）／set（設定・変更）／remove（保護を外す）
    $passwordHash = $b['password_hash'];
    $mode = (string) ($in['password_mode'] ?? 'keep');
    if ($mode === 'set') {
        $pw = (string) ($in['password'] ?? '');
        if ($pw === '') {
            throw new ApiError('新しいパスワードを入力してください');
        }
        if ($b['mime'] === 'application/pdf') {
            throw new ApiError('PDFの資料はあとからパスワード付きにできません。パスワード付きで登録し直してください（PDFはページごとの画像に変換して保存します）');
        }
        $passwordHash = password_hash($pw, PASSWORD_DEFAULT);
    } elseif ($mode === 'remove') {
        $passwordHash = null;
    }
    // グループ：group_ids があるときだけ付け替える（空なら全部外す）
    $groupIds = array_key_exists('group_ids', $in) ? bulletin_group_ids_input($in['group_ids']) : null;
    db()->beginTransaction();
    try {
        q(
            'UPDATE bulletins SET title = ?, memo = ?, publish_at = ?, expire_at = ?, password_hash = ?, updated_by_name = ?, updated_at = ? WHERE id = ?',
            [$title, $memo, $publishAt, $expireAt, $passwordHash, $s['name'], now(), $b['id']]
        );
        if ($groupIds !== null) {
            bulletin_set_groups((int) $b['id'], $groupIds);
        }
        db()->commit();
    } catch (Throwable $e) {
        db()->rollBack();
        throw $e;
    }
    return [];
}

// ファイルの差し替え（運行管理者）。資料番号・リンク・タイトル・公開日時・削除予定・パスワードはそのまま、ファイルだけ新しくする。
// ・新しいファイルは、今の保存先の「差し替えた年/月」フォルダに置く
// ・古いファイルはごみ箱フォルダへ移す（パスワード付きの資料は、ごみ箱に残さず完全に消す）
// ・reset_reads が 1 なら、乗務員の既読を消して、新しい内容を開いてもらう（一覧に「更新」と出る）
function replace_bulletin(array $in): array
{
    $s = require_admin();
    $b = q('SELECT * FROM bulletins WHERE id = ? AND deleted_at IS NULL', [(int) ($in['id'] ?? 0)])->fetch();
    if (!$b) {
        throw new ApiError('資料が見つかりません（削除された可能性があります）', 404);
    }
    $f = $_FILES['file'] ?? null;
    $file = $f && !is_array($f['name']) ? bulletin_upload_check((string) $f['name'], (string) $f['tmp_name'], (int) $f['size'], (int) $f['error']) : null;
    if ($file === null) {
        throw new ApiError('差し替えるファイルを選んでください');
    }
    $protected = bulletin_protected($b);
    if ($protected && $file['ext'] === 'pdf' && !bulletin_pdf_supported()) {
        throw new ApiError("このサーバーではPDFを画像に変換できないため、パスワード付きの資料をPDFで差し替えられません。画像（jpg・png・webp）にしてから差し替えてください：{$file['name']}");
    }
    $base = validate_bulletin_dir(bulletin_dir());
    $month = date('Y/m');
    $dir = "{$base}/{$month}";
    if (!is_dir($dir) && !@mkdir($dir, 0775, true)) {
        throw new ApiError("フォルダを作れませんでした：{$dir}", 500);
    }
    $saved = bulletin_store_file($file, $dir, bulletin_stored_name($dir, date('Ymd-His'), $file['name']), $protected);
    $now = now();
    db()->beginTransaction();
    try {
        q(
            'UPDATE bulletins SET original_name = ?, mime = ?, size_bytes = ?, base_dir = ?, rel_path = ?, page_count = ?,
                replaced_at = ?, updated_by_name = ?, updated_at = ? WHERE id = ?',
            [$file['name'], $saved['mime'], $saved['size'], $base, "{$month}/{$saved['stored']}", $saved['pages'], $now, $s['name'], $now, $b['id']]
        );
        if (!empty($in['reset_reads'])) {
            q('DELETE FROM bulletin_reads WHERE bulletin_id = ?', [$b['id']]);
        }
        db()->commit();
    } catch (Throwable $e) {
        db()->rollBack();
        foreach ($saved['files'] as $p) {
            @unlink($p);
        }
        throw $e;
    }
    // 古いファイルの片付け（失敗しても差し替えは済んでいるので、記録だけ残す）
    foreach (bulletin_paths($b) as $page => $old) {
        if (!is_file($old)) {
            continue;
        }
        if ($protected) {
            @unlink($old) || error_log("差し替え前のファイルを削除できませんでした：{$old}");
            continue;
        }
        $to = bulletin_path($b, true, $page + 1);
        if ((!is_dir(dirname($to)) && !@mkdir(dirname($to), 0775, true)) || !@rename($old, $to)) {
            error_log("差し替え前のファイルをごみ箱へ移せませんでした：{$old}");
        }
    }
    return ['original_name' => $file['name'], 'pages' => $saved['pages'], 'old_name' => $b['original_name']];
}

// ファイルをごみ箱フォルダへ移し、一覧から外す（reason：deleted＝削除、expired＝期限切れ）。
// パスワード付きの資料は、ごみ箱に残さずファイルを完全に消す（reason は purged_deleted／purged_expired）
function trash_bulletin(array $b, string $reason): void
{
    if (bulletin_protected($b)) {
        foreach (array_merge(bulletin_paths($b), bulletin_paths($b, true)) as $p) {
            if (is_file($p) && !@unlink($p)) {
                throw new ApiError('ファイルを削除できませんでした', 500);
            }
        }
        q('UPDATE bulletins SET deleted_at = ?, deleted_reason = ? WHERE id = ?', [now(), "purged_{$reason}", $b['id']]);
        return;
    }
    foreach (range(1, max(1, (int) ($b['page_count'] ?? 1))) as $page) {
        $from = bulletin_path($b, false, $page);
        $to = bulletin_path($b, true, $page);
        if (is_file($from)) {
            if (!is_dir(dirname($to)) && !@mkdir(dirname($to), 0775, true)) {
                throw new ApiError('ごみ箱フォルダを作れませんでした：' . dirname($to), 500);
            }
            if (!@rename($from, $to)) {
                throw new ApiError('ファイルをごみ箱へ移せませんでした', 500);
            }
        }
    }
    q('UPDATE bulletins SET deleted_at = ?, deleted_reason = ? WHERE id = ?', [now(), $reason, $b['id']]);
}

function delete_bulletin(array $in): array
{
    require_admin();
    $b = q('SELECT * FROM bulletins WHERE id = ? AND deleted_at IS NULL', [(int) ($in['id'] ?? 0)])->fetch();
    if (!$b) {
        throw new ApiError('資料が見つかりません（すでに削除された可能性があります）', 404);
    }
    trash_bulletin($b, 'deleted');
    return [];
}

// ごみ箱から戻す。期限が過ぎていれば、削除予定を「今から BULLETIN_RESTORE_DAYS 日後」にする
function restore_bulletin(array $in): array
{
    $s = require_admin();
    $b = q('SELECT * FROM bulletins WHERE id = ?', [(int) ($in['id'] ?? 0)])->fetch();
    if (!$b) {
        throw new ApiError('資料が見つかりません', 404);
    }
    if (bulletin_purged($b)) {
        throw new ApiError('パスワード付きの資料は完全に削除したため、元に戻せません', 400);
    }
    $now = now();
    $expireAt = $b['expire_at'];
    if ($expireAt !== null && $expireAt <= $now) {
        $expireAt = now('+' . BULLETIN_RESTORE_DAYS . ' days');
    }
    if ($b['deleted_at'] !== null) {
        if (!is_file(bulletin_path($b, true))) {
            throw new ApiError('ごみ箱フォルダにファイルがないため、元に戻せません（手作業で削除された可能性があります）', 404);
        }
        foreach (range(1, max(1, (int) ($b['page_count'] ?? 1))) as $page) {
            $from = bulletin_path($b, true, $page);
            $to = bulletin_path($b, false, $page);
            if (!is_file($from)) {
                continue;
            }
            if (!is_dir(dirname($to)) && !@mkdir(dirname($to), 0775, true)) {
                throw new ApiError('フォルダを作れませんでした：' . dirname($to), 500);
            }
            if (is_file($to) || !@rename($from, $to)) {
                throw new ApiError('ファイルを元の場所へ戻せませんでした', 500);
            }
        }
    }
    q(
        'UPDATE bulletins SET deleted_at = NULL, deleted_reason = NULL, expire_at = ?, updated_by_name = ?, updated_at = ? WHERE id = ?',
        [$expireAt, $s['name'], $now, $b['id']]
    );
    return ['expire_at' => $expireAt];
}

// 期限が来た資料をごみ箱へ移す（毎日の掃除・定期送信の cron から呼ぶ）
function expire_bulletins(): int
{
    $rows = q('SELECT * FROM bulletins WHERE deleted_at IS NULL AND expire_at IS NOT NULL AND expire_at <= ?', [now()])->fetchAll();
    $n = 0;
    foreach ($rows as $b) {
        try {
            trash_bulletin($b, 'expired');
            if (function_exists('audit_log')) {
                audit_log('bulletin_expired', null, ['type' => 'bulletin', 'id' => (int) $b['id'], 'label' => $b['title']],
                    bulletin_protected($b) ? 'パスワード付きのため完全に削除' : 'ごみ箱フォルダへ移動');
            }
            $n++;
        } catch (Throwable $e) {
            error_log('掲示資料をごみ箱へ移せませんでした：' . $b['id'] . ' ' . $e->getMessage());
        }
    }
    return $n;
}

// ---- フォルダ（3段まで）。資料は1つのフォルダに入る（folder_id が NULL なら、いちばん上）。運行管理者だけが作る・名前を変える・消す・資料を移す ----
const BULLETIN_FOLDER_DEPTH = 3;
const BULLETIN_FOLDER_MAX = 300;
const BULLETIN_FOLDER_NAME_MAX = 40;

/** すべてのフォルダ（親・名前）。並べ方は画面側（名前順） */
function bulletin_folders_all(): array
{
    try {
        $rows = q('SELECT id, parent_id, name FROM bulletin_folders ORDER BY name, id')->fetchAll();
    } catch (Throwable $e) {
        return [];   // DB更新前
    }
    return array_map(fn($r) => ['id' => (int) $r['id'], 'parent_id' => $r['parent_id'] === null ? null : (int) $r['parent_id'], 'name' => $r['name']], $rows);
}

function bulletin_folder_find(int $id): array
{
    $f = q('SELECT * FROM bulletin_folders WHERE id = ?', [$id])->fetch();
    if (!$f) {
        throw new ApiError('フォルダが見つかりません（削除された可能性があります）', 404);
    }
    return $f;
}

/** フォルダの深さ（いちばん上のフォルダ＝1）。null（いちばん上）は 0 */
function bulletin_folder_depth(?int $id): int
{
    $depth = 0;
    $guard = 0;
    while ($id !== null && $guard++ < 20) {
        $p = q('SELECT parent_id FROM bulletin_folders WHERE id = ?', [$id])->fetchColumn();
        if ($p === false) {
            break;
        }
        $depth++;
        $id = $p === null ? null : (int) $p;
    }
    return $depth;
}

/** 画面から来たフォルダの指定。空・0 はいちばん上（null） */
function bulletin_folder_id_input(mixed $raw): ?int
{
    $id = (int) ($raw ?? 0);
    if ($id <= 0) {
        return null;
    }
    bulletin_folder_find($id);
    return $id;
}

function bulletin_folder_name_input(mixed $raw): string
{
    $name = trim(preg_replace('/\s+/u', ' ', (string) ($raw ?? '')) ?? '');
    if ($name === '') {
        throw new ApiError('フォルダ名を入力してください');
    }
    if (mb_strlen($name) > BULLETIN_FOLDER_NAME_MAX) {
        throw new ApiError('フォルダ名は' . BULLETIN_FOLDER_NAME_MAX . '文字以内にしてください');
    }
    return $name;
}

/** 同じ場所に同じ名前のフォルダがないか */
function bulletin_folder_name_free(string $name, ?int $parentId, int $exceptId = 0): void
{
    $sql = 'SELECT name FROM bulletin_folders WHERE ' . ($parentId === null ? 'parent_id IS NULL' : 'parent_id = ?') . ' AND id <> ?';
    $params = $parentId === null ? [$exceptId] : [$parentId, $exceptId];
    foreach (q($sql, $params)->fetchAll(PDO::FETCH_COLUMN) as $n) {
        if (mb_strtolower($n) === mb_strtolower($name)) {
            throw new ApiError("同じ場所に「{$n}」というフォルダがもうあります");
        }
    }
}

function create_bulletin_folder(array $in): array
{
    require_admin();
    $name = bulletin_folder_name_input($in['name'] ?? '');
    $parent = bulletin_folder_id_input($in['parent_id'] ?? null);
    if (bulletin_folder_depth($parent) + 1 > BULLETIN_FOLDER_DEPTH) {
        throw new ApiError('フォルダは' . BULLETIN_FOLDER_DEPTH . '段までしか作れません');
    }
    if ((int) q('SELECT COUNT(*) FROM bulletin_folders')->fetchColumn() >= BULLETIN_FOLDER_MAX) {
        throw new ApiError('フォルダは' . BULLETIN_FOLDER_MAX . '個までです');
    }
    bulletin_folder_name_free($name, $parent);
    q('INSERT INTO bulletin_folders (parent_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)', [$parent, $name, now(), now()]);
    return ['folder' => ['id' => (int) db()->lastInsertId(), 'parent_id' => $parent, 'name' => $name], 'folders' => bulletin_folders_all()];
}

function rename_bulletin_folder(array $in): array
{
    require_admin();
    $f = bulletin_folder_find((int) ($in['id'] ?? 0));
    $name = bulletin_folder_name_input($in['name'] ?? '');
    bulletin_folder_name_free($name, $f['parent_id'] === null ? null : (int) $f['parent_id'], (int) $f['id']);
    q('UPDATE bulletin_folders SET name = ?, updated_at = ? WHERE id = ?', [$name, now(), $f['id']]);
    return ['folders' => bulletin_folders_all()];
}

/**
 * 空のフォルダだけ消せる（中にフォルダがなく、公開中・公開前の資料がない）。
 * 公開が終わった資料・削除済みの資料が入っていたら、いちばん上（フォルダなし）へ移してから消す
 */
function delete_bulletin_folder(array $in): array
{
    require_admin();
    $f = bulletin_folder_find((int) ($in['id'] ?? 0));
    if (q('SELECT 1 FROM bulletin_folders WHERE parent_id = ? LIMIT 1', [$f['id']])->fetchColumn()) {
        throw new ApiError('中にフォルダがあるため削除できません。先に中のフォルダを削除してください');
    }
    $active = (int) q('SELECT COUNT(*) FROM bulletins WHERE folder_id = ? AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?)', [$f['id'], now()])->fetchColumn();
    if ($active > 0) {
        throw new ApiError("中に資料が{$active}件あるため削除できません。先に資料をほかのフォルダへ移すか、削除してください");
    }
    db()->beginTransaction();
    try {
        $moved = q('UPDATE bulletins SET folder_id = NULL WHERE folder_id = ?', [$f['id']])->rowCount();
        q('DELETE FROM bulletin_folders WHERE id = ?', [$f['id']]);
        db()->commit();
    } catch (Throwable $e) {
        db()->rollBack();
        throw $e;
    }
    return ['moved_ended' => $moved, 'folders' => bulletin_folders_all()];
}

/** 資料をフォルダへ移す（ids：資料のid の一覧。folder_id：空ならいちばん上） */
function move_bulletins(array $in): array
{
    require_admin();
    $ids = array_values(array_unique(array_filter(array_map('intval', is_string($in['ids'] ?? null) ? explode(',', $in['ids']) : (array) ($in['ids'] ?? [])), fn($v) => $v > 0)));
    if (!$ids) {
        throw new ApiError('移す資料を選んでください');
    }
    if (count($ids) > 500) {
        throw new ApiError('一度に移せるのは500件までです');
    }
    $folder = bulletin_folder_id_input($in['folder_id'] ?? null);
    $n = q('UPDATE bulletins SET folder_id = ?, updated_at = ? WHERE id IN (' . placeholders($ids) . ')', array_merge([$folder, now()], $ids))->rowCount();
    return ['moved' => $n];
}