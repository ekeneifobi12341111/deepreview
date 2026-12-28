#!/usr/bin/env bash
set -euo pipefail

# Install DeepReview skill for Claude Code and/or Antigravity local workspaces.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_SRC="$(cd "${SCRIPT_DIR}/.." && pwd)"

TARGET="${1:-all}"

install_link() {
  local dest="$1"
  mkdir -p "$(dirname "$dest")"
  if [ -L "$dest" ] || [ -e "$dest" ]; then
    rm -rf "$dest"
  fi
  ln -s "$SKILL_SRC" "$dest"
  echo "Linked $SKILL_SRC -> $dest"
}

case "$TARGET" in
  claude)
    install_link "${HOME}/.claude/skills/deepreview"
    ;;
  antigravity)
    install_link "${HOME}/.gemini/antigravity/skills/deepreview"
    ;;
  all)
    install_link "${HOME}/.claude/skills/deepreview"
    install_link "${HOME}/.gemini/antigravity/skills/deepreview"
    ;;
  *)
    echo "Usage: $0 [all|claude|antigravity]" >&2
    exit 1
    ;;
esac

echo "Done! You can now ask Claude Code or Antigravity to review any GitHub PR using the deepreview skill."
