#!/bin/sh
# Builds an archived, reviewed commit for one subgraph deployment.
set -eu

usage() {
  echo "usage: deploy-subgraph.sh <wtari|wxtm> <studio|goldsky> --network <name> [--version <label>]" >&2
  exit 1
}

[ "$#" -ge 2 ] || usage

# Use the OS Git for every source check and archive, including under pnpm.
# No PATH lookup or caller override is permitted at this trust boundary.
readonly trusted_git=/usr/bin/git
if [ ! -x "$trusted_git" ]; then
  echo "deploy requires system Git at $trusted_git" >&2
  exit 1
fi

# pnpm adds the ignored node_modules/.bin to PATH. Resolve aliases before
# dropping checkout paths and directories where other users can plant tools.
# A writable ancestor must be sticky to prevent others from moving the directory.
for tool in /usr/bin/id /usr/bin/find /usr/bin/readlink; do
  if [ ! -x "$tool" ]; then
    echo "deploy requires $tool" >&2
    exit 1
  fi
done
operator_uid=$(/usr/bin/id -u)
operator_gid=$(/usr/bin/id -g)
# Group write is safe only for the operator's own private group: their primary
# group, with no other member and no other account using it as primary group.
# The account list must show the operator, or it is not a full list. Without
# getent (macOS, for one) every group-writable path is rejected.
private_gid=""
operator_name=$(/usr/bin/id -un)
if [ -x /usr/bin/getent ] && group_entry=$(/usr/bin/getent group "$operator_gid") && accounts=$(/usr/bin/getent passwd); then
  group_private=1
  saw_group=0
  while IFS= read -r group_line; do
    [ -n "$group_line" ] || continue
    saw_group=1
    case "${group_line##*:}" in
      ""|"$operator_name") ;;
      *) group_private=0; break ;;
    esac
  done <<GROUPS
$group_entry
GROUPS
  if [ "$saw_group" -eq 1 ] && [ "$group_private" -eq 1 ]; then
    while IFS=: read -r _name _pw account_uid account_gid _rest; do
      [ "$account_gid" = "$operator_gid" ] || continue
      if [ "$account_uid" = "$operator_uid" ]; then
        private_gid=$operator_gid
      else
        private_gid=""
        break
      fi
    done <<ACCOUNTS
$accounts
ACCOUNTS
  fi
fi
# Prints the path if another user can write it. With "ancestor", a sticky
# writable directory passes.
untrusted() {
  path=$1
  kind=$2
  if [ -n "$private_gid" ]; then
    set -- -perm -0020 ! -gid "$private_gid"
  else
    set -- -perm -0020
  fi
  if [ "$kind" = ancestor ]; then
    /usr/bin/find "$path" -prune \( \( ! -user 0 ! -user "$operator_uid" \) -o \( \( \( "$@" \) -o -perm -0002 \) ! -perm -1000 \) \) -print
  else
    /usr/bin/find "$path" -prune \( \( ! -user 0 ! -user "$operator_uid" \) -o \( "$@" \) -o -perm -0002 \) -print
  fi
}
# A third argument of "ancestor" also accepts a sticky writable directory.
trusted_dir() {
  if ! rejected=$(untrusted "$1" "${3:-self}") || [ -n "$rejected" ]; then
    echo "deploy: $2: directory owner or group/world write permissions are unsafe" >&2
    return 1
  fi
  ancestor=$1
  while [ "$ancestor" != / ]; do
    ancestor=${ancestor%/*}
    ancestor=${ancestor:-/}
    if ! rejected=$(untrusted "$ancestor" ancestor) || [ -n "$rejected" ]; then
      echo "deploy: $2: ancestor '$ancestor' owner or group/world write permissions are unsafe" >&2
      return 1
    fi
  done
}

case "$0" in
  */*) script_dir=${0%/*} ;;
  *) script_dir=. ;;
esac
repo_root=$(CDPATH='' cd "$script_dir/.." && pwd)
repo_real=$(CDPATH='' cd "$repo_root" && pwd -P)
safe_path=""
set -f
old_ifs=$IFS
IFS=:
for dir in $PATH; do
  case "$dir" in
    ""|[!/]*) echo "deploy: ignoring PATH entry '$dir': absolute directory required" >&2; continue ;;
    *) physical_dir=$(CDPATH='' cd -P "$dir" 2>/dev/null && pwd -P) || {
      echo "deploy: ignoring PATH entry '$dir': directory cannot be resolved" >&2
      continue
    } ;;
  esac
  case "$physical_dir" in
    "$repo_real"|"$repo_real"/*|*:*) echo "deploy: ignoring PATH entry '$dir': resolves inside the checkout or contains a colon" >&2 ;;
    *) trusted_dir "$physical_dir" "ignoring PATH entry '$dir'" && safe_path="${safe_path:+$safe_path:}$physical_dir" ;;
  esac
done
IFS=$old_ifs
set +f
if [ -z "$safe_path" ]; then
  echo "deploy requires tool directories outside the checkout, writable only by root or you, on PATH" >&2
  exit 1
fi
PATH=$safe_path
export PATH

asset=$1
target=$2
shift 2
case "$asset" in
  wtari) manifest=subgraph.wtari.yaml; bridge=wTARIBridge ;;
  wxtm) manifest=subgraph.yaml; bridge=wXTMBridge ;;
  *) usage ;;
esac

case "$target" in
  studio|goldsky) ;;
  *)
    echo "unknown target: $target (expected studio or goldsky)" >&2
    exit 1
    ;;
esac

# A trusted PATH directory can still hold a symlink to a file another user
# controls. Follow every hop to the physical file, require that file and its
# directory chain to pass the same checks, and run only that physical path so
# no hop is traversed again at exec time. Prints the path, or fails.
trusted_tool() {
  hop=""
  set -f
  IFS=:
  for tool_dir in $PATH; do
    if [ -f "$tool_dir/$1" ] && [ -x "$tool_dir/$1" ]; then
      hop=$tool_dir/$1
      break
    fi
  done
  IFS=$old_ifs
  set +f
  if [ -z "$hop" ]; then
    echo "deploy requires $1 on PATH" >&2
    return 1
  fi
  found=$hop
  hops=0
  while :; do
    tool_dir=$(CDPATH='' cd -P "${hop%/*}/" 2>/dev/null && pwd -P) || {
      echo "deploy: refusing $1 at '$found': link target cannot be resolved" >&2
      return 1
    }
    hop=${tool_dir%/}/${hop##*/}
    case "$hop" in
      "$repo_real"|"$repo_real"/*)
        echo "deploy: refusing $1 at '$found' resolving inside the checkout to '$hop'" >&2
        return 1
        ;;
    esac
    trusted_dir "$tool_dir" "refusing $1 at '$found' resolving to '$hop'" || return 1
    [ -L "$hop" ] || break
    if ! bad_link=$(/usr/bin/find "$hop" -prune \( ! -user 0 ! -user "$operator_uid" \) -print) || [ -n "$bad_link" ]; then
      echo "deploy: refusing $1 at '$found' resolving to '$hop': symlink owner is unsafe" >&2
      return 1
    fi
    hops=$((hops + 1))
    if [ "$hops" -gt 40 ]; then
      echo "deploy: refusing $1 at '$found': too many symlinks" >&2
      return 1
    fi
    link=$(/usr/bin/readlink "$hop")
    case "$link" in
      /*) hop=$link ;;
      *) hop=$tool_dir/$link ;;
    esac
  done
  if ! rejected=$(untrusted "$hop" self) || [ -n "$rejected" ]; then
    echo "deploy: refusing $1 at '$found' resolving to '$hop': file owner or group/world write permissions are unsafe" >&2
    return 1
  fi
  printf '%s\n' "$hop"
}

jq=$(trusted_tool jq)
pnpm=$(trusted_tool pnpm)
awk=$(trusted_tool awk)
mktemp=$(trusted_tool mktemp)
tar=$(trusted_tool tar)
rm=$(trusted_tool rm)
if [ "$target" = goldsky ]; then
  goldsky=$(trusted_tool goldsky)
fi
# pnpm, graph and goldsky start node through PATH.
node=$(trusted_tool node)

network=""
version=""
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift ;;
    --network|--version)
      case "${2-}" in
        ""|-*) usage ;;
      esac
      case "$1" in
        --network) [ -z "$network" ] || usage; network=$2 ;;
        --version) [ -z "$version" ] || usage; version=$2 ;;
      esac
      shift 2
      ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
done

[ -n "$network" ] || usage

if [ "$target" = "goldsky" ] && [ -z "$version" ]; then
  echo "goldsky needs --version <label>" >&2
  exit 1
fi

if [ -n "$version" ] && ! "$jq" -n -e --arg v "$version" '$v | test("\\A[0-9A-Za-z._-]+\\z")' >/dev/null; then
  echo "invalid version label: $version (expected ASCII alphanumeric, '.', '_', or '-')" >&2
  exit 1
fi

case "$asset:$network:$target" in
  wxtm:sepolia:studio) name=wxtm-bridge ;;
  wxtm:*)
    echo "usage: deploy-subgraph.sh wxtm studio --network sepolia [--version <label>]" >&2
    echo "wXTM deploys go to Studio sepolia only; this script has no wXTM mainnet or Goldsky route" >&2
    exit 1
    ;;
  wtari:*) name="wtari-bridge-$network" ;;
esac

# The source must be the development tip or a release tag as published on the
# canonical repository. Local refs, including tags and refs/remotes/origin/*,
# are not approvals: anyone who can write .git can create them. The URL is
# pinned and ls-remote runs with an empty environment from /, so no git config,
# GIT_CONFIG_* variable, GIT_DIR or insteadOf can redirect the check. Tests
# substitute the URL in their fixture copy of this file; there is no override.
cd "$repo_root"
# Local attributes can select clean filters during status or alter the archive.
local_attributes=$("$trusted_git" rev-parse --git-path info/attributes)
if [ -e "$local_attributes" ] || [ -L "$local_attributes" ]; then
  echo "deploy refuses local Git archive attributes at $local_attributes" >&2
  exit 1
fi
# Local Git config can attach a filesystem monitor to status.
changes=$(GIT_ATTR_NOSYSTEM=1 "$trusted_git" -c core.attributesFile=/dev/null -c core.fsmonitor=false status --porcelain --untracked-files=all)
if [ -n "$changes" ]; then
  echo "deploy requires a clean working tree (including untracked files)" >&2
  exit 1
fi
sha=$("$trusted_git" rev-parse HEAD)
branch=$("$trusted_git" symbolic-ref --quiet --short HEAD || true)
origin_url=https://github.com/tari-project/wxtm-bridge-subgraph.git
if ! remote_refs=$(cd / && /usr/bin/env -i PATH=/usr/bin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null "$trusted_git" ls-remote "$origin_url"); then
  echo "cannot list reviewed refs on $origin_url" >&2
  exit 1
fi
# Annotated tags match on their peeled ^{} line.
if ! printf '%s\n' "$remote_refs" | "$awk" -v sha="$sha" -v branch="$branch" '
  $1 == sha && ($2 ~ /^refs\/tags\// || ($2 == "refs/heads/development" && branch == "development")) { found = 1 }
  END { exit !found }'; then
  echo "deploy requires development at the remote development tip, or a release tag on $origin_url" >&2
  exit 1
fi
version="${version:+$version-}$sha"
temp_root=${TMPDIR:-/tmp}
case "$temp_root" in
  /*) ;;
  *) temp_root="$repo_root/$temp_root" ;;
esac
# Another user who can rename entries in the temp root or an ancestor could
# swap the workspace before install or upload. Resolve links and require each
# directory to be ours or root's, and either private or sticky, like /tmp.
temp_root=$(CDPATH='' cd -P "$temp_root" 2>/dev/null && pwd -P) || {
  echo "deploy: TMPDIR '${TMPDIR:-/tmp}' cannot be resolved" >&2
  exit 1
}
case "$temp_root" in
  *:*) echo "deploy: refusing TMPDIR '$temp_root': contains a colon" >&2; exit 1 ;;
esac
trusted_dir "$temp_root" "refusing TMPDIR '$temp_root'" ancestor || exit 1
workspace=$("$mktemp" -d "$temp_root/wtari-deploy.XXXXXX")
on_signal() {
  trap - HUP INT TERM
  echo "deploy-subgraph.sh: received SIG$1, aborting before deploy" >&2
  exit "$2"
}
trap '"$rm" -rf "$workspace"' EXIT
trap 'on_signal HUP 129' HUP
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM

GIT_ATTR_NOSYSTEM=1 "$trusted_git" -c core.attributesFile=/dev/null --no-replace-objects archive --format=tar "$sha" > "$workspace/source.tar"
"$tar" -xf "$workspace/source.tar" -C "$workspace"
"$rm" "$workspace/source.tar"
cd "$workspace"

# Refuse placeholder or missing entries; run `pnpm sync-wtari-networks` first.
if ! "$jq" -se --arg n "$network" --arg b "$bridge" '
  length == 1 and (.[0] |
  type == "object"
  and ($n | test("\\A[a-z0-9-]+\\z"))
  and (.[$n] | type == "object" and (.[$b]
    | type == "object" and keys == ["address", "startBlock"]
    and (.address | type == "string" and test("\\A0x[0-9a-fA-F]{40}\\z") and (test("\\A0x0{40}\\z") | not))
    and (.startBlock | type == "number" and . > 0 and . <= 9007199254740991 and floor == .))))
' networks.json >/dev/null; then
  echo "networks.json: $network needs a $bridge entry with exactly a non-zero 20-byte hex address and an integer startBlock > 0" >&2
  exit 1
fi

# Expose the verified Node executable without adding its sibling tools to PATH.
tool_bin=$("$mktemp" -d "$workspace/.deploy-bin.XXXXXX")
/bin/ln -s "$node" "$tool_bin/node"
PATH=$tool_bin:$PATH

"$pnpm" install --frozen-lockfile --prod=false
"$pnpm" exec graph codegen "$manifest"

case "$target" in
  studio)
    "$pnpm" exec graph deploy "$name" "$manifest" --node https://api.studio.thegraph.com/deploy/ --network "$network" --version-label "$version"
    ;;
  goldsky)
    "$pnpm" exec graph build "$manifest" --network "$network"
    "$goldsky" subgraph deploy "$name/$version" --path build
    ;;
esac
