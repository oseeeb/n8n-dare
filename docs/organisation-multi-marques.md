# Organisation multi-marques : domaines, comptes des plateformes, workflows

Décidé le 2026-12-28. La société (domaine **osee.dev**) développe et exploite plusieurs applications, chacune avec
sa marque et son domaine de production ; le développement se fait sous `*.osee.dev`. Ce document fixe qui possède
quoi, pour que chaque nouvelle marque s'ajoute sans refaire l'existant.

## Deux rôles

| Rôle | Domaine | Porte |
|---|---|---|
| **Société (opératrice)** | `osee.dev` | Comptes développeur (Meta, TikTok, X), portefeuille d'entreprise Meta, outils internes : `n8n.osee.dev` (webhooks des plateformes, retours OAuth), site et page de confidentialité de l'outil `web.osee.dev/privacy/` (dépôt `Dare-Solutions/resume`), e-mail `dev@osee.dev` |
| **Marque (application)** | domaine de production propre | Site public, liens des posts (avec UTM), images de partage, conditions d'utilisation et confidentialité de la marque, comptes sociaux de la marque, e-mail de la marque |
| **Développement** | `*.osee.dev` (ex. `ktoon.osee.dev`) | Versions de développement des applications ; elles envoient leurs événements à des workflows ou une instance n8n de test |

Règle : l'outil d'automatisation est déclaré **sur le domaine de la société**. Une marque n'a besoin d'une application
de plateforme à son nom que si elle propose à ses utilisateurs une connexion « avec Facebook / TikTok / X » sur
son propre site ; ce serait une application distincte, sur le domaine de la marque.

## Comptes des plateformes

| Plateforme | Au niveau de la société | Par marque |
|---|---|---|
| **Meta** | Portefeuille d'entreprise vérifié (documents de la société, domaine osee.dev). Une application « Osee Automation » (type Business) + une application de test liée pour le développement. Un utilisateur système (jeton sans expiration) pour n8n. | Page Facebook, compte Instagram professionnel, compte publicitaire (facturation et rapports séparés), domaine vérifié dans le portefeuille (DNS), accès de l'utilisateur système à ces actifs |
| **TikTok** | Compte développeur, une application (Content Posting API ; Marketing API dans une application Business distincte). Mode sandbox pour le développement. | Compte TikTok de la marque, qui autorise l'application ; vidéos envoyées par téléversement (pas par URL, sinon chaque domaine de médias doit être vérifié) |
| **X** | Un projet développeur, une application OAuth 2.0 ; quota d'appels **partagé** entre les marques | Compte X de la marque, qui autorise l'application |
| **Telegram** | — | Un bot par marque (visible dans les groupes), canal d'annonces et groupe communautaire |

## Workflows n8n multi-marques (à construire)

1. **Registre des marques** dans ce dépôt, `brands/<marque>.json`, sans secret : domaine, réseaux actifs, identifiants
   (Page, compte Instagram, canal Telegram, compte publicitaire), adresse du validateur, ligne éditoriale (ton,
   public, hashtags propres). Les prompts de Claude se construisent à partir de cette fiche.
2. **Credentials nommés « Réseau Marque »** : `Facebook KToon`, `Telegram KToon`, `Telegram <Marque>`… Le workflow
   choisit le credential d'après la marque de l'événement.
3. **Un point d'entrée par marque** : `/webhook/<marque>/content`, chacun avec son secret de signature
   (`WF_<MARQUE>_EVENTS_SECRET`) : une application compromise ne peut pas publier au nom d'une autre.
4. **Contrat d'événements commun** pour les nouvelles applications : celui du module `webhooks` de KToon (corps
   JSON, signature `sha256=hex(HMAC-SHA256(secret, timestamp + "." + corps))`), avec des en-têtes génériques
   `X-Osee-Event-Id/-Type/-Attempt/-Timestamp/-Signature`. KToon garde ses en-têtes `X-KToon-*`.
5. **Développement / production** : les événements venant de `*.osee.dev` ne publient que sur des comptes de test.

## Ordre de mise en place

Société d'abord (une fois) : domaine et e-mail osee.dev, page de confidentialité de l'outil, vérification
d'entreprise Meta, comptes développeur, demandes de revue (Meta) et d'audit (TikTok), dont les délais se comptent
en semaines. Chaque marque ensuite, à son lancement : domaine, pages légales, comptes sociaux, actifs ajoutés au
portefeuille, fiche `brands/<marque>.json`, credentials. Ajouter une marque ne demande pas de nouvelle revue
d'application tant que les permissions restent les mêmes.
