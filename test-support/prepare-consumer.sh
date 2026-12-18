#!/usr/bin/env bash
set -euo pipefail

# Pass an empty directory outside the checkout. The second argument requests browser test dependencies.
consumer=${1:?Usage: prepare-consumer.sh EMPTY_DIRECTORY [live]}
root=$(cd "$(dirname "$0")/.." && pwd -P)
consumer=$(cd "$consumer" && pwd -P)
if [[ "$consumer" == / || "$consumer" == "$(cd "$HOME" && pwd -P)" || "$consumer/" == "$root/"* || -n "$(ls -A "$consumer")" ]]; then
  echo "Choose an empty consumer directory outside the checkout." >&2
  exit 1
fi
check_project() {
  [[ "$(pwd -P)" == "$1" && -f package.json && ! -L package.json ]] || exit 1
  [[ ! -L node_modules && ! -L package-lock.json && ! -L yarn.lock ]] || exit 1
  [[ "$(npm prefix)" == "$1" && "$(npm root)" == "$1/node_modules" ]] || exit 1
}
cd -P "$root"
check_project "$root"
tarball=$(npm pack --prefix "$root" --silent --pack-destination "$consumer")
cp test-support/check-package.mjs "$consumer/"
cd -P "$consumer"
printf '%s\n' '{"name":"agents-check","version":"0.0.0","private":true,"type":"module"}' > package.json
packages=("$consumer/$tarball" "${SERVER_SDK_JS_PACKAGE:-@dtelecom/server-sdk-js@4.4.2}" "${SERVER_SDK_NODE_PACKAGE:-@dtelecom/server-sdk-node@0.4.3}")
if [[ "${2:-}" == live ]]; then
  packages+=("${CLIENT_SDK_PACKAGE:-@dtelecom/livekit-client@1.13.2}" 'playwright-core@1.65.1')
  cp "$root/test-support/live-voice.mjs" ./
  cp "${MEDIA_TEST_SUPPORT:?Set MEDIA_TEST_SUPPORT to the server-sdk-node test-support directory}/browser-call.mjs" ./
fi
check_project "$consumer"
npm install --prefix "$consumer" --engine-strict --no-audit --no-fund "${packages[@]}"
check_project "$consumer"
node check-package.mjs
