#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI_SRC="$ROOT/tools/deploy/blackink_deploy.py"
WRAPPER_LOCAL="$HOME/.local/bin/blackink-deploy"

mkdir -p "$HOME/.local/bin"
cat > "$WRAPPER_LOCAL" <<EOF
#!/usr/bin/env bash
exec python3 "$CLI_SRC" "\$@"
EOF
chmod +x "$WRAPPER_LOCAL"

if [[ -w /usr/local/bin ]]; then
  ln -sf "$WRAPPER_LOCAL" /usr/local/bin/blackink-deploy
  echo "Installed blackink-deploy -> /usr/local/bin/blackink-deploy"
elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  sudo ln -sf "$WRAPPER_LOCAL" /usr/local/bin/blackink-deploy
  echo "Installed blackink-deploy -> /usr/local/bin/blackink-deploy"
else
  echo "Installed blackink-deploy -> $WRAPPER_LOCAL"
fi

echo ""
echo "Next step (run once per machine, credentials stay outside git in ~/.config/ingine/deploy.json):"
echo "  blackink-deploy configure --coolify-url http://127.0.0.1:8000 --coolify-token <COOLIFY_TOKEN> --github-token <GITHUB_PAT> --github-owner <ORG_OR_USER>"
