#!/bin/bash
# Copyright Mor3 Inc., 2026 All Rights Reserved.
#
# Run once on the server, as root: cram-offsite-setup
# Asks for the R2 keys and stores them where only root can read them.

set -euo pipefail
umask 077
CONF=/etc/cram-offsite
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }

echo "Paste each value from your password manager, then press Enter."
read -rp "Endpoint (https://...r2.cloudflarestorage.com): " endpoint
endpoint=$(printf '%s' "$endpoint" | tr -d '[:space:]' | sed -E 's#^(https://[^/]+).*#\1#')
[[ $endpoint =~ ^https://[0-9a-f]{32}(\.(eu|us|fedramp))?\.r2\.cloudflarestorage\.com$ ]] || { echo "That doesn't look like an R2 endpoint. Nothing was saved."; exit 1; }
read -rp "Bucket name [cram-backups]: " bucket
bucket=${bucket:-cram-backups}
[[ $bucket =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] || { echo "That isn't a valid bucket name. Nothing was saved."; exit 1; }
read -rp "Access Key ID: " key_id
read -rsp "Secret Access Key (nothing shows while you paste): " secret; echo
key_id=$(printf '%s' "$key_id" | tr -d '[:space:]'); secret=$(printf '%s' "$secret" | tr -d '[:space:]')
[[ $key_id =~ ^[0-9a-f]{32}$ ]] || { echo "The Access Key ID should be 32 characters (0-9, a-f). Nothing was saved."; exit 1; }
[[ $secret =~ ^[0-9a-f]{64}$ ]] || { echo "The Secret Access Key should be 64 characters (0-9, a-f). Nothing was saved."; exit 1; }

install -d -m 700 "$CONF"
if [ ! -s "$CONF/passphrase" ]; then
  passphrase=$(openssl rand -hex 20 | sed 's/.\{8\}/&-/g; s/-$//')
  echo
  echo "Your backup ENCRYPTION PASSWORD is:"
  echo
  echo "    $passphrase"
  echo
  echo "Save it in your password manager now. Without it the R2 copies can't be opened."
  read -rp "Then type its last 8 characters to confirm you saved it: " typed
  [ "$typed" = "${passphrase: -8}" ] || { echo "That doesn't match. Nothing was saved; run this again."; exit 1; }
  printf '%s\n' "$passphrase" > "$CONF/passphrase"
fi
printf '%s\n' "$endpoint" > "$CONF/endpoint"
printf '%s\n' "$bucket" > "$CONF/bucket"
printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:auto:s3"\n' "$key_id" "$secret" > "$CONF/curl.conf"

echo; echo "Testing with your latest backups..."
if systemctl start cram-offsite.service; then
  echo "SUCCESS: your backups are encrypted and stored in R2."
else
  echo "It didn't work. Run this again to re-enter the keys. Details (safe to share):"
fi
journalctl -u cram-offsite -n 20 --no-pager -o cat | grep "Off-server copy" || true
# Copyright Mor3 Inc., 2026 All Rights Reserved.
