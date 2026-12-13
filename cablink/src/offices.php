<?php
declare(strict_types=1);

// 会社名と営業所
//   ・1つのサーバー（1つのデータベース）＝1社。会社名は設定（settings の company_name）に持つ
//   ・営業所は offices。乗務員は登録した営業所に所属する（ログイン画面では選ばない）
//   ・運行管理者・オペレーターは、ログインのときに担当する営業所を選ぶ（営業所が2つ以上のとき）
//   ・オペレーターの見える範囲（settings の operator_scope）：'all'＝全体（はじめ）／'office'＝ログインで選んだ営業所の乗務員だけ
//   ・運行管理者は、いつも全体を見る

const OFFICE_NAME_MAX = 40;
const COMPANY_NAME_MAX = 60;

function offices_all(): array
{
    return array_map(fn($o) => ['id' => (int) $o['id'], 'name' => $o['name'], 'sort_order' => (int) $o['sort_order']],
        q('SELECT id, name, sort_order FROM offices ORDER BY sort_order, id')->fetchAll());
}

// 営業所が決まっていないとき（古いデータ・新規インストールの最初の管理者など）に使う、最初の営業所
function default_office_id(): ?int
{
    $id = q('SELECT id FROM offices ORDER BY sort_order, id LIMIT 1')->fetchColumn();
    return $id === false ? null : (int) $id;
}

function office_exists(int $id): bool
{
    return $id > 0 && (bool) q('SELECT 1 FROM offices WHERE id = ?', [$id])->fetchColumn();
}

function office_name(?int $id): ?string
{
    if (!$id) {
        return null;
    }
    $n = q('SELECT name FROM offices WHERE id = ?', [$id])->fetchColumn();
    return $n === false ? null : $n;
}

function company_name(): string
{
    return setting('company_name', '');
}

function operator_scope_setting(): string
{
    return setting('operator_scope', 'all') === 'office' ? 'office' : 'all';
}

// このログインの営業所（運行管理者・オペレーターはログインで選んだ営業所、乗務員は所属営業所）
function session_office_id(array $s): ?int
{
    $id = (int) ($s['session_office_id'] ?? 0) ?: (int) ($s['user_office_id'] ?? 0);
    return $id ?: default_office_id();
}

// 見える乗務員を営業所で絞るか。絞るときは営業所の id、全体なら null
//   ・オペレーターで、設定が「自分の営業所だけ」のとき → ログインで選んだ営業所
//   ・運行管理者・設定が「全体」のとき → null
function office_scope(array $s): ?int
{
    if (($s['role'] ?? '') !== 'operator' || operator_scope_setting() !== 'office') {
        return null;
    }
    return session_office_id($s);
}

// 乗務員の一覧を絞る SQL の条件（$col は users の office_id の列。COALESCE などの式でもよい）。[SQL, パラメーター]
// 営業所の id は整数なので、SQL に直接書く（SQLite では、式と文字列で渡した値の比較が一致しないため）
function scope_sql(?int $scope, string $col): array
{
    return $scope === null ? ['', []] : [" AND {$col} = " . (int) $scope, []];
}

// その乗務員を見てよいか（見えない乗務員は「見つかりません」として扱う）
function assert_crew_in_scope(array $s, int $crewId): void
{
    $scope = office_scope($s);
    if ($scope === null) {
        return;
    }
    $office = q("SELECT office_id FROM users WHERE id = ? AND role = 'crew'", [$crewId])->fetchColumn();
    if ($office === false || (int) ($office ?: default_office_id()) !== $scope) {
        throw new ApiError('乗務員が見つかりません', 404);
    }
}

// 営業所が2つ以上あるか（1つの間は、画面に営業所を出さない）
function multi_office(): bool
{
    return (int) q('SELECT COUNT(*) FROM offices')->fetchColumn() > 1;
}

// ログイン前に出す情報（会社名と、ログイン画面の営業所の選択肢）。誰でも見られるので、名前だけ
/** Androidアプリ（公開フォルダの app/cablink.apk）を配布しているか */
function android_app_available(): bool
{
    $dir = dirname((string)($_SERVER['SCRIPT_FILENAME'] ?? ''));
    return $dir !== '' && $dir !== '.' && is_file($dir . '/app/cablink.apk');
}

/**
 * CabLink の正式なアドレス（設定 → 会社名・営業所。例：https://cablink.taxi-memo.com/）。空なら ''。
 * アドレスを変えたときに設定すると、古いアドレスで開いた人に「アドレスが変わりました」と知らせ、配布用紙のQRコードもこのアドレスにする
 */
function canonical_url(): string
{
    $url = (string) setting('canonical_url', '');
    return preg_match('#^https://[a-z0-9.-]+(:\d+)?/([A-Za-z0-9._~/-]*/)?$#i', $url) ? $url : '';
}

/**
 * 配布している Android アプリの最新の版（公開フォルダの app/version.json。android/build.ps1 が作る）。
 * 無ければ null。CabLink のメニューの「アプリの更新」で、使っている版と比べる
 */
function android_app_latest(): ?array
{
    $dir = dirname((string)($_SERVER['SCRIPT_FILENAME'] ?? ''));
    $file = $dir . '/app/version.json';
    if ($dir === '' || $dir === '.' || !is_file($file)) {
        return null;
    }
    $d = json_decode((string) file_get_contents($file), true);
    if (!is_array($d) || !isset($d['versionCode'], $d['versionName'])) {
        return null;
    }
    return ['code' => (int) $d['versionCode'], 'name' => substr(preg_replace('/[^0-9A-Za-z.\-]/', '', (string) $d['versionName']), 0, 20)];
}

function public_info(): array
{
    $offices = offices_all();
    return [
        'company_name' => company_name(),
        'canonical_url' => canonical_url(),
        'android_app' => android_app_available(),
        'android_app_latest' => android_app_latest(),
        'offices' => count($offices) > 1 ? array_map(fn($o) => ['id' => $o['id'], 'name' => $o['name']], $offices) : [],
    ];
}

// ---- 設定（運行管理者） ----
function org_settings(): array
{
    require_admin();
    $offices = q(
        "SELECT o.id, o.name, o.sort_order,
           (SELECT COUNT(*) FROM users u WHERE u.office_id = o.id AND u.role = 'crew') AS crew_count,
           (SELECT COUNT(*) FROM users u WHERE u.office_id = o.id AND u.role <> 'crew') AS staff_count
         FROM offices o ORDER BY o.sort_order, o.id"
    )->fetchAll();
    return [
        'company_name' => company_name(),
        'canonical_url' => canonical_url(),
        'operator_scope' => operator_scope_setting(),
        'offices' => array_map(fn($o) => [
            'id' => (int) $o['id'], 'name' => $o['name'], 'sort_order' => (int) $o['sort_order'],
            'crew_count' => (int) $o['crew_count'], 'staff_count' => (int) $o['staff_count'],
        ], $offices),
    ];
}

function save_org_settings(array $in): array
{
    require_admin();
    if (array_key_exists('company_name', $in)) {
        $name = trim(preg_replace('/\s+/u', ' ', (string) $in['company_name']) ?? '');
        if (mb_strlen($name) > COMPANY_NAME_MAX) {
            throw new ApiError('会社名は' . COMPANY_NAME_MAX . '文字以内にしてください');
        }
        set_setting('company_name', $name);
    }
    if (array_key_exists('operator_scope', $in)) {
        set_setting('operator_scope', ($in['operator_scope'] ?? '') === 'office' ? 'office' : 'all');
    }
    if (array_key_exists('canonical_url', $in)) {
        $url = trim((string) $in['canonical_url']);
        if ($url !== '') {
            if (!str_ends_with($url, '/')) {
                $url .= '/';
            }
            if (!preg_match('#^https://[a-z0-9.-]+(:\d+)?/([A-Za-z0-9._~/-]*/)?$#i', $url)) {
                throw new ApiError('アドレスは https:// で始まる CabLink のトップのアドレスにしてください（例：https://cablink.example.com/）');
            }
        }
        set_setting('canonical_url', $url);
    }
    return org_settings();
}

function office_name_input(mixed $raw, int $exceptId = 0): string
{
    $name = trim(preg_replace('/\s+/u', ' ', (string) ($raw ?? '')) ?? '');
    if ($name === '') {
        throw new ApiError('営業所の名前を入力してください');
    }
    if (mb_strlen($name) > OFFICE_NAME_MAX) {
        throw new ApiError('営業所の名前は' . OFFICE_NAME_MAX . '文字以内にしてください');
    }
    if (q('SELECT 1 FROM offices WHERE name = ? AND id <> ?', [$name, $exceptId])->fetchColumn()) {
        throw new ApiError("「{$name}」という営業所はもうあります");
    }
    return $name;
}

// 追加・名前の変更（id があれば変更）
function save_office(array $in): array
{
    require_admin();
    $id = (int) ($in['id'] ?? 0);
    $name = office_name_input($in['name'] ?? '', $id);
    if ($id > 0) {
        if (!office_exists($id)) {
            throw new ApiError('営業所が見つかりません', 404);
        }
        q('UPDATE offices SET name = ? WHERE id = ?', [$name, $id]);
    } else {
        $sort = (int) q('SELECT COALESCE(MAX(sort_order), 0) + 1 FROM offices')->fetchColumn();
        q('INSERT INTO offices (name, sort_order, created_at) VALUES (?, ?, ?)', [$name, $sort, now()]);
        $id = (int) db()->lastInsertId();
    }
    return ['id' => $id] + org_settings();
}

// 並べ替え（ids の順にする）
function sort_offices(array $in): array
{
    require_admin();
    $ids = array_values(array_unique(array_map('intval', (array) ($in['ids'] ?? []))));
    db()->beginTransaction();
    foreach ($ids as $i => $id) {
        q('UPDATE offices SET sort_order = ? WHERE id = ?', [$i + 1, $id]);
    }
    db()->commit();
    return org_settings();
}

// 削除：所属している人がいる営業所は消さない（先に所属を付け替えてもらう）。最後の1つも消さない
function delete_office(array $in): array
{
    require_admin();
    $id = (int) ($in['id'] ?? 0);
    if (!office_exists($id)) {
        throw new ApiError('営業所が見つかりません', 404);
    }
    if ((int) q('SELECT COUNT(*) FROM offices')->fetchColumn() <= 1) {
        throw new ApiError('営業所は1つ以上必要です');
    }
    $n = (int) q('SELECT COUNT(*) FROM users WHERE office_id = ?', [$id])->fetchColumn();
    if ($n > 0) {
        throw new ApiError("この営業所に所属しているアカウントが{$n}件あるため削除できません。先にアカウントの所属営業所を付け替えてください");
    }
    db()->beginTransaction();
    q('DELETE FROM offices WHERE id = ?', [$id]);
    // この営業所を選んでいたログイン・定期送信・電話の宛先は、全体（未設定）に戻す
    q('UPDATE sessions SET office_id = NULL WHERE office_id = ?', [$id]);
    q('UPDATE users SET current_office_id = NULL WHERE current_office_id = ?', [$id]);
    q('UPDATE schedules SET office_id = NULL WHERE office_id = ?', [$id]);
    db()->commit();
    if (function_exists('call_contacts')) {
        $list = array_map(function ($c) use ($id) {
            if ((int) ($c['office_id'] ?? 0) === $id) {
                $c['office_id'] = 0;
            }
            return $c;
        }, call_contacts());
        set_setting('call_contacts', json_encode($list, JSON_UNESCAPED_UNICODE));
    }
    return org_settings();
}

// アカウントの所属営業所の入力（空なら最初の営業所）
function office_input(mixed $raw): int
{
    $id = (int) ($raw ?? 0);
    if ($id === 0) {
        $id = (int) default_office_id();
    }
    if (!office_exists($id)) {
        throw new ApiError('所属営業所を選択してください');
    }
    return $id;
}
