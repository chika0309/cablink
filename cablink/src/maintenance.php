<?php
declare(strict_types=1);

// 保守のための処理：動く環境の確認、控え（バックアップ）、戻す（リストア）。
// bin/install.php・bin/backup.php・bin/restore.php から使う（コマンドラインだけ）。
//
// 控えのファイル（zip）の中身：
//   manifest.json          アプリ名・版・データベースの版（schema_version）・作った日時・表ごとの件数
//   db/表の名前.jsonl      1行に1件（JSON）。データベースの種類（MySQL・SQLite）をまたいで戻せる
//   files/uploads/…        メッセージの添付ファイル
//   files/bulletins/…      掲示資料のファイル（ごみ箱 trash も含む）
//   files/vapid.json       通知の鍵（これがないと、移ったあと乗務員のスマホに通知が届かない）
//   config/config.local.php  設定（--with-config のときだけ。データベースのパスワードを含む）

const BACKUP_APP = 'CabLink';

// ---- 動く環境の確認 ----
// [必須の不足（文字の配列）, あるとよいものの不足（文字の配列）]
function requirements_check(?string $driver = null): array
{
    $missing = [];
    $optional = [];
    if (PHP_VERSION_ID < 80100) {
        $missing[] = 'PHP 8.1 以上（今は ' . PHP_VERSION . '）';
    }
    $need = ['pdo', 'mbstring', 'openssl', 'curl', 'json', 'gd', 'zip'];
    if ($driver === 'mysql') {
        $need[] = 'pdo_mysql';
    } elseif ($driver === 'sqlite') {
        $need[] = 'pdo_sqlite';
    } elseif (!extension_loaded('pdo_mysql') && !extension_loaded('pdo_sqlite')) {
        $missing[] = 'pdo_mysql または pdo_sqlite';
    }
    foreach ($need as $ext) {
        if (!extension_loaded($ext)) {
            $missing[] = "PHPの拡張 {$ext}";
        }
    }
    if (!class_exists('Imagick')) {
        $optional[] = 'PHPの拡張 imagick（ないと、PDFをパスワード付きの掲示資料にできない。ほかは動く）';
    }
    return [$missing, $optional];
}

// ---- データベースの表 ----
function db_tables(): array
{
    if (cfg('db')['driver'] === 'mysql') {
        return q('SHOW TABLES')->fetchAll(PDO::FETCH_COLUMN);
    }
    return q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")->fetchAll(PDO::FETCH_COLUMN);
}

function db_columns(string $table): array
{
    if (cfg('db')['driver'] === 'mysql') {
        return array_column(q("SHOW COLUMNS FROM `{$table}`")->fetchAll(), 'Field');
    }
    return array_column(q("PRAGMA table_info({$table})")->fetchAll(), 'name');
}

function db_quote_name(string $name): string
{
    return cfg('db')['driver'] === 'mysql' ? "`{$name}`" : '"' . $name . '"';
}

function db_foreign_keys(bool $on): void
{
    if (cfg('db')['driver'] === 'mysql') {
        db()->exec('SET FOREIGN_KEY_CHECKS = ' . ($on ? '1' : '0'));
    } else {
        db()->exec('PRAGMA foreign_keys = ' . ($on ? 'ON' : 'OFF'));
    }
}

// 新しいデータベースに表を作る（schema の SQL ＋ migrate）
function db_create_schema(): void
{
    $sql = (string) file_get_contents(APP_ROOT . '/schema/' . cfg('db')['driver'] . '.sql');
    foreach (array_filter(array_map('trim', explode(';', $sql))) as $statement) {
        db()->exec($statement);
    }
    migrate();
}

// 新規インストールの初期設定：表を作り、勤務形態・設定の初期値、会社名・最初の営業所、最初の運行管理者を登録する。
// $o：admin_code・admin_name・company・office・demo（試験用の乗務員も作る）。作ったアカウントと初回パスワードを返す
function run_setup(array $o): array
{
    db_create_schema();
    if ((int) q('SELECT COUNT(*) FROM work_types')->fetchColumn() === 0) {
        foreach ([['隔勤早', 24], ['隔勤遅', 24], ['日勤', 14], ['夜勤', 14]] as $i => [$name, $hours]) {
            q('INSERT INTO work_types (name, logout_hours, sort_order) VALUES (?, ?, ?)', [$name, $hours, $i + 1]);
        }
    }
    if (setting('retention_days') === '') {
        set_setting('retention_days', '7');
    }
    if (setting('admin_logout_hours') === '') {
        set_setting('admin_logout_hours', '14');
    }
    vapid_keys();
    // 会社名と、最初の営業所の名前（migrate で「本社営業所」が1つできている）
    $company = trim((string) ($o['company'] ?? ''));
    if ($company !== '' && setting('company_name') === '') {
        set_setting('company_name', mb_substr($company, 0, 60));
    }
    $firstOffice = (int) q('SELECT id FROM offices ORDER BY sort_order, id LIMIT 1')->fetchColumn();
    $office = trim((string) ($o['office'] ?? ''));
    if ($office !== '' && $firstOffice && (int) q('SELECT COUNT(*) FROM users')->fetchColumn() === 0) {
        q('UPDATE offices SET name = ? WHERE id = ?', [mb_substr($office, 0, 40), $firstOffice]);
    }
    $now = now();
    $credentials = [];
    $addUser = function (string $code, string $name, string $role, ?int $workType) use (&$credentials, $now, $firstOffice): void {
        if (q('SELECT 1 FROM users WHERE code = ?', [$code])->fetchColumn()) {
            return;
        }
        $password = generate_password();
        q(
            'INSERT INTO users (code, name, role, work_type_id, office_id, password_hash, must_change_password, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
            [$code, $name, $role, $workType, $firstOffice ?: null, password_hash($password, PASSWORD_DEFAULT), $now, $now]
        );
        $credentials[] = ['code' => $code, 'name' => $name, 'role' => $role, 'password' => $password];
    };
    $addUser((string) ($o['admin_code'] ?? 'admin'), (string) ($o['admin_name'] ?? '運行管理者'), 'admin', null);
    if (!empty($o['demo'])) {
        $addUser('admin2', '管理者 花子', 'admin', null);
        $types = array_column(q('SELECT id, name FROM work_types')->fetchAll(), 'id', 'name');
        foreach ([['日勤', '1001', '日勤 太郎'], ['日勤', '1002', '日勤 次郎'], ['夜勤', '2001', '夜勤 一郎'], ['夜勤', '2002', '夜勤 三郎'],
                  ['隔勤早', '3001', '隔早 四郎'], ['隔勤早', '3002', '隔早 五郎'], ['隔勤遅', '4001', '隔遅 六郎']] as [$type, $code, $name]) {
            $addUser($code, $name, 'crew', (int) $types[$type]);
        }
    }
    return $credentials;
}

// コードが知っているデータベースの版（いちばん新しい migrate の番号）
function latest_schema_version(): int
{
    return max(array_keys(migrations()));
}

// フォルダの中のファイルを、相対パスごとに返す
function files_under(string $dir): array
{
    if (!is_dir($dir)) {
        return [];
    }
    $out = [];
    $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS));
    foreach ($it as $f) {
        if ($f->isFile()) {
            $out[substr(str_replace('\\', '/', $f->getPathname()), strlen(rtrim(str_replace('\\', '/', $dir), '/')) + 1)] = $f->getPathname();
        }
    }
    return $out;
}

// ---- 控え（バックアップ） ----
function backup_create(string $outFile, bool $withConfig, callable $log): array
{
    $tmp = sys_get_temp_dir() . '/cablink-backup-' . bin2hex(random_bytes(4));
    mkdir($tmp, 0700, true);
    $zip = new ZipArchive();
    if ($zip->open($outFile, ZipArchive::CREATE | ZipArchive::OVERWRITE) !== true) {
        throw new RuntimeException("控えのファイルを作れません：{$outFile}");
    }
    $counts = [];
    // データベース：表ごとに1行1件の JSON（大きくてもメモリに全部載せないよう、ファイルに書きながら読む）
    foreach (db_tables() as $table) {
        $path = "{$tmp}/{$table}.jsonl";
        $fh = fopen($path, 'w');
        $n = 0;
        $stmt = db()->query('SELECT * FROM ' . db_quote_name($table));
        while (($row = $stmt->fetch(PDO::FETCH_ASSOC)) !== false) {
            fwrite($fh, json_encode($row, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE) . "\n");
            $n++;
        }
        fclose($fh);
        $zip->addFile($path, "db/{$table}.jsonl");
        $counts[$table] = $n;
    }
    $log('データベース：' . count($counts) . '個の表、' . array_sum($counts) . '件');
    // 添付ファイル
    $nFiles = 0;
    foreach (files_under((string) cfg('upload_dir')) as $rel => $abs) {
        $zip->addFile($abs, "files/uploads/{$rel}");
        $nFiles++;
    }
    // 掲示資料：資料ごとの保存先（標準以外の保存先を指定していたものも）から集めて、files/bulletins にまとめる
    $nBulletin = 0;
    $dirs = array_unique(array_merge([APP_ROOT . '/storage/bulletins'], q('SELECT DISTINCT base_dir FROM bulletins')->fetchAll(PDO::FETCH_COLUMN)));
    $seen = [];
    foreach ($dirs as $dir) {
        foreach (files_under((string) $dir) as $rel => $abs) {
            if (isset($seen[$rel])) {
                continue;
            }
            $seen[$rel] = true;
            $zip->addFile($abs, "files/bulletins/{$rel}");
            $nBulletin++;
        }
    }
    $log("ファイル：添付 {$nFiles}件、掲示資料 {$nBulletin}件");
    $vapid = cfg('storage_dir') . '/vapid.json';
    if (is_file($vapid)) {
        $zip->addFile($vapid, 'files/vapid.json');
        $log('通知の鍵（vapid.json）を入れました');
    }
    if ($withConfig && is_file(APP_ROOT . '/config/config.local.php')) {
        $zip->addFile(APP_ROOT . '/config/config.local.php', 'config/config.local.php');
        $log('設定（config.local.php）を入れました。データベースのパスワードを含むので、取り扱いに注意してください');
    }
    $manifest = [
        'app' => BACKUP_APP,
        'version' => APP_VERSION,
        'schema_version' => (int) setting('schema_version', '1'),
        'driver' => cfg('db')['driver'],
        'created_at' => now(),
        'app_root' => APP_ROOT,
        'tables' => $counts,
        'files' => ['uploads' => $nFiles, 'bulletins' => $nBulletin],
        'with_config' => $withConfig,
    ];
    $zip->addFromString('manifest.json', json_encode($manifest, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT));
    $zip->close();
    foreach (glob("{$tmp}/*") as $f) {
        unlink($f);
    }
    rmdir($tmp);
    @chmod($outFile, 0600);
    return $manifest;
}

// ---- 戻す（リストア） ----
// $force：戻し先に利用者がいても上書きする
function backup_restore(string $file, bool $force, bool $withConfig, callable $log): array
{
    $zip = new ZipArchive();
    if ($zip->open($file) !== true) {
        throw new RuntimeException("控えのファイルを開けません：{$file}");
    }
    $manifest = json_decode((string) $zip->getFromName('manifest.json'), true);
    if (!is_array($manifest) || ($manifest['app'] ?? '') !== BACKUP_APP) {
        throw new RuntimeException('CabLink の控えのファイルではありません');
    }
    $schema = (int) ($manifest['schema_version'] ?? 0);
    if ($schema > latest_schema_version()) {
        throw new RuntimeException("控えのほうが新しい版です（データベースの版 {$schema}、このプログラムは " . latest_schema_version() . '）。先にプログラムを新しい版にしてください');
    }
    $log("控え：{$manifest['created_at']} に Ver.{$manifest['version']}（データベースの版 {$schema}・{$manifest['driver']}）で作ったもの");

    // 戻し先のデータベース：表を作る。もう使われていたら、--force がない限り止める
    db_create_schema();
    if (!$force && (int) q('SELECT COUNT(*) FROM users')->fetchColumn() > 0) {
        throw new RuntimeException('戻し先のデータベースには、もう利用者がいます。上書きしてよいときだけ --force を付けてください');
    }
    $targetTables = array_flip(db_tables());
    db_foreign_keys(false);
    $total = 0;
    try {
        for ($i = 0; $i < $zip->numFiles; $i++) {
            $name = $zip->getNameIndex($i);
            if (!preg_match('#^db/([A-Za-z0-9_]+)\.jsonl$#', $name, $m)) {
                continue;
            }
            $table = $m[1];
            if (!isset($targetTables[$table])) {
                $log("（表 {$table} はこの版にないので、とばしました）");
                continue;
            }
            $cols = array_flip(db_columns($table));
            db()->beginTransaction();
            db()->exec('DELETE FROM ' . db_quote_name($table));
            $stream = $zip->getStream($name);
            $n = 0;
            $stmts = [];
            while (($line = fgets($stream)) !== false) {
                $row = json_decode($line, true);
                if (!is_array($row)) {
                    continue;
                }
                $row = array_intersect_key($row, $cols); // この版にない列は捨てる
                $keys = array_keys($row);
                $sig = implode(',', $keys);
                if (!isset($stmts[$sig])) {
                    $stmts[$sig] = db()->prepare('INSERT INTO ' . db_quote_name($table) . ' (' . implode(', ', array_map('db_quote_name', $keys))
                        . ') VALUES (' . implode(', ', array_fill(0, count($keys), '?')) . ')');
                }
                $stmts[$sig]->execute(array_values($row));
                $n++;
            }
            fclose($stream);
            db()->commit();
            $total += $n;
        }
    } catch (Throwable $e) {
        if (db()->inTransaction()) {
            db()->rollBack();
        }
        db_foreign_keys(true);
        throw $e;
    }
    db_foreign_keys(true);
    $log("データベース：{$total}件を戻しました");
    // 控えの版から、このプログラムの版まで上げる
    $applied = migrate();
    if ($applied) {
        $log('データベースを新しい版にしました：' . implode(', ', $applied));
    }

    // ファイル
    $uploadDir = (string) cfg('upload_dir');
    $bulletinDir = APP_ROOT . '/storage/bulletins';
    $nFiles = 0;
    for ($i = 0; $i < $zip->numFiles; $i++) {
        $name = $zip->getNameIndex($i);
        $dest = null;
        if (str_starts_with($name, 'files/uploads/')) {
            $dest = $uploadDir . '/' . substr($name, strlen('files/uploads/'));
        } elseif (str_starts_with($name, 'files/bulletins/')) {
            $dest = $bulletinDir . '/' . substr($name, strlen('files/bulletins/'));
        } elseif ($name === 'files/vapid.json') {
            $dest = cfg('storage_dir') . '/vapid.json';
        } elseif ($name === 'config/config.local.php' && $withConfig) {
            $dest = APP_ROOT . '/config/config.local.php';
        }
        if ($dest === null || str_ends_with($name, '/') || str_contains($name, '..')) {
            continue;
        }
        if (!is_dir(dirname($dest))) {
            mkdir(dirname($dest), 0775, true);
        }
        copy("zip://{$file}#{$name}", $dest);
        $nFiles++;
    }
    $zip->close();
    @chmod(cfg('storage_dir') . '/vapid.json', 0600);
    $log("ファイル：{$nFiles}件を戻しました（通知の鍵を含む）");
    // 掲示資料はすべて、このプログラムの storage/bulletins に置いたので、保存先をそこにそろえる
    q('UPDATE bulletins SET base_dir = ?', [$bulletinDir]);
    if (setting('bulletin_dir', '') !== '') {
        set_setting('bulletin_dir', '');
        $log('掲示資料の保存先の設定を、標準（storage/bulletins）に戻しました');
    }
    return $manifest;
}
