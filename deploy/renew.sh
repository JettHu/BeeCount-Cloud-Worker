#!/bin/bash
set -euo pipefail
umask 077
cd /opt/beecount/acme
ip=$(cat public-ip)
[[ "$ip" =~ ^[0-9.]+$ ]]
cert="${ip}_ecc/fullchain.cer"
if ! openssl x509 -checkend 259200 -noout -in "$cert"; then
  ./acme.sh --home "$PWD" --renew --server letsencrypt -d "$ip" --ecc --force >renew.log 2>&1
fi
openssl x509 -in "$cert" -noout -checkip "$ip" | grep -q 'does match'
openssl x509 -in "$cert" -checkend 172800 -noout
key="${ip}_ecc/${ip}.key"
cmp <(openssl x509 -in "$cert" -pubkey -noout) <(openssl pkey -in "$key" -pubout)
if ! cmp -s "$cert" /etc/beecount/cert.pem || ! cmp -s "$key" /etc/beecount/key.pem; then
  install -m600 "$key" /etc/beecount/key.pem
  install -m600 "$cert" /etc/beecount/cert.pem
  systemctl try-restart beecount.service
fi
