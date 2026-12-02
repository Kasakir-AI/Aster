#!/bin/sh
# Xcode Cloud runs this after cloning. The renderer bundle is generated, not
# committed, so build it before Xcode Cloud starts xcodebuild.
set -eu

cd "$CI_PRIMARY_REPOSITORY_PATH"

if ! command -v node >/dev/null 2>&1; then
  HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install node
fi

npm --prefix Renderer ci --ignore-scripts --no-audit --no-fund
(cd Renderer && node build.mjs)
