<?php
// 既定の設定（ローカル試作用）。
// サーバーごとの差分は config/config.local.php に書く（config.local.example.php を参照）。
// 保存先は環境変数 CABLINK_STORAGE で変えられる（CREW_STORAGE は2026年11月までの名前。しばらくはこちらも読む）
$storage = getenv('CABLINK_STORAGE') ?: (getenv('CREW_STORAGE') ?: APP_ROOT . '/storage');

return [
    'timezone'    => 'Asia/Tokyo',
    'storage_dir' => $storage,
    // 通知の送信者として通知サービスへ伝えるURL（空ならアクセス中のURLを使う）
    'push_subject' => '',
    'db' => [
        'driver' => 'sqlite',            // 'sqlite' または 'mysql'
        'path'   => $storage . '/app.sqlite',
        'host'   => 'localhost',
        'port'   => 3306,
        'name'   => '',
        'user'   => '',
        'pass'   => '',
    ],
    'upload_dir'  => $storage . '/uploads',
    'max_file_mb' => 10,    // 1ファイルの上限
    'max_files'   => 5,     // 1メッセージの添付数上限
    'max_body'    => 2000,  // 本文の最大文字数
    'poll_seconds' => 15,   // 新着確認の間隔（画面表示中）
    'poll_hidden_seconds' => 60, // 新着確認の間隔（画面が裏にあるとき）
    'online_seconds' => 60, // 最終応答からこの秒数以内を「画面表示中」とする
    'max_login_failures' => 5,
    'lock_minutes' => 15,
    'allowed_extensions' => [
        'jpg' => 'image/jpeg', 'jpeg' => 'image/jpeg', 'png' => 'image/png',
        'gif' => 'image/gif', 'webp' => 'image/webp', 'heic' => 'image/heic',
        'pdf' => 'application/pdf', 'txt' => 'text/plain', 'csv' => 'text/csv',
        'doc' => 'application/msword',
        'docx' => 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'xls' => 'application/vnd.ms-excel',
        'xlsx' => 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'ppt' => 'application/vnd.ms-powerpoint',
        'pptx' => 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
];
