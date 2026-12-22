#!/usr/bin/env bash
# Run with bash scripts/self-host-k8s.test.sh. Only the disposable checkout and fake clients see these commands.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/originals"
echo example > "$tmp/originals/note"
tar -czf "$tmp/storage.tgz" -C "$tmp/originals" .
cat > "$tmp/bin/kubectl" <<'MOCK'
#!/usr/bin/env bash
set -eu
record() { echo "$1" >> "$TRACE"; }
case "$*" in
  *"get deployment mirabase-api "*"spec.replicas"*) [ "$FAULT" != replicas ]; echo 2 ;;
  *"get deployment mirabase-worker "*"spec.replicas"*) echo 3 ;;
  *"persistentVolumeClaim.claimName"*) if [ "$FAULT" != remote ]; then echo storage; fi ;;
  *"{.data.MIRABASE_BACKUP_DATABASE_URL}")
    case "$FAULT" in private|public) printf 'postgres://backup@db/mirabase?sslmode=verify-full' | base64 ;; esac ;;
  *'NODE_EXTRA_CA_CERTS'*) if [ "$FAULT" = private ]; then printf /etc/mirabase/ca/ca.crt; fi ;;
  *'{.name} {.mountPath}'*) printf '%s\n' 'storage /var/lib/mirabase' 'cache /var/cache' 'ca /etc/mirabase/ca' ;;
  *'volumes[?(@.name=="ca")]}') printf '{"configMap":{"name":"my-ca"},"name":"ca"}' ;;
  *'volumeMounts[?(@.mountPath=="/etc/mirabase/ca")]}') printf '{"mountPath":"/etc/mirabase/ca","name":"ca"}' ;;
  *" run mirabase-ops-"*) printf '%s\n' "${!#}" | sed 's/^--overrides=//' >> "$TRACE.pods" ;;
  *"psql --no-psqlrc --no-password --quiet"*'="$MIRABASE_MIGRATION_DATABASE_URL"'*)
    record defaults
    if [ "$FAULT" = defaults ]; then exit 1; fi ;;
  *"psql --no-psqlrc --no-password --tuples-only"*'="${MIRABASE_BACKUP_DATABASE_URL:-$MIRABASE_MIGRATION_DATABASE_URL}"'*)
    record role
    case "$FAULT" in owner) echo f ;; unreachable) exit 1 ;; *) echo t ;; esac ;;
  *"scale deployment"*) record "${!#}" ;;
  *"wait --for=delete"*)
    record wait
    case "$FAULT" in lingering|gone|unknown) exit 1 ;; esac ;;
  *"get pods -l app.kubernetes.io/instance=mirabase,app.kubernetes.io/component in (api,worker)"*)
    case "$FAULT" in
      lingering|replacement) echo 1 ;;
      unknown) echo 0; exit 1 ;;
      *) echo 0 ;;
    esac ;;
  *"pg_dump --schema-only"*'="${MIRABASE_BACKUP_DATABASE_URL:-$MIRABASE_MIGRATION_DATABASE_URL}" > /dev/null'*)
    record tables
    [ "$FAULT" != unreadabletable ] ;;
  *"pg_dump --format=custom"*'="${MIRABASE_BACKUP_DATABASE_URL:-$MIRABASE_MIGRATION_DATABASE_URL}"'*) record dump; echo database ;;
  *"tar czf"*) record copy; cat "$ARCHIVE" ;;
  *"delete pod"*) record cleanup ;;
  *"create secret generic"*) echo secret ;;
  *"apply -f -"*) cat >/dev/null; record apply; [ "$FAULT" != secrets ] ;;
  *'pg_restore --list | grep -Ev "$1" > /tmp/restore.list'*)
    cat >/dev/null
    record list
    case "$FAULT" in unreadable|postsecret) exit 1 ;; esac
    echo table ;;
  *"pg_restore --use-list=/tmp/restore.list --clean --if-exists --single-transaction --exit-on-error"*)
    cat >/dev/null
    record database
    if [ "$FAULT" = vanished ]; then mv sample/storage.tgz removed.tgz; fi
    [ "$FAULT" != database ] ;;
  *"tar xzf - -C .restore"*) cat >/dev/null; record extract; [ "$FAULT" != storage ] ;;
  *" exec -i "*) cat >/dev/null; record unknown ;;
  *" exec "*) record unknown ;;
esac
MOCK
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/bin/helm"
chmod +x "$tmp/bin/"*
check() {
  local fault=$1 expected=$2 steps=$3 dir="$tmp/$1-$4" rc=0
  shift 3
  mkdir -p "$dir/scripts" "$dir/sample/secrets/mirabase-env"
  cp "$(dirname "$0")/self-host-k8s.sh" "$dir/scripts/"
  touch "$dir/sample/COMPLETE" "$dir/sample/backup.env" "$dir/trace"
  echo database > "$dir/sample/database.dump"
  if [ "$fault" != remote ]; then cp "$tmp/storage.tgz" "$dir/sample/storage.tgz"; fi
  if [ "$fault" = corrupt ]; then echo invalid > "$dir/sample/storage.tgz"; fi
  if [ "$fault" = missing ]; then
    echo storage_claim=storage > "$dir/sample/backup.env"
    mv "$dir/sample/storage.tgz" "$dir/removed.tgz"
  fi
  (cd "$dir" && env -i PATH="$tmp/bin:/usr/bin:/bin" KUBECONFIG="$tmp/no-cluster" FAULT="$fault" \
    TRACE="$dir/trace" ARCHIVE="$tmp/storage.tgz" bash scripts/self-host-k8s.sh "$@" -n fixture) > "$dir/output" 2>&1 || rc=$?
  local actual
  actual=$(paste -sd ' ' "$dir/trace")
  if [ "$rc" != "$expected" ] || [ "$actual" != "$steps" ]; then
    cat "$dir/output" >&2
    echo "$fault $1 got $rc ($actual), expected $expected ($steps)" >&2
    exit 1
  fi
  if [[ "$steps" = *dump* ]]; then
    test -f "$dir"/backup/*/COMPLETE
  else
    test -z "$(find "$dir" -path '*/backup/*/COMPLETE')"
  fi
  case "$fault" in
    storage|database|secrets|postsecret|vanished)
      grep -q 'remain stopped.*backup/mirabase-k8s-before-restore-.*API 2, workers 3' "$dir/output" ;;
  esac
  case "$fault" in
    secrets|postsecret) grep -q -- '--yes --no-reindex --secrets' "$dir/output" ;;
  esac
  echo "passed $fault $1"
}
refused='role cleanup'
role='role tables cleanup'
stop="$role --replicas=0 wait"
start='--replicas=2 --replicas=3'
saved="$stop dump copy cleanup"
check owner 1 "$refused" backup
check owner 1 "$refused" restore sample --yes
check unreachable 1 "$refused" backup
check unreadabletable 1 "$role" backup
check replicas 1 "$role" backup
check lingering 1 "$stop $start" backup
check replacement 1 "$stop $start" backup
check lingering 1 "$stop $start" restore sample --yes
check unknown 1 "$stop $start" backup
check gone 0 "$saved $start" backup
check online 0 "$role dump copy cleanup" backup --online
check unconfirmed 1 '' restore sample
check corrupt 1 '' restore sample --yes
check missing 1 '' restore sample --yes
check unreadable 1 "$saved list cleanup $start" restore sample --yes
check secrets 1 "$saved apply" restore sample --yes --secrets
check postsecret 1 "$saved apply list cleanup" restore sample --yes --secrets
check defaults 1 "$saved list defaults cleanup $start" restore sample --yes
check database 1 "$saved list defaults database cleanup" restore sample --yes
check storage 1 "$saved list defaults database extract cleanup" restore sample --yes
check vanished 1 "$saved list defaults database cleanup" restore sample --yes
check normal 0 "$saved list defaults database extract cleanup $start" restore sample --yes
check private 0 "$saved $start" backup
check public 0 "$saved $start" backup
# The helper pods of a backup, for the check and for the dump: what they trust and mount.
pods() {
  local actual
  actual=$(jq -r '.spec | [.containers[0].env[0].value // "-", (.containers[0].command[2] | sub("exec sleep.*"; "")),
    (.containers[0].volumeMounts | map(.name + ":" + .mountPath) | join(",")), (.volumes | map(.name) | join(","))] | join("|")' "$tmp/$1/trace.pods")
  [ "$actual" = "$2"$'\n'"$3" ] || { printf '%s: the helper pods are\n%s\n' "$1" "$actual" >&2; exit 1; }
  echo "passed the pods of $1"
}
pods gone-backup '-|||' '-||storage:/data|storage'
pods public-backup '/tmp/ca.pem|cat /etc/ssl/cert.pem  > /tmp/ca.pem; ||' \
  '/tmp/ca.pem|cat /etc/ssl/cert.pem  > /tmp/ca.pem; |storage:/data|storage'
pods private-backup '/tmp/ca.pem|cat /etc/ssl/cert.pem /etc/mirabase/ca/ca.crt > /tmp/ca.pem; |ca:/etc/mirabase/ca|ca' \
  '/tmp/ca.pem|cat /etc/ssl/cert.pem /etc/mirabase/ca/ca.crt > /tmp/ca.pem; |storage:/data,ca:/etc/mirabase/ca|storage,ca'
check remote 0 "$stop dump cleanup list defaults database cleanup $start" restore sample --yes
