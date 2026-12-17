# Déploiement sur le cluster k3s de développement

**État : à déployer.** Manifestes, script d'amorçage et pipeline prêts ; l'image, les variables
d'environnement, les sondes, le système de fichiers en lecture seule et l'outil `scripts/n8n.mjs` ont
été testés le 2026-12-17 dans des conteneurs locaux (n8n 2.49.9 + Postgres 16), **pas encore sur le
cluster**. Même démarche que pour `pawapay-router` (`oseeeb/passerelle-callback-dare`,
`DEPLOIEMENT-K3S.md`).

## Fiche de l'application

| Champ | Valeur |
|---|---|
| Nom court | `n8n` (namespace, Deployment, Service, hôte) |
| Dépôt Git | `github.com/oseeeb/n8n-dare` · `main` |
| Composant | un seul : `n8nio/n8n:2.49.9` (Docker Hub, public), port **5678**, mode *regular* (pas de queue) |
| Sondes | `/healthz` (démarrage, vivacité), `/healthz/readiness` (vérifie la base) |
| PostgreSQL | base et rôle `n8n` ; clé `N8N_PASSWORD` du secret `platform-postgres-apps` ; migrations au démarrage → `Recreate` |
| Redis / MinIO / mail | non |
| Volume | PVC `n8n-data` 2 Gi (`local-path`) sur `/home/node/.n8n` |
| Secrets | `n8n-secrets` (fichiers : mot de passe base, `N8N_ENCRYPTION_KEY`) ; `n8n-workflow-env` (variables `WF_*` pour les workflows) — noms dans `deploy/k3s/env.example` |
| Hôte public | `https://n8n.167.86.124.136.nip.io` (cert-manager, `letsencrypt-prod`) |
| Ressources | `200m/512Mi → 1 CPU/1Gi` |
| Livraison continue | workflows : à chaque merge sur `main` ; moteur : lancement manuel avec `n8n_version` |

## Constats des essais locaux (déjà intégrés au manifeste)

- Sans IPv6 dans le conteneur, n8n 2.x plante (« address '::' is not available ») :
  `N8N_LISTEN_ADDRESS=0.0.0.0`.
- Avec `readOnlyRootFilesystem`, n8n doit pouvoir écrire `/home/node/.n8n`, `/home/node/.cache` et `/tmp`.
- `DB_POSTGRESDB_PASSWORD_FILE` et `N8N_ENCRYPTION_KEY_FILE` fonctionnent : ces secrets ne sont pas
  dans l'environnement, donc invisibles pour `$env` dans les workflows, alors que `$env.WF_*` l'est.
- n8n 2.x signale Postgres 16 comme « compatibility support only » : il fonctionne, mais passer la
  plateforme en Postgres 17 est à prévoir.
- Le runner Python interne est absent de l'image (message au démarrage, sans conséquence : seul le
  JavaScript est utilisé dans les nœuds Code).
- **Le premier visiteur de l'éditeur devient propriétaire** : le compte est créé par port-forward avant
  l'Ingress (étape `owner`).

## Mise en place (sur le master)

Prérequis : lecture de l'état du cluster (`kubectl get pods -A`, marge CPU/mémoire du nœud, quota du
namespace `platform` : il bloquait le Job `postgres-provision` lors du déploiement du routeur, d'où la
création de la base par `kubectl exec`, que reprend le script).

```bash
cd /root/projects && git clone https://github.com/oseeeb/n8n-dare.git && cd n8n-dare
export N8N_OWNER_EMAIL=<courriel du compte propriétaire>
export GH_TOKEN=<PAT à grain fin du dépôt oseeeb/n8n-dare, Secrets: write>
scripts/master-bootstrap.sh db        # rôle + base n8n
scripts/master-bootstrap.sh secrets   # namespace, n8n-secrets (clé de chiffrement notée dans .credentials)
scripts/master-bootstrap.sh deploy    # manifestes -> platform-k3s/apps, apply sans Ingress, rollout
scripts/master-bootstrap.sh owner     # compte propriétaire + clé d'API (.credentials, secret GitHub N8N_API_KEY)
scripts/master-bootstrap.sh ingress   # HTTPS, attente du certificat, /healthz/readiness
scripts/master-bootstrap.sh cicd      # github-deployer, KUBECONFIG_B64
```

(`scripts/master-bootstrap.sh all` enchaîne le tout.) Chaque étape est idempotente ; `n8n-secrets`
n'est jamais écrasé. Ensuite : `gh workflow run cicd.yml --repo oseeeb/n8n-dare` pour pousser les
workflows d'exemple, puis `curl https://n8n.167.86.124.136.nip.io/webhook/ping`.

À reporter dans `platform-k3s` comme pour le routeur : ligne `N8N_PASSWORD` dans
`phase0/gen-secrets.sh` et dans le Job `postgres-provision` ; mention de l'application dans le README
et le CLAUDE.md de `platform-k3s`.

### Prompt pour une session Claude Code sur le master

> Déploie n8n sur le cluster k3s de dev en suivant `DEPLOIEMENT-K3S.md` du dépôt
> `oseeeb/n8n-dare` (cloné dans `/root/projects/n8n-dare`). Lis d'abord l'état du cluster et le quota
> du namespace `platform`. Lance `scripts/master-bootstrap.sh` étape par étape en vérifiant chaque
> résultat ; ne touche à aucun autre namespace, n'affiche aucun secret. Si un manifeste de
> `platform-k3s/apps/` diffère, le fichier du master fait foi. À la fin, mets à jour `ACCES.md` et
> l'état de ce document, et reporte `N8N_PASSWORD` dans `phase0/gen-secrets.sh`.

## Brancher le routeur de callbacks pawaPay

1. Dans le routeur (`/admin`), créer la plateforme (ex. code `demo`) avec l'URL de dépôt
   `https://n8n.167.86.124.136.nip.io/webhook/router/demo` ; noter le secret HMAC affiché une seule fois.
2. Le poser pour n8n :
   `kubectl -n n8n patch secret n8n-workflow-env --type merge -p '{"stringData":{"WF_ROUTER_SECRET_DEMO":"<secret>"}}'`
   puis `kubectl -n n8n rollout restart deploy/n8n`.
3. Bouton « Tester » du routeur : l'exécution apparaît dans `node scripts/n8n.mjs executions "Routeur pawaPay - réception démo" --data`.

## Points d'attention

- **Sauvegarde** : la base `n8n` contient workflows, credentials chiffrés et historique ; les
  sauvegardes Postgres de la plateforme sont en panne (même problème que pour le routeur). La clé
  `N8N_ENCRYPTION_KEY` doit être sauvegardée avec la base, sinon les credentials sont perdus.
- **Une réplique en `Recreate`** : quelques dizaines de secondes d'indisponibilité par déploiement du
  moteur ; les webhooks reçus pendant ce temps échouent (le routeur relance, un appelant tiers peut ne pas le faire).
- **Webhooks publics** : `/webhook/*` est ouvert à qui connaît l'URL ; chaque workflow authentifie
  ses appels (signature HMAC, en-tête via credential *Header Auth*, etc.).
- **Certificat `nip.io`** : quotas Let's Encrypt partagés ; vérifier `kubectl -n n8n get certificate n8n-tls`.
