#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DEPLOY_DIR=""
cleanup_deploy_credentials() {
  [[ -z "$TMP_DEPLOY_DIR" ]] || rm -rf -- "$TMP_DEPLOY_DIR"
}
trap cleanup_deploy_credentials EXIT

skip_or_require() {
  local target="$1"
  shift
  local missing=() key
  for key in "$@"; do
    [[ -n "${!key:-}" ]] || missing+=("$key")
  done
  if ((${#missing[@]})); then
    printf 'SKIP %s: configure GitHub Actions secret(s): %s\n' "$target" "${missing[*]}"
    return 1
  fi
  return 0
}

deploy_render() {
  if ! skip_or_require Render RENDER_DEPLOY_HOOK_URL; then return 0; fi
  echo 'Deploying to Render via deploy hook…'
  curl --fail --silent --show-error --retry 3 --retry-delay 2 \
    --request POST "$RENDER_DEPLOY_HOOK_URL" || return 1
  printf '\nRender accepted the deploy request.\n'
}

deploy_worker() {
  if ! skip_or_require Cloudflare CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID; then return 0; fi
  [[ "$CLOUDFLARE_ACCOUNT_ID" =~ ^[A-Fa-f0-9]{32}$ ]] || {
    echo 'CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal account ID.' >&2
    return 2
  }
  echo 'Deploying the Cloudflare Worker…'
  (
    local config_file
    config_file="$(mktemp "$ROOT_DIR/worker/.wrangler-deploy.XXXXXX.toml")" || exit 1
    trap 'rm -f -- "$config_file"' EXIT
    awk -v account_id="$CLOUDFLARE_ACCOUNT_ID" '
      /^name[[:space:]]*=/ {
        print
        print "account_id = \"" account_id "\""
        next
      }
      { print }
    ' "$ROOT_DIR/worker/wrangler.toml" > "$config_file" || exit 1
    npx --yes wrangler@4 deploy --config "$config_file" || exit 1
  ) || return 1
}

deploy_vps() {
  if ! skip_or_require VPS VPS_HOST VPS_USER VPS_SSH_PRIVATE_KEY VPS_SSH_KNOWN_HOSTS VPS_DEPLOY_PATH; then return 0; fi

  [[ "$VPS_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || { echo 'VPS_HOST must be a hostname or IPv4 address.' >&2; return 2; }
  [[ "$VPS_USER" =~ ^[A-Za-z0-9._-]+$ ]] || { echo 'VPS_USER contains unsupported characters.' >&2; return 2; }
  [[ "$VPS_DEPLOY_PATH" =~ ^/[A-Za-z0-9._/-]+$ && "$VPS_DEPLOY_PATH" != / && ! "$VPS_DEPLOY_PATH" =~ (^|/)\.\.(/|$) ]] || {
    echo 'VPS_DEPLOY_PATH must be an absolute, safe directory path.' >&2
    return 2
  }
  local port="${VPS_SSH_PORT:-22}"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] && ((port >= 1 && port <= 65535)) || { echo 'VPS_SSH_PORT must be between 1 and 65535.' >&2; return 2; }

  TMP_DEPLOY_DIR="$(mktemp -d)"
  printf '%s\n' "$VPS_SSH_PRIVATE_KEY" > "$TMP_DEPLOY_DIR/id_key"
  printf '%s\n' "$VPS_SSH_KNOWN_HOSTS" > "$TMP_DEPLOY_DIR/known_hosts"
  chmod 600 "$TMP_DEPLOY_DIR/id_key" "$TMP_DEPLOY_DIR/known_hosts"

  echo "Deploying the Node app to ${VPS_USER}@${VPS_HOST}:${VPS_DEPLOY_PATH}…"
  tar -czf - \
    --exclude='./.git' \
    --exclude='./node_modules' \
    --exclude='./.env' \
    --exclude='./.env.*' \
    . |
    ssh -p "$port" \
      -i "$TMP_DEPLOY_DIR/id_key" \
      -o IdentitiesOnly=yes \
      -o BatchMode=yes \
      -o StrictHostKeyChecking=yes \
      -o "UserKnownHostsFile=$TMP_DEPLOY_DIR/known_hosts" \
      "${VPS_USER}@${VPS_HOST}" \
      "mkdir -p -- '$VPS_DEPLOY_PATH' && tar -xzf - -C '$VPS_DEPLOY_PATH' && cd '$VPS_DEPLOY_PATH' && docker compose up -d --build app" || return 1
  echo 'VPS deployment command completed.'
}

deploy_all() {
  local failed=0
  deploy_render || failed=1
  deploy_worker || failed=1
  deploy_vps || failed=1
  return "$failed"
}

mode="${1:-all}"
case "$mode" in
  all) deploy_all ;;
  render) deploy_render ;;
  worker|cloudflare) deploy_worker ;;
  vps) deploy_vps ;;
  *)
    echo "Usage: $0 [all|render|worker|vps]" >&2
    exit 2
    ;;
esac
