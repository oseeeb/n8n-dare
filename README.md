# n8n-dare — moteur de workflows n8n sur le cluster k3s, piloté depuis Claude Code

Une instance **n8n** (image officielle, version épinglée) dans le cluster k3s de dev, à côté de KToon et
du routeur de callbacks pawaPay, et un dépôt où les **workflows sont des fichiers JSON** que Claude Code
écrit, valide et déploie.

```
                 Claude Code (dans ce dépôt)
                   │  écrit workflows/*.json, consulte le catalogue des nœuds
                   │  node scripts/n8n.mjs validate | push | executions | pull
                   ▼
   git push ─► GitHub Actions ─► validate ─► push (API publique n8n, clé N8N_API_KEY) ─► /webhook/ping
                                    └─► (manuel) montée de version : kubectl set image deploy/n8n

 ┌──────────────────────── cluster k3s (mail.osee-dev.cm) ────────────────────────┐
 │  ns n8n : Deployment n8n ── Postgres (ns platform, base n8n) ── PVC n8n-data   │
 │           Ingress https://n8n.167.86.124.136.nip.io  (éditeur, /webhook/*, /api/v1) │
 │                                                                                │
 │  ns pawapay-router : routeur ──POST signé HMAC──► /webhook/router/<code>        │
 │  ns ktoon : backend ◄── HTTP Request (http://backend.ktoon.svc.cluster.local)   │
 └────────────────────────────────────────────────────────────────────────────────┘
```

| Dossier / fichier | Rôle |
|---|---|
| `workflows/` | un fichier JSON par workflow (source de vérité) |
| `scripts/n8n.mjs` | outil sans dépendance : `validate`, `push`, `pull`, `list`, `executions`, `catalog`, `node` |
| `deploy/k3s/` | manifestes (copies de `platform-k3s/apps/n8n*.yaml`), noms des secrets |
| `scripts/master-bootstrap.sh` | mise en place sur le master, étape par étape |
| `.github/workflows/cicd.yml` | validation, déploiement des workflows, montée de version |
| `CLAUDE.md` | règles d'écriture des workflows pour Claude Code |
| `docs/` | fiche de chaque workflow métier (ex. `ktoon-annonces-reseaux-sociaux.md`) |

Démarrage : `DEPLOIEMENT-K3S.md`. Au quotidien : `CICD.md` et `ACCES.md`.

## Produire un workflow avec Claude Code

Ouvrir Claude Code dans ce dépôt (sur le master, sur un poste, ou en session cloud) et décrire le besoin :

> « Crée un workflow qui reçoit les callbacks du routeur pour la plateforme `ktoon`, vérifie la signature,
> ignore les doublons et appelle le backend KToon pour créditer le wallet quand le dépôt est COMPLETED. »

Claude Code consulte le catalogue des nœuds de la version déployée, écrit
`workflows/<nom>.json`, le valide, le pousse sur l'instance s'il a la clé d'API, déclenche le webhook
et lit l'exécution pour corriger. Ensuite : branche, PR, merge ; le pipeline redéploie depuis `main`.

Les credentials (Slack, Google, clés d'API tierces) se créent **à la main dans l'éditeur n8n** ; les
workflows ne les désignent que par leur nom.
