#!/bin/zsh
set -eu
umask 077
dir="$HOME/.config/beecount-hk"
[[ -s "$dir/recovery.agekey" ]] || { echo '找不到备份恢复私钥'; exit 1; }
client="$dir/google-desktop.json"
[[ -s "$client" ]] || { echo '缺少专用 Google 桌面客户端 JSON。请先按照部署说明保存到本机。'; exit 1; }
case "${1:-}" in
  "") mode=enable ;;
  --reauthorize) mode=renew ;;
  *) echo '用法：enable-drive.command [--reauthorize]' >&2; exit 2 ;;
esac
opts=(-o ConnectTimeout=25 -o ServerAliveInterval=15 -o ExitOnForwardFailure=yes)
if [[ -S "$dir/googlectl" ]]; then opts+=(-S "$dir/googlectl"); fi
echo '请在这台 Mac 的浏览器中打开下方 127.0.0.1 链接，选择 Google One 账号并同意 rclone 访问其创建的文件。无需发送密码或授权码。'
ssh "${opts[@]}" -L 127.0.0.1:53682:127.0.0.1:53682 hk "bash /opt/beecount/current/deploy/authorize-drive.sh $mode" < "$client"
echo '上传成功，正在通过 SSH 回读恢复校验。私钥临时放在 HK 的 /run 中，任务结束立即清理。'
ssh "${opts[@]}" hk 'set -eu
umask 077
t=$(mktemp -d /run/beecount-test.XXXXXX)
trap "rm -rf $t" EXIT
cat > "$t/key"
stamp=$(cat /var/backups/beecount/last-upload)
python3 /opt/beecount/current/deploy/backup.py restore-cloud "$stamp.sqlite.gz.age" "$t/check" "$t/key"' < "$dir/recovery.agekey"
echo 'Google Drive 备份已通过恢复校验。每日北京时间 04:00 自动备份。'
