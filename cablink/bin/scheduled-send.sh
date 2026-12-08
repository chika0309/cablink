#!/bin/sh
# 定期送信を実行する（サーバーの cron から5分ごとに呼ぶ）。
#   cron の設定例（XServer）：分 */5、時・日・月・曜日 *、コマンド sh /home/（サーバーID）/example.com/cablink/bin/scheduled-send.sh
# 送った・送らなかったときだけ storage/scheduled-send.log に1行書く（何もない回は書かない）。
cd "$(dirname "$0")/.." || exit 1
/usr/bin/php8.3 bin/scheduled-send.php >> storage/scheduled-send.log 2>&1
