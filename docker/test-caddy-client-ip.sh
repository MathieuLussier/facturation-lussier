#!/bin/sh
# À lancer dans le conteneur de test sans réseau décrit dans docker/README.md.
set -eu
export no_proxy=127.0.0.1
export NO_PROXY=127.0.0.1

# Utiliser le Caddyfile livré, avec une destination témoin locale qui renvoie
# uniquement l’adresse reçue. Aucun appel à l’API ni à une route authentifiée.
sed 's/reverse_proxy api:4001/reverse_proxy 127.0.0.1:4001/' /etc/caddy/Caddyfile > /tmp/test.Caddyfile
cat >> /tmp/test.Caddyfile <<'CADDY'

http://127.0.0.1:4001 {
    respond "{http.request.header.X-Forwarded-For}"
}
CADDY

start() {
    INGRESS_IPV4="$1" caddy run --adapter caddyfile --config /tmp/test.Caddyfile &
    pid=$!
    for _ in $(seq 1 50); do
        if wget -Y off -qO /dev/null http://127.0.0.1:4001; then return; fi
        sleep 0.1
    done
    exit 1
}

stop() {
    kill "$pid"
    wait "$pid"
    pid=''
}

pid=''
trap 'if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi' EXIT
address() {
    wget -Y off -qO- --header "X-Forwarded-For: $1" http://127.0.0.1:8080/api/client
}

if INGRESS_IPV4=0.0.0.0/0 caddy adapt --validate --config /tmp/test.Caddyfile --adapter caddyfile >/dev/null 2>&1; then
    echo 'Une plage entière a été acceptée comme frontal.' >&2
    exit 1
fi

start 0.0.0.0
test "$(address 198.51.100.11)" = 127.0.0.1
stop

start 127.0.0.1
test "$(address 198.51.100.11)" = 198.51.100.11
test "$(address '198.51.100.11, 198.51.100.12')" = 198.51.100.12
stop
echo 'Caddy transmet uniquement l’adresse établie pour chaque client fictif.'
