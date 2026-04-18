#!/bin/bash
set -e

AUTH_DIR="/root/.local/share/opencode"
AUTH_FILE="$AUTH_DIR/auth.json"
CONFIG_DIR="/root/.config/opencode"
CONFIG_FILE="$CONFIG_DIR/config.json"

mkdir -p "$AUTH_DIR"
mkdir -p "$CONFIG_DIR"

if [ -z "$DASHSCOPE_API_KEY" ]; then
    echo "Error: DASHSCOPE_API_KEY is required"
    exit 1
fi

cat > "$AUTH_FILE" <<EOF
{
  "alibaba-cn": {
    "key": "$DASHSCOPE_API_KEY"
  }
}
EOF
chmod 600 "$AUTH_FILE"
echo "Configured alibaba-cn provider"

PROVIDER_TIMEOUT_MS=$(( ${TIMEOUT:-600} * 1000 ))

cat > "$CONFIG_FILE" <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "provider": {
    "alibaba-cn": {
      "options": {
        "timeout": $PROVIDER_TIMEOUT_MS
      }
    }
  }
}
EOF
chmod 600 "$CONFIG_FILE"
echo "Configured opencode provider timeout: ${PROVIDER_TIMEOUT_MS}ms"

cd /app

bun swebench/index.ts \
    --model "${MODEL:-alibaba-cn/glm-5}" \
    --instances "${INSTANCES:-astropy__astropy-12907}" \
    --timeout "${TIMEOUT:-600}" \
    --concurrency "${CONCURRENCY:-1}"
