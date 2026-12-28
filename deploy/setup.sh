#!/usr/bin/env bash
# Installs, or updates, the WhatsApp bulk sender on an Ubuntu 24.04 server (Google Cloud, Azure, DigitalOcean...).
#
#   On the laptop:  npm run pack
#                   scp -i ~/.ssh/poster_server poster.tgz deploy/setup.sh poster-server@SERVER_IP:~
#   On the server:  bash setup.sh                 (address: SERVER-IP.sslip.io, free, no domain needed)
#              or:  bash setup.sh your.domain     (once the domain points at the server)
#
# Running it again with a new poster.tgz updates the app. The WhatsApp login (auth/) and the
# contacts and settings (data/) are kept, because they are never in the package.

set -euo pipefail

APP=/opt/poster
HERE="$(cd "$(dirname "$0")" && pwd)"
PKG="$HERE/poster.tgz"
say() { printf '\n== %s\n' "$*"; }

[ -f "$PKG" ] || { echo "poster.tgz is not next to setup.sh. Copy both to the server first."; exit 1; }

say "Memory: a swap file, so the small 1 GB server doesn't run out while installing"
if ! sudo swapon --show | grep -q /swapfile; then
  sudo fallocate -l 1G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

say "Node.js"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node --version

say "Caddy (serves the app over https and renews the certificate by itself)"
if ! command -v caddy >/dev/null; then
  sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update
  sudo apt-get install -y caddy
fi

say "The app, in $APP, run by its own user with no login"
id poster >/dev/null 2>&1 || sudo useradd --system --home-dir "$APP" --shell /usr/sbin/nologin poster
sudo mkdir -p "$APP"
sudo systemctl stop poster 2>/dev/null || true
sudo tar -xzf "$PKG" -C "$APP"
sudo chown -R poster:poster "$APP"
# The key, the contacts and the WhatsApp login: for the app's eyes only
for d in data auth; do [ -d "$APP/$d" ] && sudo chmod -R go-rwx "$APP/$d"; done
sudo -u poster -H bash -c "cd '$APP' && npm ci --omit=dev --no-audit --no-fund"

say "The address"
DOMAIN="${1:-}"
if [ -z "$DOMAIN" ]; then
  # Google Cloud and Azure tell a server its own public address; anywhere else, ask a public echo service
  IP="$(curl -fsS -m 5 -H 'Metadata-Flavor: Google' 'http://169.254.169.254/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip' || true)"
  [ -n "$IP" ] || IP="$(curl -fsS -m 5 -H Metadata:true 'http://169.254.169.254/metadata/instance/network/interface/0/ipv4/ipAddress/0/publicIpAddress?api-version=2021-02-01&format=text' || true)"
  [ -n "$IP" ] || IP="$(curl -fsS -m 5 https://api.ipify.org)"
  [[ "$IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Couldn't find this server's public address. Run: bash setup.sh YOUR.DOMAIN"; exit 1; }
  DOMAIN="${IP//./-}.sslip.io"
fi
echo "https://$DOMAIN"

say "Keep it running: start with the server, restart if it ever stops"
sudo tee /etc/systemd/system/poster.service >/dev/null <<EOF
[Unit]
Description=WhatsApp bulk sender
After=network-online.target
Wants=network-online.target

[Service]
User=poster
WorkingDirectory=$APP
Environment=NODE_ENV=production PORT=3000 HOST=127.0.0.1 PUBLIC_URL=https://$DOMAIN
ExecStart=$(command -v node) server.js
Restart=always
RestartSec=5
# Files it makes (the key, the WhatsApp login) are readable by it alone. It may only write to its own folder.
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$APP

[Install]
WantedBy=multi-user.target
EOF

sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:3000
}
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now poster
sudo systemctl restart poster
sudo systemctl enable --now caddy
sudo systemctl reload caddy || sudo systemctl restart caddy

say "Checking it answers over https (the first certificate can take a minute)"
for i in $(seq 1 30); do
  if curl -fsS -o /dev/null -m 5 "https://$DOMAIN/"; then ok=1; break; fi
  sleep 4
done
if [ "${ok:-}" != 1 ]; then
  echo "It doesn't answer on https://$DOMAIN yet. Check that ports 80 and 443 are open in Azure, then run:"
  echo "  sudo journalctl -u caddy -n 50 --no-pager"
  exit 1
fi

KEY="$(sudo cat "$APP/data/key.txt")"
say "Done. Open this on the phone, once (keep it private: it is the key to the app):"
echo "  https://$DOMAIN/?key=$KEY"
echo
echo "Logs:    sudo journalctl -u poster -f"
echo "Restart: sudo systemctl restart poster"
