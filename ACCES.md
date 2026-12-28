# Accès — n8n sur le cluster k3s de développement

Master `mail.osee-dev.cm` (`167.86.124.136`), namespace `n8n`. Aucune valeur secrète dans ce fichier.
Déployé le 2026-12-17 (n8n 2.49.9). Adresse : `n8n.osee.dev` (domaine de la société), certificat
`n8n-osee-dev-tls`. L'ancienne adresse `n8n.167.86.124.136.nip.io` (certificat `n8n-tls`, échéance 2027-03-17)
reste servie pendant la transition. Certificats renouvelés par
cert-manager.

## URL

| Usage | URL |
|---|---|
| Éditeur | `https://n8n.osee.dev/` |
| Webhooks de production | `https://n8n.osee.dev/webhook/<path>` |
| Webhooks de test (éditeur ouvert) | `https://n8n.osee.dev/webhook-test/<path>` |
| API publique | `https://n8n.osee.dev/api/v1` (en-tête `X-N8N-API-KEY`) |
| Santé | `/healthz`, `/healthz/readiness` |
| Depuis le cluster | `http://n8n.n8n.svc.cluster.local/webhook/<path>` |

## Identifiants (où les trouver)

| Quoi | Où |
|---|---|
| Compte propriétaire de l'éditeur | `/root/projects/platform-k3s/.credentials`, ligne `n8n owner <courriel>` |
| Clé d'API (pipeline et Claude Code) | même fichier, ligne `n8n api-key git-pipeline` ; secret GitHub `N8N_API_KEY` |
| Clé de chiffrement des credentials | même fichier, ligne `n8n encryption-key` ; secret `n8n-secrets` (à sauvegarder avec la base) |
| Base `n8n`, rôle `n8n` | `kubectl -n platform get secret platform-postgres-apps -o jsonpath='{.data.N8N_PASSWORD}' \| base64 -d` |
| Secrets lus par les workflows (`WF_*`) | secret `n8n-workflow-env` |

Ajouter ou changer un secret de workflow :

```bash
kubectl -n n8n patch secret n8n-workflow-env --type merge -p '{"stringData":{"WF_NOM":"<valeur>"}}'
kubectl -n n8n rollout restart deploy/n8n
```

Utiliser l'API depuis Claude Code ailleurs que sur le master : exporter `N8N_API_KEY` dans le terminal
(jamais dans un fichier du dépôt). En session Claude Code cloud, autoriser l'hôte
`n8n.osee.dev` dans l'environnement et y enregistrer la clé comme secret réseau
(en-tête `X-N8N-API-KEY`) avec `N8N_API_KEY=factice` dans la session : le proxy remplace la valeur factice, la vraie clé n'entre pas dans la session.

## Commandes utiles

```bash
kubectl -n n8n get pods -o wide
kubectl -n n8n logs deploy/n8n --tail=100
kubectl -n n8n get certificate
kubectl -n n8n rollout undo deploy/n8n
```
