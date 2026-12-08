<?php
// サーバーへ配置するときは config.local.php にコピーして値を設定する。
// ここに書いた項目だけが config.php の既定値を上書きする。
return [
    'db' => [
        'driver' => 'mysql',
        'host'   => 'localhost',          // XServerではサーバーパネルに表示されるホスト名
        'port'   => 3306,
        'name'   => 'データベース名',
        'user'   => 'ユーザー名',
        'pass'   => 'パスワード',
    ],
    // 公開フォルダの外を指定する
    'upload_dir' => APP_ROOT . '/storage/uploads',
];
