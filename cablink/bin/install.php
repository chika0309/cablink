<?php
declare(strict_types=1);

// CabLink のインストール（新規）・新しい版への更新を行う。SSH でサーバーに入って実行する。
//
// 新規インストール：
//   php8.3 bin/install.php --public-dir=/home/（ID）/（ドメイン）/public_html/cablink
//   質問に答えていくと、次を行う：
//     1. 動く環境（PHP の版・拡張）の確認
//     2. データベースの設定ファイル（config/config.local.php）を作る（接続できるか確かめる）
//     3. 表を作り、会社名・最初の営業所・最初の運行管理者を登録する（初回パスワードを表示）
//     4. 公開するファイルを公開フォルダに置き、プログラムの場所を教えるファイル（paths.php）を作る
//     5. cron に登録する命令を表示する
//   質問せずに進めるとき：--yes と、次の指定を全部付ける
//     --db=mysql --db-host=… --db-port=3306 --db-name=… --db-user=… --db-pass=…   （SQLite なら --db=sqlite）
//     --company=会社名 --office=最初の営業所の名前 --admin-code=最初の管理者のコード --admin-name=氏名
//     [--push-subject=mailto:連絡先メールアドレス]
//
// 新しい版への更新（プログラムを上書きしたあと）：
//   php8.3 bin/install.php --upgrade --public-dir=…   公開するファイルを置き直し、データベースを新しい版にする
//
// 移行（控えを戻す前の準備）：
//   php8.3 bin/install.php --no-setup --public-dir=…  設定ファイルと公開フォルダだけ用意する（このあと bin/restore.php）
if (PHP_SAPI !== 'cli') {
    exit('コマンドラインから実行してください');
}
define('INSTALL_ROOT', dirname(__DIR__));
require INSTALL_ROOT . '/src/maintenance.php';

$opt = getopt('', [
    'public-dir:', 'db:', 'db-host:', 'db-port:', 'db-name:', 'db-user:', 'db-pass:', 'db-path:',
    'company:', 'office:', 'admin-code:', 'admin-name:', 'push-subject:', 'upgrade', 'no-setup', 'yes', 'help',
]);
$yes = isset($opt['yes']);
$php = PHP_BINARY;

function say(string $s = ''): void { echo $s, "\n"; }
function fail(string $s): never { fwrite(STDERR, "\n中止しました：{$s}\n"); exit(1); }
function ask(string $label, string $default = '', bool $secret = false): string
{
    global $yes;
    if ($yes) {
        return $default;
    }
    echo $label . ($default !== '' && !$secret ? "［{$default}］" : '') . '：';
    if ($secret && DIRECTORY_SEPARATOR === '/') {
        shell_exec('stty -echo');
    }
    $line = fgets(STDIN);
    if ($secret && DIRECTORY_SEPARATOR === '/') {
        shell_exec('stty echo');
        echo "\n";
    }
    $v = trim((string) $line);
    return $v === '' ? $default : $v;
}
function opt_or_ask(string $key, string $label, string $default = '', bool $secret = false): string
{
    global $opt;
    return isset($opt[$key]) ? (string) $opt[$key] : ask($label, $default, $secret);
}

// 公開するファイルを公開フォルダに置き、paths.php にプログラムの場所を書く
function place_public(string $publicDir): void
{
    $publicDir = rtrim($publicDir, '/\\');
    $app = str_replace('\\', '/', realpath(INSTALL_ROOT));
    $target = str_replace('\\', '/', $publicDir);
    if (str_starts_with($app . '/', rtrim($target, '/') . '/')) {
        fail("プログラムのフォルダ（{$app}）が公開フォルダの中にあります。プログラムは公開フォルダの外に置いてください（設定やデータが見えてしまうため）");
    }
    if (!is_dir($publicDir) && !mkdir($publicDir, 0755, true)) {
        fail("公開フォルダを作れません：{$publicDir}");
    }
    $n = 0;
    foreach (files_under(INSTALL_ROOT . '/public') as $rel => $abs) {
        if ($rel === 'paths.php') {
            continue;
        }
        $dest = "{$publicDir}/{$rel}";
        if (!is_dir(dirname($dest))) {
            mkdir(dirname($dest), 0755, true);
        }
        copy($abs, $dest);
        $n++;
    }
    file_put_contents("{$publicDir}/paths.php", "<?php\n// CabLink のプログラムのフォルダ（bin/install.php が書いた）\nreturn " . var_export($app, true) . ";\n");
    say("  公開フォルダに {$n}個のファイルを置きました：{$publicDir}");
    // 新しい公開ファイルを PHP がすぐ読むよう、OPcache の古い内容を捨てるよう案内する
    say('  ※サーバーの PHP が古い内容を覚えていることがあります。表示がおかしいときは、数分待つか、サーバーの管理画面で PHP を再起動してください');
}

function print_cron(): void
{
    global $php;
    $root = str_replace('\\', '/', realpath(INSTALL_ROOT));
    say('cron（サーバーの管理画面の「Cron設定」など）に、次の2つを登録してください：');
    say("  毎日 4:10   {$php} {$root}/bin/cleanup.php > /dev/null 2>&1");
    say("  5分ごと     {$php} {$root}/bin/scheduled-send.php >> {$root}/storage/scheduled-send.log 2>&1");
    say('  （cleanup は古いメッセージ・期限切れの資料の片付け、scheduled-send は定期送信）');
}

if (isset($opt['help'])) {
    say(trim(implode("\n", array_map(fn($l) => preg_replace('#^// ?#', '', $l), array_filter(file(__FILE__), fn($l) => str_starts_with($l, '//'))))));
    exit(0);
}

say('== CabLink のインストール ==');
say('プログラムのフォルダ：' . realpath(INSTALL_ROOT));

// ---- 新しい版への更新 ----
if (isset($opt['upgrade'])) {
    if (!is_file(INSTALL_ROOT . '/config/config.local.php')) {
        fail('設定ファイル（config/config.local.php）がありません。新規インストールなら --upgrade を外してください');
    }
    if (empty($opt['public-dir'])) {
        fail('--public-dir=（公開フォルダ）を指定してください');
    }
    require INSTALL_ROOT . '/src/core.php';
    require INSTALL_ROOT . '/src/migrate.php';
    require INSTALL_ROOT . '/src/push.php';
    $applied = migrate();
    vapid_keys();
    say($applied ? '  データベースを新しい版にしました：' . implode(', ', $applied) : '  データベースは最新です');
    foreach (fix_moved_paths() as $line) {
        say("  {$line}");
    }
    say('  Ver.' . APP_VERSION . '・データベースの版 ' . setting('schema_version'));
    place_public((string) $opt['public-dir']);
    say('更新しました。');
    exit(0);
}

// ---- 1. 動く環境の確認 ----
say("\n1. 動く環境の確認（PHP " . PHP_VERSION . '）');
[$missing, $optional] = requirements_check();
foreach ($optional as $o) {
    say("  （あるとよいもの）{$o}");
}
if ($missing) {
    fail("足りないものがあります：\n  " . implode("\n  ", $missing));
}
say('  OK');

// ---- 2. データベースの設定ファイル ----
$configFile = INSTALL_ROOT . '/config/config.local.php';
say("\n2. データベースの設定");
if (is_file($configFile)) {
    say('  設定ファイルがあるので、そのまま使います：config/config.local.php');
} else {
    $driver = opt_or_ask('db', 'データベースの種類（mysql／sqlite。ふつうは mysql）', 'mysql');
    if (!in_array($driver, ['mysql', 'sqlite'], true)) {
        fail('データベースの種類は mysql か sqlite です');
    }
    [$missing] = requirements_check($driver);
    if ($missing) {
        fail(implode('、', $missing) . ' がありません');
    }
    $config = ['db' => ['driver' => $driver]];
    if ($driver === 'mysql') {
        $config['db'] += [
            'host' => opt_or_ask('db-host', 'データベースのホスト名（XServer ではサーバーパネルに表示）', 'localhost'),
            'port' => (int) opt_or_ask('db-port', 'ポート番号', '3306'),
            'name' => opt_or_ask('db-name', 'データベース名'),
            'user' => opt_or_ask('db-user', 'データベースのユーザー名'),
            'pass' => opt_or_ask('db-pass', 'データベースのパスワード（入力は表示されません）', '', true),
        ];
        try {
            $pdo = new PDO("mysql:host={$config['db']['host']};port={$config['db']['port']};dbname={$config['db']['name']};charset=utf8mb4",
                $config['db']['user'], $config['db']['pass'], [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
            $pdo = null;
        } catch (PDOException $e) {
            fail('データベースに接続できません。ホスト名・データベース名・ユーザー名・パスワードを確かめてください（' . $e->getMessage() . '）');
        }
        say('  データベースに接続できました');
    } else {
        $path = opt_or_ask('db-path', 'SQLite のファイル', INSTALL_ROOT . '/storage/app.sqlite');
        $config['db']['path'] = $path;
        say('  ※SQLite は試しに使うとき向けです。本番は MySQL（MariaDB）をおすすめします');
    }
    $subject = opt_or_ask('push-subject', '通知サービスに伝える連絡先（mailto:メールアドレス。空でもよい）', '');
    if ($subject !== '') {
        $config['push_subject'] = $subject;
    }
    $body = "<?php\n// このサーバーの設定（bin/install.php が作った）。データベースのパスワードを含むので、人に見せない・公開フォルダに置かない\n"
        . 'return ' . var_export($config, true) . ";\n";
    if (file_put_contents($configFile, $body) === false) {
        fail("設定ファイルを書けません：{$configFile}");
    }
    @chmod($configFile, 0600);
    say('  設定ファイルを作りました：config/config.local.php');
}
foreach (['storage', 'storage/uploads', 'storage/bulletins'] as $d) {
    $p = INSTALL_ROOT . "/{$d}";
    if (!is_dir($p)) {
        mkdir($p, 0775, true);
    }
    if (!is_writable($p)) {
        fail("{$d} に書き込めません（フォルダの権限を確かめてください）");
    }
}

// ---- 3. 表と最初の管理者 ----
if (isset($opt['no-setup'])) {
    say("\n3. 表の作成は行いません（--no-setup）。このあと bin/restore.php で控えを戻してください");
} else {
    say("\n3. 表の作成と、最初の運行管理者の登録");
    require INSTALL_ROOT . '/src/core.php';
    require INSTALL_ROOT . '/src/migrate.php';
    require INSTALL_ROOT . '/src/push.php';
    $installed = false;
    try {
        $installed = (int) q('SELECT COUNT(*) FROM users')->fetchColumn() > 0;
    } catch (Throwable $e) {
        $installed = false; // 表がまだない
    }
    if ($installed) {
        fail('このデータベースには、もう CabLink が入っています。新しい版にするときは --upgrade を付けてください');
    }
    $company = opt_or_ask('company', '会社名（ログイン画面などに出る。空でもよい）', '');
    $office = opt_or_ask('office', '最初の営業所の名前', '本社営業所');
    $adminCode = opt_or_ask('admin-code', '最初の運行管理者のコード（ログインに使う番号）', '0001');
    $adminName = opt_or_ask('admin-name', '最初の運行管理者の氏名', '運行管理者');
    try {
        $credentials = run_setup(['admin_code' => $adminCode, 'admin_name' => $adminName, 'company' => $company, 'office' => $office]);
    } catch (Throwable $e) {
        fail('表の作成に失敗しました（' . $e->getMessage() . '）');
    }
    say('  表を作りました（Ver.' . APP_VERSION . '・データベースの版 ' . setting('schema_version') . '）');
    foreach ($credentials as $c) {
        say("  最初の運行管理者：コード {$c['code']}　初回パスワード {$c['password']}（最初のログインで変更します）");
    }
    say('  ※初回パスワードはこの画面にしか出ません。控えてから画面を閉じてください');
}

// ---- 4. 公開フォルダ ----
say("\n4. 公開フォルダ");
$publicDir = (string) ($opt['public-dir'] ?? '');
if ($publicDir === '') {
    $publicDir = ask('公開フォルダ（例：/home/ID/ドメイン/public_html/cablink。空なら置かない）', '');
}
if ($publicDir !== '') {
    place_public($publicDir);
} else {
    say('  置きませんでした。あとで bin/install.php --upgrade --public-dir=… で置けます');
}

// ---- 5. cron ----
say("\n5. 定期的に動かす命令");
print_cron();
say("\nインストールが終わりました。ブラウザで公開フォルダのURL（例：https://ドメイン/cablink/）を開き、最初の運行管理者でログインしてください。");
say('運行管理者の「設定」→「会社名・営業所」で、会社名・営業所を確かめてください。');
