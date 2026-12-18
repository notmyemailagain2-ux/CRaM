#!/bin/bash
# Copyright Mor3 Inc., 2026 All Rights Reserved.
#
# Encrypts each nightly backup and copies it to Cloudflare R2. Runs after every
# successful backup; anything missed (R2 down, no network) is retried the next night.
# A copy counts only after it has been downloaded again, decrypted and compared.
# To open one anywhere: gpg --decrypt FILE.db.gpg > crm.db  (asks for the password)

set -uo pipefail
umask 077

CONF=${CRAM_OFFSITE_CONF:-/etc/cram-offsite}
BACKUPS=${CRAM_BACKUP_DIR:-/var/backups/cram}
STATE=${CRAM_OFFSITE_STATE:-/var/lib/cram-offsite}

ENDPOINT=$(cat "$CONF/endpoint") && BUCKET=$(cat "$CONF/bucket") || { echo "Off-server copy FAILED: not set up"; exit 1; }
TMP=$(mktemp -d)
trap 'gpgconf --homedir "$TMP/gnupg" --kill all 2>/dev/null; rm -rf "$TMP"' EXIT
mkdir "$TMP/gnupg"

crypt() { gpg --batch --yes --quiet --homedir "$TMP/gnupg" --pinentry-mode loopback --passphrase-file "$CONF/passphrase" "$@" 2>"$TMP/gpg.err"; }
# The keys are in curl.conf, so they never show up in the process list.
r2() { curl -q -K "$CONF/curl.conf" --silent --max-time 600 --output "$TMP/answer" --write-out '%{http_code}' "$@"; }

# Is the copy in R2 complete, and does it decrypt to exactly this file?
verified() {
  [ "$(r2 "$ENDPOINT/$BUCKET/$2")" = 200 ] && crypt --output "$TMP/check.db" --decrypt "$TMP/answer" && cmp -s "$1" "$TMP/check.db"
}

failed=0
for file in "$BACKUPS"/crm-*.db; do
  [ -f "$file" ] || continue
  name="$(basename "$file").gpg"
  [ -e "$STATE/$name" ] && continue
  if ! verified "$file" "$name"; then
    if ! crypt --output "$TMP/out.gpg" --symmetric --cipher-algo AES256 "$file"; then
      echo "Off-server copy FAILED: could not encrypt $name"; failed=1; continue
    fi
    code=$(r2 --upload-file "$TMP/out.gpg" "$ENDPOINT/$BUCKET/$name")
    if [ "$code" != 200 ]; then
      reason=$(grep -o '<Code>[A-Za-z]*</Code>' "$TMP/answer" 2>/dev/null | head -1 | sed 's/<[^>]*>//g')
      echo "Off-server copy FAILED: $name (R2 answered $code ${reason:-})"; failed=1; continue
    fi
    if ! verified "$file" "$name"; then
      echo "Off-server copy FAILED: $name did not match after upload"; failed=1; continue
    fi
  fi
  touch "$STATE/$name"
  echo "Off-server copy OK: $name"
done
exit $failed
# Copyright Mor3 Inc., 2026 All Rights Reserved.
