# CI/CD — du `git push` à l'instance n8n

Calqué sur le pipeline du routeur pawaPay. Fichier : `.github/workflows/cicd.yml`.

```
PR / push ─► validate : node --check, scripts/n8n.mjs validate
push main ─► validate ─► workflows : scripts/n8n.mjs push (API publique) ─► smoke test /webhook/ping
manuel    ─► validate ─► engine (si n8n_version) : kubectl set image, rollout (10 min, sinon undo), /healthz/readiness
                     └─► workflows (prune = désactiver les workflows "git" retirés du dépôt)
```

Contrairement à KToon et au routeur, **il n'y a pas d'image à construire** : l'image est celle de n8n,
et ce qui change souvent (les workflows) passe par l'API de n8n, pas par Kubernetes.

| Brique | Où |
|---|---|
| Secret GitHub `N8N_API_KEY` | clé d'API n8n « git-pipeline », créée et posée par `scripts/master-bootstrap.sh owner` ; portées : workflows (sans suppression), tags, liste des credentials, exécutions |
| Secret GitHub `KUBECONFIG_B64` | kubeconfig du ServiceAccount `github-deployer` (`platform-k3s/apps/n8n-cicd.yaml`), posé par l'étape `cicd` |
| Environment GitHub `dev` | affiche l'URL de l'instance |

Secret absent : le job concerné s'arrête avec un avertissement (workflows) ou une erreur (moteur).

## Au quotidien

```bash
gh run list --repo oseeeb/n8n-dare --limit 5
gh run watch --repo oseeeb/n8n-dare
gh workflow run cicd.yml --repo oseeeb/n8n-dare                       # repousser tous les workflows
gh workflow run cicd.yml --repo oseeeb/n8n-dare -f prune=true         # + désactiver ceux retirés du dépôt
```

**Revenir en arrière sur un workflow** : `git revert` du commit, merge ; le pipeline repousse la
version précédente. L'historique des versions est aussi dans l'éditeur n8n.

## Monter de version de n8n

1. Lire les notes de version (n8n publie souvent ; les majeures cassent des nœuds). Sauvegarder la base.
2. PR qui change `image: n8nio/n8n:<version>` dans `deploy/k3s/n8n.yaml` ; reporter dans
   `platform-k3s/apps/n8n.yaml` sur le master.
3. Après merge : `gh workflow run cicd.yml --repo oseeeb/n8n-dare -f n8n_version=<version>`.
4. `node scripts/n8n.mjs catalog` pour que Claude Code travaille avec les nœuds de la nouvelle version.

Un retour arrière (`kubectl -n n8n rollout undo deploy/n8n`) ne défait pas les migrations de base
déjà jouées par la nouvelle version : après une montée majeure, restaurer la sauvegarde.
