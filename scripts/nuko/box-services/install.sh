#!/bin/bash
# Installs nuko-box-services as a user service on home-server. Run as the service user from a Nuko checkout;
# safe to rerun. It never restarts nuko.service and never reads ~/.nuko/userdata.
#
#   bash scripts/nuko/box-services/install.sh            install or update, then restart it
#   bash scripts/nuko/box-services/install.sh --check    show where it would install and stop
set -euo pipefail
src=$(cd -- "$(dirname -- "$0")" && pwd -P)
dest="$HOME/.nuko/box-services"
unit_dir="$HOME/.config/systemd/user"
python=${NUKO_BOX_SERVICES_PYTHON:-/usr/bin/python3.12}
instabox=$(command -v instabox || true)
tailscale=$(command -v tailscale || true)

"$python" -c 'import sys; sys.exit(sys.version_info < (3, 12))' ||
  { echo "needs Python 3.12 or newer at $python (set NUKO_BOX_SERVICES_PYTHON)"; exit 1; }
[ -n "$instabox" ] || { echo "instabox CLI not on PATH"; exit 1; }
[ -n "$tailscale" ] || { echo "tailscale CLI not on PATH"; exit 1; }
[ -f "$HOME/.nuko/service.env" ] || { echo "no ~/.nuko/service.env"; exit 1; }
if [ "${1:-}" = --check ]; then
  echo "would install to $dest with $python, instabox $instabox, tailscale $tailscale"
  exit 0
fi

install -d -m 700 "$dest"
install -m 700 "$src/server.py" "$src/make_grant.py" "$dest/"
if [ ! -f "$dest/box-services.env" ]; then
  ( umask 077
    cat > "$dest/box-services.env" <<EOF
# nuko-box-services settings (the memory keys come from ~/.nuko/service.env).
NUKO_BOX_SERVICES_LISTEN=127.0.0.1:8890
NUKO_BOX_SERVICES_BANK=nuko-shared
NUKO_BOX_HINDSIGHT_URL=http://127.0.0.1:8889/
NUKO_BOX_GRAPHITI_URL=http://127.0.0.1:8002/
NUKO_BOX_NEON_GRANT_FILE=$dest/neon-grant.json
NUKO_BOX_SERVICES_INSTABOX=$instabox
NUKO_BOX_SERVICES_TAILSCALE=$tailscale
EOF
  )
fi
install -d -m 755 "$unit_dir"
sed "s|@PYTHON@|$python|" "$src/nuko-box-services.service" > "$unit_dir/nuko-box-services.service"
systemctl --user daemon-reload
systemctl --user enable nuko-box-services.service >/dev/null
systemctl --user restart nuko-box-services.service
sleep 1
curl -fsS --max-time 5 http://127.0.0.1:8890/healthz && echo
