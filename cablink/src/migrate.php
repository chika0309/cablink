<?php
declare(strict_types=1);

// データベースの更新。setting の schema_version を見て、未適用の分だけ実行する。
// どの手順も途中で止まって再実行しても壊れないように書く。

function column_exists(string $table, string $column): bool
{
    if (cfg('db')['driver'] === 'mysql') {
        return (int) q(
            'SELECT COUNT(*) FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
            [$table, $column]
        )->fetchColumn() > 0;
    }
    foreach (db()->query("PRAGMA table_info({$table})") as $col) {
        if ($col['name'] === $column) {
            return true;
        }
    }
    return false;
}

function add_column(string $table, string $column, string $definition): void
{
    if (!column_exists($table, $column)) {
        db()->exec("ALTER TABLE {$table} ADD COLUMN {$column} {$definition}");
    }
}

function create_table(string $name, string $columns): void
{
    $mysql = cfg('db')['driver'] === 'mysql';
    $id = $mysql ? 'INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    $userId = $mysql ? 'INT UNSIGNED' : 'INTEGER';
    $columns = str_replace(['{id}', '{user_id}'], [$id, $userId], $columns);
    $suffix = $mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : '';
    db()->exec("CREATE TABLE IF NOT EXISTS {$name} ({$columns}){$suffix}");
}

// 索引を作る。もうあるときは何もしない（控えを戻すときなど、同じ手順をもう一度通っても止まらないように）
function create_index(string $sql): void
{
    try {
        db()->exec($sql);
    } catch (PDOException $e) {
        if (!preg_match('/already exists|Duplicate key name/i', $e->getMessage())) {
            throw $e;
        }
    }
}

const DEFAULT_QUICK_MESSAGES = [
    'crew' => [
        '👍 了解しました', '🙆 確認しました', '✋ 今は手が離せません', '⏰ 少し遅れます',
        '📞 後で連絡します', '🚕 到着しました', '🙏 ありがとうございます', '🆘 至急連絡ください',
    ],
    'admin' => [
        '👍 了解しました', '🙆 確認しました', '📞 至急連絡ください', '🙇 お疲れ様です',
        '🚗 安全運転でお願いします', '🏢 帰庫してください',
    ],
];

function migrations(): array
{
    return [
        // Ver.0.2.0：無線番号、定型文、通知、勤務形態4種
        2 => function (): void {
            add_column('users', 'radio_no', 'VARCHAR(10) NULL');
            add_column('sessions', 'radio_no', 'VARCHAR(10) NULL');
            add_column('messages', 'is_quick', 'INTEGER NOT NULL DEFAULT 0');
            create_table('quick_messages', '
                id {id},
                audience VARCHAR(10) NOT NULL,
                body VARCHAR(100) NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0');
            create_table('push_subscriptions', '
                id {id},
                user_id {user_id} NOT NULL,
                endpoint TEXT NOT NULL,
                endpoint_hash CHAR(64) NOT NULL UNIQUE,
                p256dh VARCHAR(200) NOT NULL,
                auth VARCHAR(100) NOT NULL,
                created_at DATETIME NOT NULL,
                last_success_at DATETIME NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE');

            q("UPDATE work_types SET name = '隔勤早' WHERE name = '隔日勤務'");
            $order = 1;
            foreach ([['日勤', 14], ['夜勤', 14], ['隔勤早', 24], ['隔勤遅', 24]] as [$name, $hours]) {
                if (!q('SELECT 1 FROM work_types WHERE name = ?', [$name])->fetchColumn()) {
                    q('INSERT INTO work_types (name, logout_hours, sort_order) VALUES (?, ?, ?)', [$name, $hours, $order]);
                }
                q('UPDATE work_types SET sort_order = ? WHERE name = ?', [$order, $name]);
                $order++;
            }

            if ((int) q('SELECT COUNT(*) FROM quick_messages')->fetchColumn() === 0) {
                foreach (DEFAULT_QUICK_MESSAGES as $audience => $bodies) {
                    foreach ($bodies as $i => $body) {
                        q('INSERT INTO quick_messages (audience, body, sort_order) VALUES (?, ?, ?)', [$audience, $body, $i + 1]);
                    }
                }
            }
        },
        // Ver.0.2.1：区分を変更した利用者に残っていた、変更前の区分の受信記録を消す
        3 => function (): void {
            q("DELETE FROM message_recipients
               WHERE user_id IN (SELECT id FROM users WHERE role = 'crew')
                 AND message_id IN (SELECT id FROM messages WHERE target_type = 'admins')");
            q("DELETE FROM message_recipients
               WHERE user_id IN (SELECT id FROM users WHERE role = 'admin')
                 AND message_id IN (SELECT id FROM messages WHERE target_type <> 'admins')");
        },
        // Ver.0.7.0：受信メッセージの削除（自分の画面から）と、送信メッセージの取り消し
        4 => function (): void {
            add_column('message_recipients', 'deleted_at', 'DATETIME NULL');
            add_column('messages', 'retracted_at', 'DATETIME NULL');
        },
        // Ver.0.9.2：通知の登録に端末IDを持たせ、同じ端末の古い登録を整理する。
        // 旧URL（/crew/）時代などの古い登録は一度すべて消す。通知を許可済みの端末は、次にアプリを開いたときに自動で登録し直す。
        5 => function (): void {
            add_column('push_subscriptions', 'device_id', 'VARCHAR(64) NULL');
            q('DELETE FROM push_subscriptions');
        },
        // Ver.0.10.0：運行管理者・オペレーターごとの「乗務員からの通知」の受け取り範囲
        6 => function (): void {
            add_column('users', 'notify_mode', "VARCHAR(10) NOT NULL DEFAULT 'all'");
            add_column('users', 'notify_work_types', 'VARCHAR(255) NULL');
        },
        // Ver.0.12.0：勤務形態の並び順を「隔勤早・隔勤遅・日勤・夜勤」にする（送信先・絞り込み・設定の一覧の順）。
        // 後から足した勤務形態は、この4つの後ろに今の順のまま並べる
        7 => function (): void {
            $order = 1;
            foreach (['隔勤早', '隔勤遅', '日勤', '夜勤'] as $name) {
                if (q('SELECT 1 FROM work_types WHERE name = ?', [$name])->fetchColumn()) {
                    q('UPDATE work_types SET sort_order = ? WHERE name = ?', [$order++, $name]);
                }
            }
            $others = q("SELECT id FROM work_types WHERE name NOT IN ('隔勤早', '隔勤遅', '日勤', '夜勤') ORDER BY sort_order, id")
                ->fetchAll(PDO::FETCH_COLUMN);
            foreach ($others as $id) {
                q('UPDATE work_types SET sort_order = ? WHERE id = ?', [$order++, $id]);
            }
        },
        // Ver.0.13.0：まとめて送信の定型文（audience = 'broadcast'、1つ300文字まで）を入れられるよう、本文の欄を広げる
        //   SQLite は VARCHAR の長さを見ないので、変更は MySQL（MariaDB）だけ
        8 => function (): void {
            if (cfg('db')['driver'] === 'mysql') {
                db()->exec('ALTER TABLE quick_messages MODIFY body VARCHAR(400) NOT NULL');
            }
        },
        // Ver.0.14.0：定期送信（登録と、実行の記録）
        9 => function (): void {
            create_table('schedules', '
                id {id},
                name VARCHAR(50) NOT NULL DEFAULT \'\',
                send_hour INTEGER NOT NULL,
                send_minute INTEGER NOT NULL,
                weekdays VARCHAR(7) NOT NULL,
                target_type VARCHAR(10) NOT NULL,
                target_id INTEGER NULL,
                user_ids TEXT NULL,
                body TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                last_run_on VARCHAR(10) NULL,
                updated_by_name VARCHAR(100) NULL,
                created_at DATETIME NOT NULL,
                updated_at DATETIME NOT NULL');
            create_table('schedule_runs', '
                id {id},
                schedule_id INTEGER NULL,
                schedule_name VARCHAR(50) NOT NULL,
                scheduled_for DATETIME NOT NULL,
                run_at DATETIME NOT NULL,
                target_label VARCHAR(120) NOT NULL,
                status VARCHAR(10) NOT NULL,
                recipient_count INTEGER NOT NULL DEFAULT 0,
                message_id BIGINT NULL,
                note VARCHAR(255) NULL');
        },
        // Ver.0.15.0：掲示資料（画像・PDF）と、乗務員が開いた記録
        10 => function (): void {
            create_table('bulletins', '
                id {id},
                title VARCHAR(200) NOT NULL,
                memo VARCHAR(500) NULL,
                original_name VARCHAR(255) NOT NULL,
                mime VARCHAR(60) NOT NULL,
                size_bytes BIGINT NOT NULL,
                base_dir VARCHAR(500) NOT NULL,
                rel_path VARCHAR(300) NOT NULL,
                publish_at DATETIME NOT NULL,
                expire_at DATETIME NULL,
                deleted_at DATETIME NULL,
                deleted_reason VARCHAR(10) NULL,
                created_by_name VARCHAR(100) NOT NULL,
                updated_by_name VARCHAR(100) NULL,
                created_at DATETIME NOT NULL,
                updated_at DATETIME NOT NULL');
            create_table('bulletin_reads', '
                bulletin_id INTEGER NOT NULL,
                user_id INTEGER NOT NULL,
                read_at DATETIME NOT NULL,
                PRIMARY KEY (bulletin_id, user_id)');
        },
        // Ver.0.16.0：トーク一覧のピン留め（運行管理者・オペレーターごと）と、開かずに「既読にする」
        //   silent_read = 1：一覧の「既読にする」で消しただけ（自分の未読の数字は消えるが、乗務員の画面の「既読」には数えない）
        11 => function (): void {
            create_table('thread_pins', '
                user_id INTEGER NOT NULL,
                crew_id INTEGER NOT NULL,
                created_at DATETIME NOT NULL,
                PRIMARY KEY (user_id, crew_id)');
            add_column('message_recipients', 'silent_read', 'INTEGER NOT NULL DEFAULT 0');
        },
        // Ver.0.17.0：パスワード付きの掲示資料と、操作ログ
        12 => function (): void {
            add_column('bulletins', 'password_hash', 'VARCHAR(255) NULL');
            // パスワード付きでPDFを登録したときは、ページごとの画像に変えて保存する（ページ数）
            add_column('bulletins', 'page_count', 'INTEGER NOT NULL DEFAULT 1');
            create_table('audit_logs', '
                id {id},
                at DATETIME NOT NULL,
                user_id INTEGER NULL,
                user_code VARCHAR(30) NULL,
                user_name VARCHAR(100) NULL,
                role VARCHAR(10) NULL,
                action VARCHAR(40) NOT NULL,
                target_type VARCHAR(20) NULL,
                target_id INTEGER NULL,
                target VARCHAR(200) NULL,
                detail VARCHAR(500) NULL,
                ip VARCHAR(45) NULL,
                ua VARCHAR(200) NULL');
            create_index('CREATE INDEX idx_audit_at ON audit_logs (at)');
            create_index('CREATE INDEX idx_audit_target ON audit_logs (target_type, target_id)');
        },
        // Ver.0.18.0：掲示資料の資料番号（0001〜9999。使い切ったら1に戻り、空いている番号を使う）と、ファイルを差し替えた日時
        13 => function (): void {
            add_column('bulletins', 'doc_no', 'INTEGER NULL');
            add_column('bulletins', 'replaced_at', 'DATETIME NULL');
            // これまでの資料は、今まで表示していた番号（id）をそのまま資料番号にする
            q('UPDATE bulletins SET doc_no = id WHERE id <= 9999');
            create_index('CREATE INDEX idx_bulletins_no ON bulletins (doc_no)');
            set_setting('bulletin_last_no', (string) (int) q('SELECT MAX(doc_no) FROM bulletins')->fetchColumn());
        },
        // Ver.0.19.0：掲示資料のグループ（資料の種類。1つの資料に2つまで）
        14 => function (): void {
            create_table('bulletin_groups', '
                id {id},
                name VARCHAR(20) NOT NULL,
                color INTEGER NOT NULL DEFAULT 0,
                created_at DATETIME NOT NULL');
            create_table('bulletin_group_links', '
                bulletin_id INTEGER NOT NULL,
                group_id INTEGER NOT NULL,
                PRIMARY KEY (bulletin_id, group_id)');
        },
        // Ver.0.20.0：掲示資料の一時停止（止めている間は、乗務員・オペレーターに見せない）
        15 => function (): void {
            add_column('bulletins', 'paused_at', 'DATETIME NULL');
        },
        // Ver.0.22.0：乗務員に新しい掲示資料を知らせた日時（この日時より後に追加・更新された資料だけを知らせる）
        16 => function (): void {
            add_column('users', 'bulletin_notice_at', 'DATETIME NULL');
        },
        // Ver.0.23.0：会社名と営業所。
        //   users.office_id         … 所属営業所（乗務員）・ふだんの営業所（運行管理者・オペレーター）
        //   users.current_office_id … 運行管理者・オペレーターが最後のログインで選んだ営業所（通知の宛先を決めるのに使う）
        //   sessions.office_id      … そのログインで選んだ営業所
        //   schedules.office_id     … 営業所だけを見るオペレーターが登録した定期送信（その営業所の乗務員だけに送る。NULL は全体）
        //   audit_logs.office       … 操作した人の営業所名
        17 => function (): void {
            create_table('offices', '
                id {id},
                name VARCHAR(40) NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at DATETIME NOT NULL');
            add_column('users', 'office_id', 'INTEGER NULL');
            add_column('users', 'current_office_id', 'INTEGER NULL');
            add_column('sessions', 'office_id', 'INTEGER NULL');
            add_column('schedules', 'office_id', 'INTEGER NULL');
            add_column('audit_logs', 'office', 'VARCHAR(40) NULL');
            // 最初の営業所を1つ作り、今いる全員をそこに所属させる（名前は設定画面で変えられる）
            if (!(int) q('SELECT COUNT(*) FROM offices')->fetchColumn()) {
                q('INSERT INTO offices (name, sort_order, created_at) VALUES (?, 1, ?)', ['本社営業所', now()]);
            }
            $first = (int) q('SELECT MIN(id) FROM offices')->fetchColumn();
            q('UPDATE users SET office_id = ? WHERE office_id IS NULL', [$first]);
        },
        // Ver.0.27.0：通知の登録を、どのアドレス（ホスト名）で開いた CabLink から行ったか。
        //   アドレスを変えたとき（taxi-memo.com/cablink/ → cablink.taxi-memo.com）、移り終わったあとに古いアドレスの登録だけを消せるようにする。
        //   これより前の登録は NULL（古いアドレス）
        18 => function (): void {
            add_column('push_subscriptions', 'site_host', 'VARCHAR(255) NULL');
        },
        // Ver.0.27.2：通知の登録を、その端末のログイン（sessions.token_hash）に結び付ける。
        //   ログアウト・自動ログアウトでそのログインが終わったら、その端末には通知を送らない（ログインし直すと、自動でまた結び付く）。
        //   これより前の登録は NULL（結び付けなし。次にその端末で CabLink を開いたときに結び付く）
        19 => function (): void {
            add_column('push_subscriptions', 'session_hash', 'VARCHAR(64) NULL');
        },
        // Ver.0.28.0：日報（乗務員の勤務・営業の記録）の第1段階：勤務（出庫・帰庫・休憩・オドメーター・帰庫前の通知）。
        //   日報は本人だけが見る（運行管理者・オペレーターには見せない）。会社ごとに設定でオン・オフ（nippou_enabled）。
        //   work_types.restraint_minutes … 最大拘束時間（出庫から帰庫期限までの時間）。NULL は設定の既定値
        //   users.duty_alarms            … 帰庫期限の何分前に通知するか（カンマ区切り。最大2つ）。NULL は既定（60分前・30分前）
        //   duties                        … 1回の勤務（出庫〜帰庫）。帰庫期限・通知の分数は出庫のときの値を写して持つ
        //   duty_breaks                   … 勤務中の休憩
        20 => function (): void {
            add_column('work_types', 'restraint_minutes', 'INTEGER NULL');
            add_column('users', 'duty_alarms', 'VARCHAR(20) NULL');
            create_table('duties', '
                id {id},
                user_id {user_id} NOT NULL,
                work_date DATE NOT NULL,
                started_at DATETIME NOT NULL,
                due_at DATETIME NULL,
                ended_at DATETIME NULL,
                odo_start INTEGER NULL,
                odo_end INTEGER NULL,
                restraint_minutes INTEGER NULL,
                alarm_minutes VARCHAR(20) NULL,
                alarms_sent VARCHAR(60) NULL,
                created_at DATETIME NOT NULL,
                updated_at DATETIME NOT NULL');
            create_index('CREATE INDEX idx_duties_user_date ON duties (user_id, work_date)');
            create_index('CREATE INDEX idx_duties_open ON duties (ended_at, due_at)');
            create_table('duty_breaks', '
                id {id},
                duty_id INTEGER NOT NULL,
                started_at DATETIME NOT NULL,
                ended_at DATETIME NULL');
            create_index('CREATE INDEX idx_duty_breaks_duty ON duty_breaks (duty_id)');
            // 最大拘束時間の初めの値：名前に「隔」が入る勤務形態（隔日勤務）は22時間、それ以外は13時間（運行管理者が設定画面で変えられる）
            q("UPDATE work_types SET restraint_minutes = 1320 WHERE restraint_minutes IS NULL AND name LIKE '%隔%'");
            q('UPDATE work_types SET restraint_minutes = 780 WHERE restraint_minutes IS NULL');
        },
        // Ver.0.29.0：乗務記録の第2段階：営業（実車）の記録。本人だけが見る。
        //   trips … 1回の営業。開始・終了の日時と位置（住所）、清算後に入れる配車の種類・迎車料・指定・金額・支払い方法・メモ。
        //           duty_id は営業を始めたときの勤務（出庫していなければ NULL）
        21 => function (): void {
            create_table('trips', '
                id {id},
                user_id {user_id} NOT NULL,
                duty_id INTEGER NULL,
                started_at DATETIME NOT NULL,
                start_lat DECIMAL(9,6) NULL,
                start_lng DECIMAL(9,6) NULL,
                start_address VARCHAR(120) NULL,
                ended_at DATETIME NULL,
                end_lat DECIMAL(9,6) NULL,
                end_lng DECIMAL(9,6) NULL,
                end_address VARCHAR(120) NULL,
                dispatch_type VARCHAR(20) NULL,
                pickup_fee SMALLINT NOT NULL DEFAULT 0,
                time_designated SMALLINT NOT NULL DEFAULT 0,
                car_designated SMALLINT NOT NULL DEFAULT 0,
                fare INTEGER NULL,
                etc_fee INTEGER NULL,
                other_fee INTEGER NULL,
                payment VARCHAR(20) NULL,
                memo VARCHAR(400) NULL,
                settled SMALLINT NOT NULL DEFAULT 0,
                created_at DATETIME NOT NULL,
                updated_at DATETIME NOT NULL');
            create_index('CREATE INDEX idx_trips_user_start ON trips (user_id, started_at)');
            create_index('CREATE INDEX idx_trips_duty ON trips (duty_id)');
        },
        // Ver.0.31.0：乗務記録の第4段階：月の目標（本人だけが見る）。ym は「2026-11」の形
        22 => function (): void {
            create_table('duty_goals', '
                id {id},
                user_id {user_id} NOT NULL,
                ym CHAR(7) NOT NULL,
                revenue_goal INTEGER NULL,
                planned_shifts INTEGER NULL,
                updated_at DATETIME NOT NULL');
            create_index('CREATE UNIQUE INDEX idx_duty_goals_user_ym ON duty_goals (user_id, ym)');
        },
        // Ver.0.32.0：清算の「指定料他」（迎車料・時間指定料・車種指定料など。運行管理者が設定した額を、ボタンで加算する）
        23 => function (): void {
            add_column('trips', 'designation_fee', 'INTEGER NULL');
        },
        // Ver.0.34.0：乗務記録の営業（乗車地・降車地・金額・メモ）と月の目標を、どこに保存するか（乗務員ごと）。
        //   server … CabLink のサーバー（これまでどおり）／ local … 乗務員のスマホの中だけ（サーバーには置かない）
        24 => function (): void {
            add_column('users', 'nippou_storage', "VARCHAR(10) NOT NULL DEFAULT 'server'");
        },
        // Ver.0.35.0：天気・チップと、あとで「曜日・天気・時間帯・エリアごとの売上」を調べるための項目。
        //   duties.weather       … その日の天気（晴れ／くもり／雨／雪）。出庫したときに気象庁の予報から自動で入れ、あとから直せる
        //   trips.weather        … 営業を始めたときの天気（勤務の天気を写す）
        //   trips.tip            … チップ（売上・営業収入には入れない）
        //   trips.start_dow/hour … 営業開始の曜日（0＝日曜）と時（0〜23）
        //   trips.start_/end_muni_cd・city・town … 乗車地・降車地の市区町村コード・市区町村名・町名
        25 => function (): void {
            add_column('duties', 'weather', 'VARCHAR(10) NULL');
            add_column('duties', 'weather_text', 'VARCHAR(60) NULL');
            add_column('duties', 'weather_code', 'INTEGER NULL');
            add_column('duties', 'weather_area', 'VARCHAR(40) NULL');
            add_column('duties', 'weather_auto', 'SMALLINT NOT NULL DEFAULT 0');
            add_column('trips', 'tip', 'INTEGER NULL');
            add_column('trips', 'weather', 'VARCHAR(10) NULL');
            add_column('trips', 'start_dow', 'SMALLINT NULL');
            add_column('trips', 'start_hour', 'SMALLINT NULL');
            add_column('trips', 'start_muni_cd', 'VARCHAR(6) NULL');
            add_column('trips', 'start_city', 'VARCHAR(40) NULL');
            add_column('trips', 'start_town', 'VARCHAR(60) NULL');
            add_column('trips', 'end_muni_cd', 'VARCHAR(6) NULL');
            add_column('trips', 'end_city', 'VARCHAR(40) NULL');
            add_column('trips', 'end_town', 'VARCHAR(60) NULL');
            create_index('CREATE INDEX idx_trips_user_dow_hour ON trips (user_id, start_dow, start_hour)');
            create_index('CREATE INDEX idx_trips_user_city ON trips (user_id, start_city)');
            // これまでの営業にも、曜日と時を入れておく（ver.0.35.0）
            foreach (q('SELECT id, started_at FROM trips')->fetchAll() as $t) {
                $ts = strtotime((string) $t['started_at']);
                q('UPDATE trips SET start_dow = ?, start_hour = ? WHERE id = ?', [(int) date('w', $ts), (int) date('G', $ts), $t['id']]);
            }
        },
        // Ver.0.37.0：清算の入力を「料金（お客様から頂く総額）」中心に変える。
        //   trips.charge_cash        … 料金のうち現収（現金）
        //   trips.charge_uncollected … 料金のうち未収（クレジット・福祉券など。支払い方法は payment）
        //   運賃（fare）は「料金 − 指定料他 − ETC − その他」で、保存のときに計算して入れる（集計はこれまでどおり fare を使う）
        // これまでの営業は、料金＝運賃＋指定料他＋ETC＋その他 とし、支払い方法が「現金」なら現収、それ以外は未収にする
        26 => function (): void {
            add_column('trips', 'charge_cash', 'INTEGER NULL');
            add_column('trips', 'charge_uncollected', 'INTEGER NULL');
            foreach (q('SELECT id, fare, designation_fee, etc_fee, other_fee, payment FROM trips WHERE charge_cash IS NULL AND charge_uncollected IS NULL')->fetchAll() as $t) {
                if ($t['fare'] === null && $t['designation_fee'] === null && $t['etc_fee'] === null && $t['other_fee'] === null) {
                    continue;   // まだ清算の入力をしていない営業
                }
                $total = (int) $t['fare'] + (int) $t['designation_fee'] + (int) $t['etc_fee'] + (int) $t['other_fee'];
                if ((string) $t['payment'] === '現金') {
                    q('UPDATE trips SET charge_cash = ?, charge_uncollected = NULL, payment = NULL WHERE id = ?', [$total, $t['id']]);
                } else {
                    q('UPDATE trips SET charge_cash = NULL, charge_uncollected = ? WHERE id = ?', [$total, $t['id']]);
                }
            }
            // 支払い方法の一覧（設定）から「現金」を外す（料金の現収が現金。一覧は未収の支払い方法）
            $raw = setting('trip_payments', '');
            $list = $raw === '' ? null : json_decode($raw, true);
            if (is_array($list) && in_array('現金', $list, true)) {
                $list = array_values(array_filter($list, fn($v) => $v !== '現金'));
                set_setting('trip_payments', $list ? json_encode($list, JSON_UNESCAPED_UNICODE) : '');
            }
        },
        // Ver.0.38.0：休憩の通知。勤務形態ごとに「出庫または前の休憩から何分たったら休憩をすすめるか」（NULL・0 は通知しない）。
        //   duties.break_alert_ref … 休憩の通知を送ったときの起点（出庫時刻か、前の休憩の終わり）。同じ起点では1回だけ送る
        27 => function (): void {
            add_column('work_types', 'break_alert_minutes', 'INTEGER NULL');
            add_column('duties', 'break_alert_ref', 'DATETIME NULL');
        },
        // Ver.0.40.0：掲示資料のフォルダ（3段まで）。資料は1つのフォルダに入る（folder_id が NULL なら、いちばん上）。
        //   グループ（種類のラベル）はこれまでどおり別に使う
        28 => function (): void {
            create_table('bulletin_folders', '
                id {id},
                parent_id INTEGER NULL,
                name VARCHAR(40) NOT NULL,
                created_at DATETIME NOT NULL,
                updated_at DATETIME NOT NULL');
            create_index('CREATE INDEX idx_bulletin_folders_parent ON bulletin_folders (parent_id)');
            add_column('bulletins', 'folder_id', 'INTEGER NULL');
            create_index('CREATE INDEX idx_bulletins_folder ON bulletins (folder_id)');
        },
        // Ver.0.41.0：営業の記録の種類（迎車キャンセル・メーター誤操作）。sales（ひとりで使う乗務記録）と同じ決まり。
        //   trips.outcome     … 空＝通常の営業／cancel_customer＝お客様都合迎車キャンセル／cancel_crew＝乗務員都合迎車キャンセル／misop＝メーター誤操作
        //   trips.misop_items … メーター誤操作で間違って押したもの（迎車・時間指定(予約)・車種指定。カンマ区切り）
        //   キャンセル・誤操作は金額なしで、営業回数に1件として数える（売上・営業収入・実車時間・平均単価には入れない）
        29 => function (): void {
            add_column('trips', 'outcome', 'VARCHAR(20) NULL');
            add_column('trips', 'misop_items', 'VARCHAR(60) NULL');
        },
        // Ver.0.43.0：金額を入力しない使い方（時間と位置だけ記録する乗務員向け。本人の設定）
        //   users.nippou_no_money … 1＝金額を入力しない（営業終了で清算を出さず、一覧・集計も金額を出さない）
        30 => function (): void {
            add_column('users', 'nippou_no_money', 'SMALLINT NOT NULL DEFAULT 0');
        },
    ];
}

// プログラムのフォルダを移した・名前を変えたとき（例：crew-message → cablink、別のサーバーへの移行）に、
// 掲示資料の保存先（bulletins.base_dir・設定の bulletin_dir）に残っている古いフォルダを、今のフォルダに直す。
// 古い場所がもうなく、「…/storage/bulletins」で終わり、今の APP_ROOT の同じ場所があるときだけ直す（ほかの場所を指定していたものは触らない）
function fix_moved_paths(): array
{
    $out = [];
    $now = APP_ROOT . '/storage/bulletins';
    if (!is_dir($now)) {
        return $out;
    }
    foreach (q('SELECT DISTINCT base_dir FROM bulletins')->fetchAll(PDO::FETCH_COLUMN) as $dir) {
        if ($dir === $now || is_dir((string) $dir) || !str_ends_with(rtrim((string) $dir, '/'), '/storage/bulletins')) {
            continue;
        }
        $n = q('UPDATE bulletins SET base_dir = ? WHERE base_dir = ?', [$now, $dir])->rowCount();
        $out[] = "掲示資料の保存先を直しました：{$dir} → {$now}（{$n}件）";
    }
    $setting = setting('bulletin_dir', '');
    if ($setting !== '' && !is_dir($setting) && str_ends_with(rtrim($setting, '/'), '/storage/bulletins')) {
        set_setting('bulletin_dir', $now);
        $out[] = "掲示資料の保存先の設定を直しました：{$setting} → {$now}";
    }
    return $out;
}

function migrate(): array
{
    $current = (int) setting('schema_version', '1');
    $applied = [];
    foreach (migrations() as $version => $step) {
        if ($version > $current) {
            $step();
            set_setting('schema_version', (string) $version);
            $applied[] = $version;
        }
    }
    return $applied;
}
