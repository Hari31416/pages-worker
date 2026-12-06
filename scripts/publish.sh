#!/usr/bin/env bash
# Publish, update, list or delete pages on a pages-worker deployment.
#
#   publish.sh <dir|file.html> [slug]   publish a new page; prints its URL
#   publish.sh --update <dir|file.html> <slug>
#                                       re-upload into an existing page
#   publish.sh --list                   list pages, newest first
#   publish.sh --delete <slug>          delete a page
#
# Needs PAGES_URL (e.g. https://pages.example.com) and PAGES_TOKEN (one of the
# DEPLOY_TOKENS). A single .html file is published as the page's index.html.
# Without a slug, one is made from the folder or file name plus a random suffix.
set -euo pipefail

die() { echo "publish.sh: $*" >&2; exit 1; }

: "${PAGES_URL:?set PAGES_URL, e.g. https://pages.example.com}"
: "${PAGES_TOKEN:?set PAGES_TOKEN to one of the DEPLOY_TOKENS}"
base="${PAGES_URL%/}"
auth=(-H "Authorization: Bearer ${PAGES_TOKEN}")

# Percent-encode one path segment.
urlencode() {
  local LC_ALL=C s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [a-zA-Z0-9._~-]) out+="$c" ;;
      *) out+=$(printf '%%%02X' $(($(printf '%d' "'$c") & 255))) ;;
    esac
  done
  printf '%s' "$out"
}

# upload <local file> <path inside the page> <overwrite: 0|1>
upload() {
  local file="$1" rel="$2" overwrite="$3" url="${base}/_deploy/${slug}" seg
  local IFS=/
  for seg in $rel; do url+="/$(urlencode "$seg")"; done
  unset IFS
  local args=("${auth[@]}" -s --fail-with-body -X PUT --data-binary "@${file}"
    -H "Content-Type: application/octet-stream") out
  [[ "$overwrite" == 1 ]] && args+=(-H "X-Allow-Overwrite: 1")
  out=$(curl "${args[@]}" "$url") || die "upload failed: ${rel}: ${out}"
  echo "  ${rel}" >&2
}

case "${1:-}" in
  --list)
    curl "${auth[@]}" -sS --fail-with-body "${base}/_deploy/"
    echo
    exit 0
    ;;
  --delete)
    [[ -n "${2:-}" ]] || die "usage: publish.sh --delete <slug>"
    curl "${auth[@]}" -sS --fail-with-body -X DELETE "${base}/_deploy/$2"
    echo
    exit 0
    ;;
  --update)
    update=1
    src="${2:-}"
    slug="${3:-}"
    [[ -n "$src" && -n "$slug" ]] || die "usage: publish.sh --update <dir|file.html> <slug>"
    ;;
  "" | -h | --help)
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    update=0
    src="$1"
    slug="${2:-}"
    ;;
esac

[[ -e "$src" ]] || die "not found: ${src}"
if [[ -z "$slug" ]]; then
  name=$(basename "${src%/}")
  name="${name%.html}"
  name=$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9' '-' | sed -E 's/-+/-/g; s/^-+//; s/-+$//' | cut -c1-24)
  slug="${name:-page}-$(openssl rand -hex 4)"
fi
[[ "$slug" =~ ^[a-z0-9][a-z0-9-]{5,40}$ ]] || die "invalid slug '${slug}': must match ^[a-z0-9][a-z0-9-]{5,40}$"

echo "Uploading to ${slug}:" >&2
if [[ -f "$src" ]]; then
  upload "$src" index.html "$update"
else
  [[ -f "${src%/}/index.html" ]] || die "${src} has no index.html"
  files=()
  while IFS= read -r -d '' f; do files+=("${f#"${src%/}/"}"); done \
    < <(find "${src%/}" -type f ! -name '.*' ! -path '*/.*' -print0)
  # The first upload claims the slug (409 if it is taken); the rest overwrite it.
  # index.html goes last so the page appears only once its assets are in place.
  first="$update"
  for rel in "${files[@]}"; do
    [[ "$rel" == index.html ]] && continue
    upload "${src%/}/${rel}" "$rel" "$first"
    first=1
  done
  upload "${src%/}/index.html" index.html "$first"
fi

echo "${base}/${slug}/"
