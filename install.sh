#!/usr/bin/env bash
# Installs a pinned Six, and what its sandbox needs, on a Linux x86-64 runner.
set -euo pipefail

[[ $RUNNER_OS == Linux && $RUNNER_ARCH == X64 ]] || {
  echo "::error::Six has only an x86-64 Linux binary, and this runner is $RUNNER_OS $RUNNER_ARCH."
  exit 1
}
[[ $SIX_VERSION =~ ^[A-Za-z0-9._-]+$ && $SIX_SHA256 =~ ^[0-9a-f]{64}$ ]] || {
  echo '::error::Set version to a release tag and sha256 to the checksum of its binary.'
  exit 1
}

missing=()
command -v bwrap >/dev/null || missing+=(bubblewrap)
command -v zstd >/dev/null || missing+=(zstd)
if (( ${#missing[@]} )); then
  sudo apt-get update -qq
  sudo apt-get install -y -qq "${missing[@]}"
fi

# Ubuntu 24.04 blocks the user namespaces that bubblewrap needs. On a hosted
# runner the machine is thrown away; leave a self-hosted one to its owner.
if ! bwrap --unshare-all --ro-bind / / true 2>/dev/null; then
  if [[ $RUNNER_ENVIRONMENT == github-hosted ]]; then
    sudo sysctl -qw kernel.apparmor_restrict_unprivileged_userns=0
  fi
  bwrap --unshare-all --ro-bind / / true || {
    echo '::error::This runner does not allow the user namespaces that Six needs.'
    exit 1
  }
fi

dir=$RUNNER_TEMP/setup-six
mkdir -p "$dir"
curl --proto '=https' -fsSL --retry 3 -o "$dir/six" \
  "https://github.com/PetalNet/six-releases/releases/download/$SIX_VERSION/six-x86_64-linux"
echo "$SIX_SHA256  $dir/six" | sha256sum -c --quiet
chmod 755 "$dir/six"
echo "$dir" >>"$GITHUB_PATH"
