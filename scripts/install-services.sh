#!/usr/bin/env bash
set -euo pipefail

# Install BlackInk systemd services (blackink-ingine.service, blackink-studio.service)
# and the passwordless sudoers rule required for automatic GPU handoff during
# local image (gen-image) and animated SVG (gen_svg_animated) generation.
#
# Usage:
#   bash scripts/install-services.sh
#   STUDIO_WORKSPACE=/path/to/workspace bash scripts/install-services.sh

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_USER="${BLACKINK_USER:-${SUDO_USER:-$USER}}"
TARGET_HOME="$(eval echo "~$TARGET_USER")"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /usr/bin/node)}"
SYSTEMCTL_BIN="$(command -v systemctl || echo /usr/bin/systemctl)"

MODEL_ID="${INGINE_MODEL_ID:-inkling-2-mini-prime}"
MODEL_DIR="${INGINE_MODEL_DIR:-$ROOT/models/Inkling-2-Mini-Prime}"
CTX_LEN="${INGINE_CTX:-106496}"
STUDIO_HOST="${STUDIO_HOST:-0.0.0.0}"
STUDIO_PORT="${STUDIO_PORT:-3080}"
STUDIO_WORKSPACE="${STUDIO_WORKSPACE:-$TARGET_HOME/workspace}"
INGINE_URL="${INGINE_URL:-http://127.0.0.1:8090}"

if [[ $EUID -eq 0 ]]; then
  SUDO=""
else
  SUDO="sudo"
fi

echo "Installing BlackInk services for user '$TARGET_USER' from '$ROOT'..."

mkdir -p "$STUDIO_WORKSPACE"
if [[ $EUID -eq 0 ]]; then
  chown "$TARGET_USER:$TARGET_USER" "$STUDIO_WORKSPACE"
fi

$SUDO tee /etc/systemd/system/blackink-ingine.service >/dev/null <<EOF
[Unit]
Description=BlackInk Ingine Inference Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${TARGET_USER}
WorkingDirectory=${ROOT}
Environment=HOME=${TARGET_HOME}
Environment=INGINE_DSH=0
Environment=INGINE_CTX=${CTX_LEN}
Environment=INGINE_MODEL_DIR=${MODEL_DIR}
Environment=INGINE_ABLATION=
Environment="INGINE_EXTRA_ARGS=--model-id ${MODEL_ID}"
ExecStart=${ROOT}/scripts/start-llm.sh
TimeoutStopSec=25
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

$SUDO tee /etc/systemd/system/blackink-studio.service >/dev/null <<EOF
[Unit]
Description=BlackInk Studio Web IDE & Agent
After=network-online.target blackink-ingine.service
Wants=blackink-ingine.service

[Service]
Type=simple
User=${TARGET_USER}
WorkingDirectory=${ROOT}
Environment=HOME=${TARGET_HOME}
Environment=STUDIO_HOST=${STUDIO_HOST}
Environment=STUDIO_PORT=${STUDIO_PORT}
Environment=STUDIO_WORKSPACE=${STUDIO_WORKSPACE}
Environment=STUDIO_CONTEXT=${CTX_LEN}
Environment=STUDIO_MODEL=${MODEL_ID}
Environment=INGINE_URL=${INGINE_URL}
ExecStart=${NODE_BIN} ${ROOT}/scripts/blackink-studio/server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

SUDOERS_TMP="$(mktemp)"
trap 'rm -f "$SUDOERS_TMP"' EXIT
cat > "$SUDOERS_TMP" <<EOF
${TARGET_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL_BIN} stop blackink-ingine.service, ${SYSTEMCTL_BIN} start blackink-ingine.service, ${SYSTEMCTL_BIN} restart blackink-ingine.service, /bin/systemctl stop blackink-ingine.service, /bin/systemctl start blackink-ingine.service, /bin/systemctl restart blackink-ingine.service
EOF

$SUDO visudo -cf "$SUDOERS_TMP" >/dev/null
$SUDO install -m 0440 "$SUDOERS_TMP" /etc/sudoers.d/blackink-ingine

mkdir -p "${TARGET_HOME}/.local/bin"
chmod +x "${ROOT}/scripts/start-llm.sh" "${ROOT}/scripts/switch-llm.sh" "${ROOT}/scripts/llm-metrics-proxy.mjs"
ln -sf "${ROOT}/scripts/switch-llm.sh" "${TARGET_HOME}/.local/bin/blackink-llm"

$SUDO systemctl daemon-reload
$SUDO systemctl enable --now blackink-ingine.service blackink-studio.service

echo ""
echo "Installed and started:"
echo "  - /etc/systemd/system/blackink-ingine.service"
echo "  - /etc/systemd/system/blackink-studio.service"
echo "  - /etc/sudoers.d/blackink-ingine (GPU handoff NOPASSWD rule)"
echo ""
echo "Check status with:"
echo "  systemctl status blackink-ingine.service blackink-studio.service"
