# Déploiement sur le cluster k3s de développement

**État : déployé le 2026-12-17** sur le master `mail.osee-dev.cm` par `scripts/master-bootstrap.sh`,
étape par étape (n8n 2.49.9, Postgres 16.4). Vérifié sur le cluster : migrations et rollout, compte
propriétaire et clé d'API créés avant l'Ingress, certificat `n8n-tls` (échéance 2027-03-17),
`/healthz/readiness` → 200, droits restreints de `github-deployer`, pipeline `cicd.yml` (push des
workflows et test de fumée), `GET /webhook/ping` → 200, `POST /webhook/router/demo` sans signature → 401.
**Reste à faire** : brancher une plateforme du routeur (`WF_ROUTER_SECRET_*`, voir plus bas) ; la
vérification HMAC avec une signature valide n'a donc pas encore été jouée sur le cluster. Même
démarche que pour `pawapay-router` (`oseeeb/passerelle-callback-dare`, `DEPLOIEMENT-K3S.md`).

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
| Hôte public | `https://n8n.osee.dev` (cert-manager, `letsencrypt-prod`) |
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

Constats du déploiement sur le cluster (2026-12-17) :

- Avec `N8N_PROTOCOL=https`, le cookie de session est `Secure` : le curl 7.29 du master ne le renvoie
  pas en HTTP par le port-forward, et l'étape `owner` s'arrêtait sur « session n8n invalide » après
  avoir créé le compte. Le script lève désormais ce drapeau dans son fichier de cookies temporaire.
- La clé `N8N_PASSWORD`, le rôle et la base `n8n` (vide) existaient déjà avant l'étape `db`, qui n'a
  fait que réaligner le mot de passe du rôle.
- Le workflow `Ping` n'enregistre pas ses exécutions réussies (`saveDataSuccessExecution: none`) :
  `executions "Ping"` reste vide, c'est attendu.
- Démarrage à froid : environ 3 min (tirage de l'image et migrations) ; à chaud, 468 Mi de mémoire.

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
workflows d'exemple, puis `curl https://n8n.osee.dev/webhook/ping`.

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
   `https://n8n.osee.dev/webhook/router/demo` ; noter le secret HMAC affiché une seule fois.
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
- **Certificats** : `n8n-osee-dev-tls` pour `n8n.osee.dev` ; `n8n-tls` pour l'ancienne adresse `nip.io` (quotas
  Let's Encrypt partagés, renouvellement incertain : raison de plus pour la retirer). `kubectl -n n8n get certificate`.

## Passage à `n8n.osee.dev` (préparé le 2026-12-28)

osee.dev est le domaine de la société : il porte les outils internes et les adresses déclarées aux plateformes
(retours OAuth, webhooks Meta, TikTok et X). Voir `docs/organisation-multi-marques.md`. Le domaine `.dev` impose
HTTPS (HSTS préchargé dans les navigateurs) : le certificat Let's Encrypt est obligatoire, pas facultatif.

Ordre à respecter (la PR ne doit être mergée qu'à l'étape 4, sinon le pipeline pousse vers une adresse qui ne répond pas) :

1. **DNS** : enregistrement `A` `n8n.osee.dev` → `167.86.124.136` (TTL court au début). Vérifier :
   `dig +short n8n.osee.dev` depuis le master.
2. **Manifeste sur le master** : reporter `deploy/k3s/n8n.yaml` de la PR dans `platform-k3s/apps/n8n.yaml`
   (variables `N8N_HOST`, `N8N_EDITOR_BASE_URL`, `WEBHOOK_URL`, et l'Ingress à deux hôtes), puis
   `kubectl apply --dry-run=server -f apps/n8n.yaml`, `kubectl apply -f apps/n8n.yaml`,
   `kubectl -n n8n rollout status deploy/n8n`.
3. **Certificat** : `kubectl -n n8n wait certificate n8n-osee-dev-tls --for=condition=Ready --timeout=300s`, puis
   `curl -s https://n8n.osee.dev/healthz/readiness` → 200 et `curl -s https://n8n.osee.dev/webhook/ping`.
4. **Merger la PR** : le pipeline pousse désormais vers `https://n8n.osee.dev` (même clé d'API).
5. **Clients** : `N8N_URL` par défaut du script mis à jour par la PR ; dans une session Claude Code cloud,
   autoriser l'hôte `n8n.osee.dev` (voir `ACCES.md`).
6. **Plus tard** : quand plus rien n'utilise l'ancienne adresse, retirer son entrée `tls` et sa règle de
   l'Ingress, puis `kubectl -n n8n delete certificate n8n-tls; kubectl -n n8n delete secret n8n-tls`.

L'envoi des événements de KToon vers n8n n'est pas concerné : il passe par l'adresse interne
`http://n8n.n8n.svc.cluster.local`. Les liens de formulaires de validation déjà envoyés pointent vers l'ancienne
adresse, qui reste servie : ils continuent de fonctionner.
