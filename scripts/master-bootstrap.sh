#!/usr/bin/env bash
# Mise en place de n8n sur le cluster k3s de dev (master mail.osee-dev.cm), étapes idempotentes.
# À lancer sur le master, depuis un clone de ce dépôt (ex. /root/projects/n8n-dare) :
#
#   N8N_OWNER_EMAIL=<courriel du compte propriétaire n8n> GH_TOKEN=<PAT du dépôt, Secrets: write> \
#     scripts/master-bootstrap.sh [all|db|secrets|deploy|owner|ingress|cicd]
#
# Étapes :
#   db       rôle et base "n8n" dans Postgres (clé N8N_PASSWORD du secret platform-postgres-apps)
#   secrets  namespace n8n, secrets n8n-secrets (jamais écrasé) et n8n-workflow-env (vide)
#   deploy   copie des manifestes dans platform-k3s/apps, apply SANS l'Ingress, rollout
#   owner    compte propriétaire + clé d'API créés par port-forward, AVANT toute exposition
#            (sur n8n, le premier visiteur de l'interface devient propriétaire)
#   ingress  apply complet (Ingress + TLS cert-manager), attente du certificat, /healthz/readiness
#   cicd     RBAC github-deployer, kubeconfig restreint vérifié, secret GitHub KUBECONFIG_B64
#
# Aucun secret n'est affiché : ils vont dans $CREDS_FILE (mode 600) et dans les secrets GitHub.
set -euo pipefail

REPO="oseeeb/n8n-dare"
NS="n8n"
HOST="n8n.osee.dev"
PLATFORM="${PLATFORM:-/root/projects/platform-k3s}"
APPS="$PLATFORM/apps"
CREDS_FILE="${CREDS_FILE:-$PLATFORM/.credentials}"
PG_NS="${PG_NS:-platform}"
PG_POD="${PG_POD:-postgres-0}"
PG_SUPERUSER="${PG_SUPERUSER:-postgres}"
API_SERVER="${API_SERVER:-https://167.86.124.136:6443}"
CA_FILE="${CA_FILE:-/var/lib/rancher/k3s/server/tls/server-ca.crt}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
STEP="${1:-all}"

say() { printf '\n== %s\n' "$*"; }
need() { command -v "$1" >/dev/null || { echo "commande absente : $1"; exit 1; }; }
gen() { openssl rand -hex "${1:-24}"; }
record() { # <libellé> <valeur> : ajoute une ligne à .credentials sans l'afficher
  umask 077; touch "$CREDS_FILE"; chmod 600 "$CREDS_FILE"
  printf '%s %s   # %s, scripts/master-bootstrap.sh\n' "$1" "$2" "$(date -u +%F)" >> "$CREDS_FILE"
  echo "   -> noté dans $CREDS_FILE : $1"
}
need kubectl; need openssl; need curl
PF=""; JAR=""
cleanup() { [ -n "$PF" ] && kill "$PF" 2>/dev/null; [ -n "$JAR" ] && rm -f "$JAR"; return 0; }
trap cleanup EXIT

step_db() {
  say "db : rôle et base n8n"
  local pw
  pw="$(kubectl -n "$PG_NS" get secret platform-postgres-apps -o jsonpath='{.data.N8N_PASSWORD}' 2>/dev/null | base64 -d || true)"
  if [ -z "$pw" ]; then
    pw="$(gen 24)"
    kubectl -n "$PG_NS" patch secret platform-postgres-apps --type merge \
      -p "{\"data\":{\"N8N_PASSWORD\":\"$(printf %s "$pw" | base64 -w0)\"}}" >/dev/null
    echo "   clé N8N_PASSWORD ajoutée à platform-postgres-apps (reporter la ligne dans phase0/gen-secrets.sh et le Job postgres-provision)"
  fi
  # Le SQL passe par stdin : le mot de passe n'apparaît pas dans la liste des processus.
  kubectl -n "$PG_NS" exec -i "$PG_POD" -- psql -U "$PG_SUPERUSER" -v ON_ERROR_STOP=1 -q <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'n8n') THEN
    CREATE ROLE n8n LOGIN PASSWORD '$pw';
  ELSE
    ALTER ROLE n8n LOGIN PASSWORD '$pw';
  END IF;
END \$\$;
SELECT 'CREATE DATABASE n8n OWNER n8n' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'n8n')\gexec
SQL
  kubectl -n "$PG_NS" exec "$PG_POD" -- psql -U "$PG_SUPERUSER" -tAc "SELECT version()" | head -1
}

step_secrets() {
  say "secrets : namespace $NS, n8n-secrets, n8n-workflow-env"
  kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  if kubectl -n "$NS" get secret n8n-secrets >/dev/null 2>&1; then
    echo "   n8n-secrets existe déjà : conservé (N8N_ENCRYPTION_KEY ne doit jamais changer)"
  else
    local pw key
    pw="$(kubectl -n "$PG_NS" get secret platform-postgres-apps -o jsonpath='{.data.N8N_PASSWORD}' | base64 -d)"
    [ -n "$pw" ] || { echo "   N8N_PASSWORD absent : lancer d'abord l'étape db"; exit 1; }
    key="$(gen 32)"
    kubectl -n "$NS" create secret generic n8n-secrets \
      --from-file=DB_POSTGRESDB_PASSWORD=<(printf %s "$pw") \
      --from-file=N8N_ENCRYPTION_KEY=<(printf %s "$key") >/dev/null
    record "n8n encryption-key" "$key"
  fi
  kubectl -n "$NS" get secret n8n-workflow-env >/dev/null 2>&1 \
    || kubectl -n "$NS" create secret generic n8n-workflow-env >/dev/null
  kubectl -n "$NS" get secrets
}

install_manifest() { # <fichier du dépôt> : copie dans platform-k3s/apps, sans écraser une version modifiée
  local src="$HERE/deploy/k3s/$1" dst="$APPS/$1"
  mkdir -p "$APPS"
  if [ -f "$dst" ] && ! cmp -s "$src" "$dst"; then
    echo "   $dst diffère de deploy/k3s/$1 : le fichier du master fait foi, il est conservé (diff ci-dessous)"
    diff -u "$dst" "$src" | head -40 || true
  else
    cp "$src" "$dst"
  fi
}

without_ingress() { awk 'BEGIN{RS="\n---\n"; ORS="\n---\n"} !/kind: Ingress/' "$1"; }

step_deploy() {
  say "deploy : manifestes et Deployment (sans Ingress)"
  install_manifest n8n.yaml
  install_manifest n8n-cicd.yaml
  without_ingress "$APPS/n8n.yaml" | kubectl apply --dry-run=server -f - >/dev/null
  without_ingress "$APPS/n8n.yaml" | kubectl apply -f -
  kubectl -n "$NS" rollout status deploy/n8n --timeout=600s
  kubectl -n "$NS" get pods -o wide
}

step_owner() {
  say "owner : compte propriétaire et clé d'API (port-forward, avant exposition)"
  [ -n "${N8N_OWNER_EMAIL:-}" ] || { echo "   N8N_OWNER_EMAIL manquant"; exit 1; }
  local port=15678 pw resp key
  JAR="$(mktemp)"
  kubectl -n "$NS" port-forward svc/n8n "$port:80" >/dev/null 2>&1 & PF=$!
  for _ in $(seq 1 20); do curl -sf "http://127.0.0.1:$port/healthz" >/dev/null && break; sleep 1; done
  pw="${N8N_OWNER_PASSWORD:-$(gen 12)Aa1}"
  resp="$(curl -s -c "$JAR" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
    "http://127.0.0.1:$port/rest/owner/setup" \
    -d "{\"email\":\"$N8N_OWNER_EMAIL\",\"firstName\":\"Admin\",\"lastName\":\"DARE\",\"password\":\"$pw\"}")"
  if [ "$resp" = "200" ]; then
    record "n8n owner $N8N_OWNER_EMAIL" "$pw"
  else
    echo "   propriétaire déjà créé (HTTP $resp) : connexion avec N8N_OWNER_PASSWORD"
    [ -n "${N8N_OWNER_PASSWORD:-}" ] || { echo "   fournir N8N_OWNER_PASSWORD (dans $CREDS_FILE) pour créer une clé d'API"; return 0; }
    curl -sf -c "$JAR" -o /dev/null -H 'Content-Type: application/json' "http://127.0.0.1:$port/rest/login" \
      -d "{\"emailOrLdapLoginId\":\"$N8N_OWNER_EMAIL\",\"password\":\"$N8N_OWNER_PASSWORD\"}" \
      || { echo "   connexion refusée"; exit 1; }
  fi
  # N8N_PROTOCOL=https : le cookie de session est « Secure » et curl ne le renvoie pas en HTTP par le
  # port-forward. On lève ce drapeau dans le fichier de cookies local (rien ne passe par la ligne de commande).
  sed -i 's/\tTRUE\t\([0-9]*\tn8n-auth\t\)/\tFALSE\t\1/' "$JAR"
  # La session doit être valide (n8n limite les connexions : 429 après quelques essais rapprochés).
  [ "$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/rest/login")" = "200" ] \
    || { echo "   session n8n invalide (trop de tentatives ? attendre quelques minutes et relancer l'étape owner)"; exit 1; }
  # Portées minimales du pipeline et de Claude Code : pas de suppression, pas de lecture des credentials.
  resp="$(curl -s -b "$JAR" -H 'Content-Type: application/json' "http://127.0.0.1:$port/rest/api-keys" \
    -d "{\"label\":\"git-pipeline-$(date +%Y%m%d%H%M)\",\"expiresAt\":null,\"scopes\":[\"workflow:create\",\"workflow:read\",\"workflow:update\",\"workflow:list\",\"workflow:activate\",\"workflow:deactivate\",\"workflowTags:update\",\"workflowTags:list\",\"tag:create\",\"tag:read\",\"tag:list\",\"credential:list\",\"execution:read\",\"execution:list\"]}")"
  key="$(printf %s "$resp" | sed -n 's/.*"rawApiKey":"\([^"]*\)".*/\1/p')"
  [ -n "$key" ] || { echo "   création de la clé d'API en échec : $(printf %s "$resp" | sed -n 's/.*"message":"\([^"]*\)".*/\1/p')"; exit 1; }
  resp=""
  record "n8n api-key git-pipeline" "$key"
  if [ -n "${GH_TOKEN:-}" ]; then
    need gh; export GH_TOKEN
    printf %s "$key" | gh secret set N8N_API_KEY --repo "$REPO"
    echo "   secret GitHub N8N_API_KEY posé"
  else
    echo "   GH_TOKEN absent : poser N8N_API_KEY à la main (gh secret set N8N_API_KEY --repo $REPO)"
  fi
}

step_ingress() {
  say "ingress : exposition HTTPS"
  kubectl apply --dry-run=server -f "$APPS/n8n.yaml" >/dev/null
  kubectl apply -f "$APPS/n8n.yaml"
  kubectl -n "$NS" wait certificate n8n-osee-dev-tls --for=condition=Ready --timeout=300s \
    || echo "   certificat pas encore prêt : kubectl -n $NS describe certificate n8n-osee-dev-tls"
  for _ in $(seq 1 12); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$HOST/healthz/readiness" || true)"
    [ "$code" = "200" ] && break; sleep 5
  done
  echo "   GET https://$HOST/healthz/readiness -> $code"
}

step_cicd() {
  say "cicd : compte github-deployer et KUBECONFIG_B64"
  kubectl apply --dry-run=server -f "$APPS/n8n-cicd.yaml" >/dev/null
  kubectl apply -f "$APPS/n8n-cicd.yaml"
  local token="" kc
  for _ in $(seq 1 10); do
    token="$(kubectl -n "$NS" get secret github-deployer-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d || true)"
    [ -n "$token" ] && break; sleep 1
  done
  [ -n "$token" ] || { echo "   jeton du ServiceAccount non émis"; exit 1; }
  kc="$(mktemp)"; chmod 600 "$kc"
  cat > "$kc" <<KC
apiVersion: v1
kind: Config
clusters:
  - name: k3s-lab
    cluster: {server: $API_SERVER, certificate-authority-data: $(base64 -w0 "$CA_FILE")}
users:
  - name: github-deployer
    user: {token: $token}
contexts:
  - name: $NS
    context: {cluster: k3s-lab, user: github-deployer, namespace: $NS}
current-context: $NS
KC
  check() { local want="$1"; shift; local got; got="$(KUBECONFIG="$kc" kubectl auth can-i "$@" 2>/dev/null || true)"
    printf '   can-i %-28s -> %s\n' "$*" "$got"; [ "$got" = "$want" ] || { echo "   droits inattendus"; rm -f "$kc"; exit 1; }; }
  check yes patch deployments
  check yes get pods
  check no  get secrets
  check no  delete deployments
  check no  get pods -n ktoon
  check no  get pods -n platform
  if [ -n "${GH_TOKEN:-}" ]; then
    need gh; export GH_TOKEN
    base64 -w0 "$kc" | gh secret set KUBECONFIG_B64 --repo "$REPO"
    gh secret list --repo "$REPO"
  else
    echo "   GH_TOKEN absent : KUBECONFIG_B64 non posé"
  fi
  rm -f "$kc"
}

case "$STEP" in
  all) step_db; step_secrets; step_deploy; step_owner; step_ingress; step_cicd ;;
  db|secrets|deploy|owner|ingress|cicd) "step_$STEP" ;;
  *) echo "étape inconnue : $STEP"; exit 1 ;;
esac
echo
echo "Terminé. Éditeur : https://$HOST  (identifiants dans $CREDS_FILE)"
