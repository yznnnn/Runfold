#!/bin/sh
set -e

# 如挂载了 release 目录，自动安装/更新最新的 runfold 扩展（版本未变化时跳过）。
if [ -d /mnt/release ]; then
  latest="$(ls -t /mnt/release/runfold-*.vsix 2>/dev/null | head -n 1 || true)"
  if [ -n "$latest" ]; then
    version="$(basename "$latest" .vsix)"
    version="${version#runfold-}"
    installed="$(code-server --list-extensions --show-versions 2>/dev/null | grep -i '^runfold\.runfold@' || true)"
    if [ "$installed" != "runfold.runfold@$version" ]; then
      echo "[runfold] 安装扩展 $(basename "$latest")"
      code-server --install-extension "$latest" --force
    fi
  fi
fi

exec code-server \
  --disable-telemetry \
  --disable-update-check \
  --disable-workspace-trust \
  --ignore-last-opened \
  --cookie-suffix runfold-linux
