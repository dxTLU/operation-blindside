#!/usr/bin/env bash
# Writes generated/config.json (read by the game) and generated/turnserver.conf
# (read by coturn) from .env. Run it again after editing .env.
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "Copy .env.example to .env and fill it in first."; exit 1; }
set -a; . ./.env; set +a
: "${DOMAIN:?set DOMAIN in .env}" "${PUBLIC_IP:?set PUBLIC_IP in .env}" "${TURN_USER:?}" "${TURN_PASS:?}"
mkdir -p generated

cat > generated/config.json <<JSON
{
  "peerServer": { "host": "${DOMAIN}", "port": 443, "path": "/blindside", "secure": true },
  "turn": [
    { "urls": "turn:${DOMAIN}:3478?transport=udp", "username": "${TURN_USER}", "credential": "${TURN_PASS}" },
    { "urls": "turn:${DOMAIN}:3478?transport=tcp", "username": "${TURN_USER}", "credential": "${TURN_PASS}" }
  ],
  "lobby": true
}
JSON

cat > generated/turnserver.conf <<CONF
listening-port=3478
external-ip=${PUBLIC_IP}
realm=${DOMAIN}
fingerprint
lt-cred-mech
user=${TURN_USER}:${TURN_PASS}
min-port=49160
max-port=49200
no-cli
no-tlsv1
no-tlsv1_1
# Don't relay into private networks (stops the relay being used to reach the host's LAN)
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
CONF

echo "Wrote generated/config.json and generated/turnserver.conf for ${DOMAIN}."
echo "Now run: docker compose up -d"
