<?php
declare(strict_types=1);

$root = require __DIR__ . '/paths.php';
require $root . '/src/core.php';
require $root . '/src/auth.php';
require $root . '/src/push.php';
require $root . '/src/messages.php';
require $root . '/src/admin.php';
require $root . '/src/schedules.php';
require $root . '/src/bulletins.php';
require $root . '/src/audit.php';
require $root . '/src/offices.php';
require $root . '/src/duty.php';
require_once $root . '/src/site.php';

header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

$action = is_string($_GET['action'] ?? null) ? $_GET['action'] : '';

// サブドメインに置いたとき：親のサイトの運行ナビが、未読の要約（unread_summary）だけを読めるようにする（ログインの Cookie つき）
if ($action === 'unread_summary' && in_array($origin = (string) ($_SERVER['HTTP_ORIGIN'] ?? ''), embed_site_origins(), true)) {
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Access-Control-Allow-Credentials: true');
    header('Vary: Origin');
}
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

function request_data(): array
{
    if (str_starts_with($_SERVER['CONTENT_TYPE'] ?? '', 'application/json')) {
        $data = json_decode((string) file_get_contents('php://input'), true);
        return is_array($data) ? $data : [];
    }
    return $_POST;
}

try {
    $get = [
        'session' => fn() => session_payload(current_session()),
        'public_info' => fn() => public_info(),
        'org_settings' => fn() => org_settings(),
        'poll' => fn() => poll($_GET),
        'timeline' => fn() => timeline(),
        'threads' => fn() => threads(),
        'thread' => fn() => thread((int) ($_GET['user_id'] ?? 0)),
        'broadcasts' => fn() => broadcasts(),
        'readers' => fn() => readers((int) ($_GET['id'] ?? 0)),
        'users' => fn() => list_users(),
        'online' => fn() => online_status(),
        'work_types' => fn() => work_types(),
        'settings' => fn() => get_settings(),
        'quick_messages' => fn() => quick_messages(),
        'broadcast_quick' => fn() => broadcast_quick_messages(),
        'schedules' => fn() => schedules(),
        'bulletins' => fn() => bulletins($_GET),
        'bulletin_info' => fn() => bulletin_info((int) ($_GET['id'] ?? 0)),
        'bulletin_readers' => fn() => bulletin_readers((int) ($_GET['id'] ?? 0)),
        'bulletin_settings' => fn() => bulletin_settings(),
        'bulletin_groups' => fn() => bulletin_groups(),
        'bulletin_notice' => fn() => bulletin_notice(),
        'audit_logs' => fn() => audit_logs($_GET),
        'schedule_runs' => fn() => schedule_runs(),
        'notify_summary' => fn() => notify_summary(),
        'unread_summary' => fn() => unread_summary(),
        'duty_status' => fn() => duty_status(),
        'duty_detail' => fn() => duty_detail((int) ($_GET['id'] ?? 0)),
        'duty_month' => fn() => duty_month($_GET),
        'duty_export' => fn() => duty_export(),
    ];
    $post = [
        'logout' => fn($in) => logout($in),
        'change_password' => fn($in) => change_password($in),
        'radio_update' => fn($in) => update_radio($in),
        'send_to_admins' => fn($in) => send_to_admins($in),
        'mark_read' => fn($in) => mark_read_crew(),
        'message_delete' => fn($in) => delete_received($in),
        'message_retract' => fn($in) => retract_message($in),
        'send' => fn($in) => send_from_admin($in),
        'handle_thread' => fn($in) => handle_thread($in),
        'thread_pin' => fn($in) => set_thread_pin($in),
        'thread_mark_read' => fn($in) => mark_thread_read_quietly($in),
        'thread_delete' => fn($in) => delete_thread($in),
        'user_create' => fn($in) => create_user($in),
        'user_update' => fn($in) => update_user($in),
        'user_set_active' => fn($in) => set_user_active($in),
        'user_delete' => fn($in) => delete_user($in),
        'user_reset_password' => fn($in) => reset_password($in),
        'users_reset_passwords' => fn($in) => reset_passwords($in),
        'force_logout' => fn($in) => force_logout($in),
        'users_import' => fn($in) => import_users($in),
        'work_type_save' => fn($in) => save_work_type($in),
        'work_type_delete' => fn($in) => delete_work_type($in),
        'settings_save' => fn($in) => save_settings($in),
        'quick_messages_save' => fn($in) => save_quick_messages($in),
        'broadcast_quick_save' => fn($in) => save_broadcast_quick_messages($in),
        'schedule_save' => fn($in) => save_schedule($in),
        'bulletin_create' => fn($in) => create_bulletins($in),
        'bulletin_update' => fn($in) => update_bulletin($in),
        'bulletin_replace' => fn($in) => replace_bulletin($in),
        'bulletin_pause' => fn($in) => pause_bulletin($in),
        'bulletin_notice_seen' => fn() => bulletin_notice_seen(),
        'call_contacts_save' => fn($in) => save_call_contacts($in),
        'org_settings_save' => fn($in) => save_org_settings($in),
        'office_save' => fn($in) => save_office($in),
        'office_sort' => fn($in) => sort_offices($in),
        'office_delete' => fn($in) => delete_office($in),
        'bulletin_delete' => fn($in) => delete_bulletin($in),
        'bulletin_restore' => fn($in) => restore_bulletin($in),
        'bulletin_settings_save' => fn($in) => save_bulletin_settings($in),
        'bulletin_group_create' => fn($in) => create_bulletin_group($in),
        'bulletin_group_delete' => fn($in) => delete_bulletin_group($in),
        'bulletin_folder_create' => fn($in) => create_bulletin_folder($in),
        'bulletin_folder_rename' => fn($in) => rename_bulletin_folder($in),
        'bulletin_folder_delete' => fn($in) => delete_bulletin_folder($in),
        'bulletin_move' => fn($in) => move_bulletins($in),
        'bulletin_unlock' => fn($in) => bulletin_unlock($in),
        'schedule_set_active' => fn($in) => set_schedule_active($in),
        'schedule_delete' => fn($in) => delete_schedule($in),
        'push_subscribe' => fn($in) => push_subscribe($in),
        'push_unsubscribe' => fn($in) => push_unsubscribe($in),
        'push_test' => fn($in) => push_test(),
        'notify_prefs_save' => fn($in) => save_notify_prefs($in),
        // 日報（本人だけ。操作ログには残さない）
        'duty_start' => fn($in) => duty_start($in),
        'duty_break' => fn($in) => duty_break($in),
        'duty_end' => fn($in) => duty_end($in),
        'duty_save' => fn($in) => duty_save($in),
        'duty_delete' => fn($in) => duty_delete($in),
        'duty_alarm_save' => fn($in) => duty_alarm_save($in),
        'duty_goal_save' => fn($in) => duty_goal_save($in),
        'duty_storage_save' => fn($in) => duty_storage_save($in),
        'duty_no_money_save' => fn($in) => duty_no_money_save($in),
        'trip_geocode' => fn($in) => trip_geocode($in),
        'duty_weather' => fn($in) => duty_weather($in),
        'duty_weather_save' => fn($in) => duty_weather_save($in),
        'duty_purge' => fn($in) => duty_purge($in),
        'trip_start' => fn($in) => trip_start($in),
        'trip_end' => fn($in) => trip_end($in),
        'trip_save' => fn($in) => trip_save($in),
        'trip_delete' => fn($in) => trip_delete($in),
        'nippou_settings_save' => fn($in) => nippou_settings_save($in),
    ];

    if ($method === 'GET' && $action === 'download') {
        download((int) ($_GET['id'] ?? 0), ($_GET['inline'] ?? '') === '1');
        exit;
    }
    if ($method === 'GET' && $action === 'bulletin_file') {
        bulletin_file((int) ($_GET['id'] ?? 0), ($_GET['download'] ?? '') === '1', (string) ($_GET['t'] ?? ''), (int) ($_GET['page'] ?? 1));
        exit;
    }
    if ($method === 'GET' && $action === 'bulletin_zip') {
        bulletin_zip((string) ($_GET['ids'] ?? ''));
        exit;
    }
    if ($method === 'GET' && $action === 'audit_csv') {
        audit_csv($_GET);
        exit;
    }
    if ($method === 'POST' && $action === 'login') {
        $in = request_data();
        try {
            $result = login($in);
        } catch (ApiError $e) {
            // ログインの失敗も記録する（入力された乗務員CDだけ。パスワードは残さない）
            $code = mb_substr(trim((string) ($in['code'] ?? '')), 0, 30);
            $u = $code === '' ? false : q('SELECT id, code, name, role FROM users WHERE code = ?', [$code])->fetch();
            audit_log('login_failed', $u ?: null, [], $u ? '' : '登録のない乗務員CD', $code === '' ? '（空欄）' : $code);
            throw $e;
        }
        // 営業所を選んでもらうための返事（まだログインしていない）は記録しない
        if (empty($result['need_office'])) {
            audit_log('login', current_session(), [], 'ログアウトまで ' . ($result['seconds_left'] > 315360000 / 2 ? 'なし' : floor($result['seconds_left'] / 3600) . '時間')
                . (($result['user']['radio_no'] ?? null) ? '　無線番号：' . $result['user']['radio_no'] : ''));
        }
    } elseif ($method === 'GET' && isset($get[$action])) {
        $result = $get[$action]();
    } elseif ($method === 'POST' && isset($post[$action])) {
        require_csrf();
        $contentLength = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
        if ($contentLength > 0 && empty($_POST) && empty($_FILES)
            && !str_starts_with($_SERVER['CONTENT_TYPE'] ?? '', 'application/json')) {
            throw new ApiError('送信データが大きすぎます');
        }
        $in = request_data();
        // 操作ログ：操作する人と対象を、操作の前に調べておく（ログアウト・削除のあとでは分からないため）
        $actor = current_session();
        $described = isset(AUDIT_ACTIONS[$action]) && !in_array($action, AUDIT_SELF_LOGGED, true) ? audit_describe($action, $in) : null;
        $result = $post[$action]($in);
        if ($described !== null) {
            [$target, $detail] = $described;
            if ($action === 'bulletin_create' && !empty($result['ids'])) {
                $target['id'] = $result['ids'][0];
            }
            if (in_array($action, ['send', 'send_to_admins'], true) && !empty($result['id'])) {
                $detail = trim("#{$result['id']}　{$detail}");
            }
            if ($action === 'bulletin_group_create' && !empty($result['group']['id'])) {
                $target['id'] = $result['group']['id'];
            }
            if ($action === 'user_create' && !empty($result['id'])) {
                $target['id'] = $result['id'];
            }
            audit_log($action, $actor, $target, $detail);
        }
    } else {
        throw new ApiError('不明な操作です', 404);
    }
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($result, JSON_UNESCAPED_UNICODE);
} catch (ApiError $e) {
    http_response_code($e->status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(['error' => $e->getMessage()], JSON_UNESCAPED_UNICODE);
} catch (Throwable $e) {
    error_log((string) $e);
    http_response_code(500);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(['error' => 'サーバーでエラーが発生しました'], JSON_UNESCAPED_UNICODE);
}

// 応答を返してから通知を送る（送信者を待たせない）
if (push_pending()) {
    ignore_user_abort(true);
    if (function_exists('fastcgi_finish_request')) {
        fastcgi_finish_request();
    }
    try {
        push_flush();
    } catch (Throwable $e) {
        error_log((string) $e);
    }
}
