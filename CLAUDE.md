# CLAUDE.md — workflows n8n écrits comme du code

Ce dépôt contient l'instance n8n du cluster k3s de dev (manifestes, amorçage, pipeline) et **les
workflows eux-mêmes**, en JSON, sous `workflows/`. Claude Code écrit ou modifie ces fichiers, les
valide, les pousse sur l'instance par l'API publique et lit les exécutions pour les mettre au point.
Langue : français pour la doc, les noms de nœuds et les messages ; anglais pour le code du script.

## 1. À lire

- `README.md` : vue d'ensemble et schéma.
- `DEPLOIEMENT-K3S.md` : fiche de l'application et mise en place sur le master.
- `CICD.md` : ce que fait le pipeline, montée de version de n8n.
- `ACCES.md` : URL, où sont les identifiants (jamais les valeurs).
- `docs/organisation-multi-marques.md` : domaines (osee.dev pour la société et ses outils, un domaine par
  marque), organisation des comptes Meta / TikTok / X / Telegram, conventions des workflows multi-marques.

## 2. Boucle de travail

```bash
export N8N_URL=https://n8n.osee.dev   # défaut du script
export N8N_API_KEY=…                                # .credentials du master, ligne « n8n api-key » ; ne jamais l'afficher

node scripts/n8n.mjs catalog                 # une fois par version de n8n (docker requis) -> .cache/
node scripts/n8n.mjs node httpRequest        # paramètres exacts d'un nœud, typeVersion la plus récente
node scripts/n8n.mjs node "google sheets"    # recherche par mot
node scripts/n8n.mjs validate                # contrôle hors ligne (aussi en CI)
node scripts/n8n.mjs push workflows/x.json --dry-run
node scripts/n8n.mjs push workflows/x.json   # crée ou met à jour par nom, tags, activation
curl -s https://n8n.osee.dev/webhook/<path>   # déclencher
node scripts/n8n.mjs executions "<nom>" --data --items     # parcours nœud par nœud, erreurs, items
node scripts/n8n.mjs pull "<nom>"            # rapatrier un workflow retouché dans l'éditeur
```

Pousser directement sur l'instance sert à mettre au point. **La source de vérité est `main`** : le
pipeline repousse tous les fichiers à chaque merge, donc une retouche faite dans l'éditeur et non
rapatriée par `pull` sera écrasée. Livrer par branche + PR, comme pour les autres dépôts.

Sans `N8N_API_KEY`, se limiter à écrire et valider ; ne pas inventer de résultat d'exécution.

## 3. Format d'un fichier `workflows/<slug>.json`

Format d'export de n8n, réduit à ce qui est portable :

```jsonc
{
  "name": "Relance paiements en échec",        // unique sur l'instance ; le fichier = slug(name).json
  "active": true,                              // activé après push (il faut un déclencheur)
  "tags": ["pawapay"],                         // noms ; le tag "git" est ajouté par le script
  "settings": { "executionOrder": "v1" },      // seules les clés acceptées par l'API (voir le script)
  "nodes": [ { "id": "<uuid>", "name": "…", "type": "n8n-nodes-base.x", "typeVersion": 2,
               "position": [0, 0], "parameters": {}, "credentials": { "<type>": { "name": "…" } } } ],
  "connections": { "<nom du nœud source>": { "main": [[ { "node": "<cible>", "type": "main", "index": 0 } ]] } }
}
```

Pas d'`id`, `versionId`, `createdAt`, `pinData` au niveau du workflow : ils sont propres à une instance.

### Règles

1. **Types et paramètres** : toujours vérifier avec `node scripts/n8n.mjs node <type>` (catalogue de la
   version déployée). Ne pas écrire de paramètre de mémoire : ils changent d'une `typeVersion` à
   l'autre. Utiliser la dernière `typeVersion` sauf raison contraire.
2. **Connexions par nom de nœud** ; renommer un nœud oblige à mettre à jour `connections` et les
   expressions `$('Nom')`. Un nœud IF a deux sorties : `main[0]` = vrai, `main[1]` = faux.
3. **Positions** : de gauche à droite, pas de 240 en x ; branches décalées de ±100 en y.
4. **Ids de nœuds** : UUID v4 nouveaux pour un nouveau nœud ; ne pas changer ceux qui existent.
   Les nœuds Webhook ont aussi un `webhookId` (UUID) stable.
5. **Webhooks** : `path` en minuscules, préfixé par le domaine (`pawapay/…`, `ktoon/…`), unique dans le
   dépôt (vérifié). Préférer `responseMode: "responseNode"` + nœud *Respond to Webhook* pour maîtriser le
   code HTTP. URL de production : `https://n8n.osee.dev/webhook/<path>`.
6. **Secrets : jamais dans le JSON.** `validate` refuse les motifs courants (clés `sk-…`, jetons GitHub,
   JWT, hexadécimal de 64 caractères, paramètres `password|secret|token` en clair). Deux mécanismes :
   - **credentials n8n** (API tierces : Slack, Google, HTTP Header Auth…) : créés **à la main dans
     l'éditeur** par un humain ; le JSON ne porte que `{ "<type>": { "name": "…" } }` et `push` résout l'id
     par nom et type. Si le credential manque sur un nœud actif d'un workflow actif, `push` échoue en le
     nommant : le demander à l'utilisateur. Sur un nœud désactivé (`"disabled": true`) ou dans un workflow
     inactif, le nœud part sans credential avec un avertissement ; le push suivant le lie dès qu'il existe.
     C'est ainsi qu'on prépare une intégration dont le compte n'existe pas encore.
   - **secrets lus par du code** (secret HMAC du routeur…) : variables `WF_*` du secret Kubernetes
     `n8n-workflow-env`, lues par `$env.WF_…`. Les ajouter = demander à l'utilisateur (voir `ACCES.md`).
7. **Nœud Code** : JavaScript, `require('crypto')` autorisé, rien d'autre. Garder la logique courte ;
   préférer les nœuds natifs (IF, Switch, Set/Edit Fields, HTTP Request) quand ils suffisent.
8. **Idempotence** : un webhook peut être rejoué (le routeur pawaPay livre « au moins une fois »).
   Dédupliquer sur un identifiant métier (`X-Router-Event-Id`, `depositId`) avant tout effet de bord.
9. **Erreurs** : sur les nœuds d'appel externe, `retryOnFail: true, maxTries: 3, waitBetweenTries: 2000` ;
   pour un workflow critique, `settings.errorWorkflow` vers un workflow d'alerte.
10. **Appels aux services du cluster** par leur nom interne, pas par l'Ingress :
    `http://backend.ktoon.svc.cluster.local:8000`, `http://router.pawapay-router.svc.cluster.local`.

### Exemples du dépôt

- `ping.json` : `GET /webhook/ping` → JSON ; sert de test de fumée au pipeline. Ne pas supprimer.
- `ktoon-annonces-reseaux-sociaux.json` : reçoit les événements signés du backend KToon (œuvre validée,
  chapitre ouvert à tous, post public), fait rédiger par Claude un post par réseau, envoie un formulaire de
  validation par e-mail à l'admin, puis publie sur les réseaux cochés. Fonctionnement, variables et
  branchement de chaque réseau : `docs/ktoon-annonces-reseaux-sociaux.md`. Le prompt est dans le nœud
  « Rédiger les posts » (message système) : c'est là qu'on ajuste le ton, les hashtags, les longueurs.
- `routeur-pawapay-reception-demo.json` : cible d'une plateforme du routeur de callbacks
  (`oseeeb/passerelle-callback-dare`). Vérifie `X-Router-Signature`
  (`sha256=hex(HMAC-SHA256(secret, timestamp + "." + corps brut))`, fenêtre de 5 min) sur le corps
  **brut** (option `rawBody` du webhook, lu dans `binary.data`), répond 200 ou 401. Modèle à copier
  pour brancher une vraie plateforme : URL de callback à déclarer dans le routeur =
  `https://n8n.osee.dev/webhook/router/<code>`.

## 4. Ce qui a été vérifié (n8n 2.49.9, Postgres 16, conteneur local, 2026-12-17)

`push` (création, mise à jour par nom, tags, activation), `pull` aller-retour sans diff, résolution
d'un credential par nom et échec explicite s'il manque, `executions --data`, catalogue des nœuds
extrait de l'image, webhook ping, vérification HMAC (valide → 200, signature fausse → 401,
horodatage périmé → 401), `$env.WF_*` dans un nœud Code, secrets de n8n lus par `*_FILE`, système de
fichiers en lecture seule. **Sur le cluster (2026-12-17)** : déploiement par `master-bootstrap.sh`,
pipeline, `/webhook/ping` → 200, `/webhook/router/demo` sans signature → 401. **Pas encore vérifié
sur le cluster** : signature HMAC valide (aucune plateforme du routeur branchée, pas de `WF_ROUTER_SECRET_*`).

## 5. Infra (rappel)

- Namespace `n8n`, Deployment `n8n` (1 réplica, `Recreate`), PVC `n8n-data`, Ingress TLS
  `n8n.osee.dev`. Manifeste de référence : `platform-k3s/apps/n8n.yaml` sur le master
  (copie : `deploy/k3s/n8n.yaml`). Ne jamais `kubectl apply -f apps/` en bloc, ne pas toucher aux
  autres namespaces, ne jamais afficher un secret.
- Version de n8n épinglée dans le manifeste. Monter de version : PR qui change les deux copies du
  manifeste + lancement manuel du pipeline avec `n8n_version`, puis `node scripts/n8n.mjs catalog`.
- `N8N_ENCRYPTION_KEY` (secret `n8n-secrets`) chiffre les credentials : ne jamais la régénérer.

## 6. À ne pas faire

- Mettre une valeur secrète dans un fichier du dépôt, un message de commit ou une sortie de commande.
- Supprimer des workflows sur l'instance (la clé d'API n'a pas ce droit ; `--prune` désactive seulement).
- Modifier un workflow sans tag `git` (créé dans l'éditeur) sans l'avoir d'abord `pull`.
- Créer ou modifier des credentials par l'API : c'est un geste humain dans l'éditeur.
