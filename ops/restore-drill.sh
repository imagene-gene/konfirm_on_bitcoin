#!/usr/bin/env bash
# An untested backup is not a backup. This decrypts a backup produced by backup-keys.sh into a
# throwaway scratch dir, re-derives SHA-256 for every file, and diffs against the manifest that
# was sealed inside the archive at backup time — proving the archive actually restores bit-for-
# bit, not just that the encrypt step exited 0.
# Usage: BACKUP_PASSPHRASE="..." ops/restore-drill.sh ops/.backups/konfirm-btc-backup-<ts>.tar.enc
set -euo pipefail
ARCHIVE="${1:?usage: restore-drill.sh <archive.tar.enc>}"
: "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE}"

SCRATCH=$(mktemp -d)
trap 'rm -rf "$SCRATCH"' EXIT

echo "decrypting $ARCHIVE into scratch dir ..."
openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_PASSPHRASE -in "$ARCHIVE" | tar -C "$SCRATCH" -xf -

if [ ! -f "$SCRATCH/MANIFEST.sha256" ]; then
  echo "RESTORE DRILL FAILED: no manifest found inside decrypted archive" >&2
  exit 1
fi

cp "$SCRATCH/MANIFEST.sha256" "$SCRATCH/MANIFEST.sha256.orig"
(cd "$SCRATCH" && grep -v MANIFEST.sha256 MANIFEST.sha256.orig > MANIFEST.sha256.expected)

cd "$SCRATCH"
if sha256sum -c MANIFEST.sha256.expected --quiet 2>/dev/null || shasum -a 256 -c MANIFEST.sha256.expected --quiet; then
  echo "RESTORE DRILL PASSED: $(grep -c . MANIFEST.sha256.expected) files verified byte-for-byte against the sealed manifest."
  echo "contents restored: $(find . -type f ! -name 'MANIFEST*' | sed 's#^\./##' | sort | tr '\n' ' ')"
  exit 0
else
  echo "RESTORE DRILL FAILED: checksum mismatch — this backup is NOT trustworthy" >&2
  exit 1
fi
