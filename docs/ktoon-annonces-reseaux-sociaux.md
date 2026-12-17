# KToon — annonces automatiques sur les réseaux sociaux

Workflow `workflows/ktoon-annonces-reseaux-sociaux.json` (« KToon - Annonces réseaux sociaux »).
Côté KToon : module `webhooks` du backend (`oseeeb/ktoon`, `ktoon-backend/src/modules/webhooks/`).

```
KToon (backend, chaque minute)                         n8n
 œuvre validée / chapitre ouvert à tous / post public
   └─ POST signé ─► /webhook/ktoon/content ─► signature, doublons, filtres ─► 202
                                               └─ Claude rédige 5 posts (un par réseau)
                                                  └─ e-mail à l'admin : formulaire pré-rempli
                                                     (corriger, cocher les réseaux, Publier / Ne pas publier)
                                                     └─ Telegram · Facebook · Instagram · X  (API)
                                                        WhatsApp : texte validé envoyé par e-mail (pas d'API)
```

## Ce qui est annoncé, ce qui ne l'est pas

| Annoncé | Jamais annoncé |
|---|---|
| Œuvre validée par l'admin (`work.published`) | Catalogue déjà en ligne au moment de l'activation |
| Chapitre devenu lisible par tous (`chapter.published`) : à sa date programmée, ou à la fin de l'accès anticipé | Œuvres de démo, comptes de test (`@example.com`…), pages créateur suspendues |
| Post de créateur **public** (`post.published`) | Posts réservés aux membres |
| | Œuvres 18+ (16+ : annoncées avec « ⚠️ 16+ ») |
| | Contenus protégés par un code d'accès |
| | Chapitre publié moins de 24 h après son œuvre (l'annonce de l'œuvre suffit) |
| | Événement `test`, doublon (même id d'événement) |

Le backend relance tant que n8n ne répond pas 2xx (1 min → 6 h) : n8n répond **202** dès la signature
vérifiée, avant la rédaction, et ignore un id déjà reçu.

## Rédaction par Claude

Nœuds « Rédiger les posts » (prompt système = ligne éditoriale) et « Claude » (`claude-opus-5-5`, réflexion
adaptative, effort `low` ; ce modèle refuse `temperature` et la désactivation de la réflexion, ne pas les
ajouter). Par réseau : Telegram en texte simple avec emojis, Facebook conversationnel avec une question,
Instagram sans lien (« Lien en bio ») avec 10 à 15 hashtags, X limité à 280 caractères (lien compté 23,
recoupé par le nœud « Contrôler les posts » si besoin), WhatsApp court en *gras* / _italique_. Consigne
stricte : ne rien inventer qui ne soit pas dans la fiche envoyée par KToon. Coût indicatif : quelques
centimes de dollar par annonce.

Ajuster le ton, les hashtags ou les longueurs : modifier le message système du nœud « Rédiger les posts »
dans le JSON (ou dans l'éditeur puis `pull`), PR, merge.

## Validation par l'admin

Un e-mail « [KToon] Posts à valider : … » contient un bouton vers un formulaire signé (servi par n8n) :
décision, réseaux à cocher (seuls les réseaux branchés sont proposés, plus WhatsApp), et une zone de texte
par réseau pré-remplie par Claude et modifiable. L'exécution attend la réponse sans limite de temps
(visible dans n8n comme exécution « en attente »).

## Activer (après le déploiement de la PR KToon)

1. **Secret partagé** : `openssl rand -hex 32`, à poser à deux endroits :
   - KToon admin → `/config` → catégorie `integrations` → `integrations.events.secret` ;
   - `kubectl -n n8n patch secret n8n-workflow-env --type merge -p '{"stringData":{"WF_KTOON_EVENTS_SECRET":"<valeur>"}}'`.
2. **Variables** dans `n8n-workflow-env` : `WF_SOCIAL_REVIEW_EMAIL`, `WF_SOCIAL_FROM_EMAIL`,
   `WF_KTOON_DEFAULT_IMAGE` (noms et rôles : `deploy/k3s/env.example`), puis
   `kubectl -n n8n rollout restart deploy/n8n`.
3. **Credentials dans l'éditeur n8n** (noms exacts) :
   - `Anthropic` (type *Anthropic*) : clé d'API Claude (console.anthropic.com → API keys) ;
   - `KToon SMTP` (type *SMTP*) : le même serveur d'envoi que KToon (variables `SMTP_*` du backend).
4. **Activer le workflow** : `"active": true` dans le JSON, PR, merge (le pipeline l'active).
5. **Tester sans rien publier** : `POST /v1/admin/content-events/test` (KToon, compte admin) doit renvoyer
   `status: DELIVERED`, et l'exécution n8n se termine sur « Ignoré » (événement de test).
6. **Activer côté KToon** : `/config` → `integrations.events.enabled = true`. Le premier passage fixe
   l'horizon : seul ce qui sera publié ensuite est annoncé.

Sans réseau branché, le circuit fonctionne déjà : rédaction, formulaire, et texte WhatsApp par e-mail.

## Brancher un réseau

Pour chacun : créer le compte, créer le credential n8n au nom indiqué, poser les variables, retirer
`"disabled": true` des nœuds concernés dans le JSON, ajouter le réseau à `WF_SOCIAL_NETWORKS`
(`telegram,facebook,instagram,x`), redémarrer n8n, PR, merge.

| Réseau | Compte | Credential n8n | Variables | Nœuds |
|---|---|---|---|---|
| Telegram | Canal KToon ; bot créé avec @BotFather, ajouté **administrateur** du canal | `Telegram KToon` (*Telegram API*, jeton du bot) | `WF_TELEGRAM_CHAT_ID` (`@canal`) | « Publier sur Telegram » (photo + légende + bouton « Ouvrir sur KToon ») |
| Facebook | Page KToon ; app Meta (developers.facebook.com) ; jeton de Page longue durée avec `pages_manage_posts`, `pages_read_engagement` | `Facebook KToon` (*Facebook Graph API*) | `WF_FACEBOOK_PAGE_ID` | « Publier sur Facebook » (photo + légende) |
| Instagram | Compte **professionnel** lié à la Page ; même app, permissions `instagram_basic`, `instagram_content_publish` | `Facebook KToon` | `WF_INSTAGRAM_ACCOUNT_ID` | « Instagram : préparer le média », « Instagram : publier » |
| X | Compte développeur, app OAuth 2.0 (`tweet.write`, `users.read`, `offline.access`) ; vérifier le quota de l'offre | `X KToon` (*X OAuth2 API*) | — | « Publier sur X » (texte + lien ; l'aperçu vient des balises OG du site) |
| WhatsApp | Chaîne WhatsApp KToon | `KToon SMTP` | — | « WhatsApp : texte à publier » (e-mail, publication manuelle : pas d'API pour les chaînes) |

**Limite connue, Instagram** : l'API n'accepte que des images **JPEG** ; les couvertures KToon sont en
`.webp`. Avant d'activer Instagram, prévoir une version JPEG (conversion dans n8n par le nœud *Edit
Image*, ou image OG en JPEG servie par KToon). Facebook et Telegram acceptent l'URL actuelle ; à vérifier
au premier envoi réel.

## Vérifié (2026-12-17, n8n 2.49.9 en local)

Événement signé au format exact du backend → 202 ; requête envoyée à l'API Claude (serveur factice) :
`claude-opus-5-5`, réflexion adaptative, effort `low`, sans `temperature` ; posts contrôlés (lien ajouté,
lien retiré d'Instagram, X recoupé à 263 caractères comptés) ; e-mail de validation reçu (Mailpit) ;
formulaire rempli dans Chromium (Publier, Telegram + WhatsApp, texte modifié) ; envoi Telegram (serveur
factice) : photo, légende telle que corrigée (`&` et `<` intacts), bouton vers l'œuvre ; e-mail WhatsApp
envoyé. Écartés sans appel à Claude : doublon, `test`, 18+, signature fausse (401).
**Pas encore vérifié** : vraie clé Claude, vrais comptes de réseaux, envoi depuis le backend en production.
