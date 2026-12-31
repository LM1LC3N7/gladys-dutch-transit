# Dutch Transit

Les **prochains passages de bus, de tramways, de métros et de ferries** en
temps réel près de chez vous aux Pays-Bas, dans Gladys. Les trains ne sont pas
couverts.

Intégration non officielle : elle ne représente aucun transporteur, et n’est ni
affiliée ni approuvée par aucun d’eux. Elle ne porte aucun logo, et ses noms
n’utilisent aucune marque (les appareils commencent par **NL –**).

Elle a été testée sur les données ouvertes réelles, jamais dans une vraie
maison : dites-nous sur le forum Gladys comment elle se comporte chez vous.

## Démarrer en 3 étapes

Aucune connaissance technique n’est nécessaire, ni aucun compte : il n’y a
**rien à créer, aucune clé**.

1. **Vérifiez l’adresse de votre maison dans Gladys** : _Paramètres →
   Maisons_. La maison doit avoir une position sur la carte. L’intégration
   s’en sert pour trouver les arrêts près de chez vous.
2. **Installez l’intégration** depuis le catalogue des intégrations, et
   acceptez l’accès à la position de la maison. Ouvrez sa page de configuration
   et cliquez sur **Enregistrer**, sans rien remplir.
3. Ouvrez l’onglet **Découverte** de l’intégration. Les 3 arrêts les plus
   proches de chez vous (à moins de 600 m) y sont proposés, avec leur nom et la
   direction de leurs lignes, ex. « NL – Amsterdam, Dam (4 → Station RAI, 24 →
   VUmc) ». Cliquez sur **Ajouter** sur chacun de ceux que vous voulez.

C’est tout. Vous avez maintenant les **prochains passages** à chaque arrêt.

Le message en haut de la page de configuration indique quoi faire ensuite.
Par exemple : « Prêt : 3 arrêts à ajouter. Ouvrez l’onglet « Découverte »… ».

Vous pouvez renommer les appareils librement dans Gladys.

### Afficher les passages sur le tableau de bord

1. Ouvrez le tableau de bord, puis cliquez sur **Modifier**.
2. Ajoutez un widget et choisissez **Passages aux Pays-Bas**.
3. Choisissez l’arrêt, puis enregistrez.

Les passages suivis en temps réel sont en vert. Les horaires prévus portent un
**~** et sont en gris : « ~12 min » veut dire « prévu dans 12 minutes ».

## D’où viennent les passages

- **Temps réel** : le flux national ouvert (`gtfs.ovapi.nl`, sans clé). Un seul
  fichier couvre tout le pays ; il est lu toutes les 2 minutes par défaut pour
  tous vos arrêts à la fois. Son éditeur demande de ne pas le lire plus d’une
  fois par minute : c’est aussi l’intervalle le plus court possible. Les
  minutes affichées, elles, avancent chaque minute.
- **Horaires** : le flux ne nomme que les courses qui s’écartent de l’horaire :
  en retard, en avance, supprimées, ou qui ne desservent pas votre arrêt. Les
  horaires de vos arrêts viennent de Transitous, un service communautaire
  gratuit, interrogé toutes les demi-heures. Les retards et les suppressions du
  flux leur sont appliqués.
- **Le « ~ »** : un passage que le flux ne nomme pas. Le véhicule est à l’heure,
  n’est pas encore parti de son terminus, ou n’est pas suivi : rien ne permet
  de distinguer les trois.
- **Un « ~ » peut cacher un retard** : une fois suivi, un tel véhicule peut se
  révéler en retard de 10 minutes, ou davantage. Ne comptez pas sur un « ~ »
  sans marge, et voyez **Scènes** plus bas.
- **Les courses ajoutées ne sont pas affichées** : une course que seul le flux
  temps réel connaît (ajoutée dans la journée, ou absente des horaires) n’a ni
  ligne ni direction à afficher. Un véhicule que l’intégration n’a pas annoncé
  peut donc passer.
- **« (liste incomplète) »** : un arrêt peut être découpé en plusieurs parties
  dans les données. Quand l’une d’elles ne peut pas être lue, ou n’est plus
  trouvée sous le numéro que cette version connaît, les passages des autres sont
  affichés avec cette mention, et un autre véhicule peut passer avant. S’il ne
  reste alors rien à afficher, l’arrêt compte comme non lu, jamais comme « aucun
  passage ». Une partie ajoutée à un arrêt après la création de cette version
  n’est pas connue : ses passages manquent sans cette mention.
- **Deux quais à 2 m ou moins l’un de l’autre**, quand ils changent de numéro
  ensemble dans les données, peuvent afficher chacun des passages de l’autre, sans
  mention, jusqu’à ce qu’une mise à jour de l’intégration apporte la nouvelle liste
  des arrêts (vu pour une seule paire de quais en 6 jours).

Quand un serveur est surchargé (HTTP 429, 5xx), ne publie plus le flux (HTTP
404, 410) ou ne répond pas, l’intégration le laisse tranquille une minute, puis
2, 4… jusqu’à 6 heures, ou plus longtemps s’il le demande (`Retry-After`,
plafonné à 6 heures). Cette pause survit à un redémarrage de l’intégration. Une
lecture en échec ne change rien sur les appareils. Après environ 3 minutes
d’échecs (au moins 3 lectures en échec d’affilée), ils affichent 999, une ligne
vide et « Pas de données pour l’instant » dans le résumé, et l’état de
l’intégration dit pourquoi, jusqu’à la prochaine bonne lecture. Un flux daté de
plus de 10 minutes est traité de la même façon. Quand seuls les horaires ne
peuvent pas être lus, les derniers servent encore tant qu’ils couvrent la suite,
6 heures au plus. Ils contiennent 100 passages : à un arrêt très fréquenté, cela
fait environ 4 heures.

## Surveiller d’autres arrêts (travail, école…)

Pour un arrêt loin de chez vous :

1. En bas de la page de configuration, cliquez sur **Chercher un arrêt**. Tapez
   la commune puis l’arrêt, ex. « Amsterdam, Dam ».
2. La réponse liste les arrêts avec leur numéro et la direction de leurs
   lignes, ex. `30005050 — Amsterdam, Dam (4 → Station RAI, 24 → VUmc)`.
3. Copiez le numéro (`30005050`) dans **Arrêts**, enregistrez, puis ajoutez
   l’arrêt dans l’onglet **Découverte**.

Le code est le numéro national de l’arrêt, à 8 chiffres (écrit
`NL:Q:30005050` dans les données ouvertes). Chaque côté de la rue et chaque
quai a son propre numéro : choisissez celui où vous montez.

### Aller plus loin

Le champ **Arrêts** accepte plusieurs codes séparés par des virgules, un filtre
de lignes après `@` et un nom après `:`.

| Saisie                       | Signification                            |
| ---------------------------- | ---------------------------------------- |
| `30005050`                   | toutes les lignes passant à cet arrêt    |
| `30005050@24`                | la ligne 24 seulement                    |
| `30005050@4\|24`             | les lignes 4 et 24                       |
| `30005050@24:Tram du boulot` | la ligne 24, affichée « Tram du boulot » |

Les lignes sont nommées par leur numéro, comme sur les panneaux : `4`, `24`,
`300`.

Un filtre cherche parmi les 100 prochains passages de l’arrêt. À un arrêt très
fréquenté, une ligne rare peut donc n’apparaître qu’une heure ou deux avant son
passage.

## Ce que contient chaque appareil

- **Prochain passage**, **Passage 2**… : les minutes d’attente. 999 veut dire
  qu’aucun passage n’arrive, ou pas de données pour l’instant.
- **Ligne du prochain passage**… : la ligne (« 4 », « 24 »).
- **Prochains passages** : un résumé, ex. `24 3 min · 24 11 min · 4 ~14 min`.

Sur l’appareil, seul le résumé porte le **~** : les minutes seules ne disent pas
si l’heure est suivie ou seulement prévue.

Les courses supprimées et celles qui ne desservent pas votre arrêt sont
écartées.

## Scènes

**Déclencheur – Passage imminent** : un passage descend sous 1, 2, 3, 5, 10 ou
15 minutes. Exemple : « quand le 24 est à 5 minutes, allumer l’entrée ».

- **Passages pris en compte** : « Suivis en direct seulement », le réglage de
  départ, ne lance la scène que pour un véhicule suivi. Certains véhicules ne
  sont jamais suivis, ou seulement une fois partis : près d’un terminus, ou sur
  une ligne non suivie, la scène peut ne pas partir. Le 30 décembre 2026, 17
  passages sur 73 portaient encore un **~** pendant leurs 5 dernières minutes.
- « Aussi les passages prévus, non suivis » compte aussi les heures marquées
  **~** : la scène peut alors partir pour un bus qui passera 10 minutes plus
  tard, ou davantage. Une course déjà vue en direct ne compte plus que par son
  heure suivie.
- Une course ne lance qu’une fois la scène pour un même nombre de minutes, même
  si son retard change, ou si elle est d’abord prévue puis suivie (un redémarrage
  de l’intégration, ou un changement de sa configuration, l’oublie). Si Gladys
  refuse l’événement, il est renvoyé une seule fois, à la lecture suivante, s’il
  est encore vrai : pas pour un véhicule parti, de nouveau plus loin, ou déjà
  passé sous un nombre de minutes plus petit.
- La scène reçoit l’arrêt, la ligne, les minutes, **Suivi en direct** (oui/non)
  et **Suivi ou prévu** (en toutes lettres).

**Action – Lire les prochains passages** : ex. un message chaque matin « Votre
24 passe dans {{minutes}} minutes ({{timing}}) ». Elle donne aussi le premier
passage quand il est seulement prévu : **Suivi en direct** et **Suivi ou prévu**
le disent, **Suivant suivi en direct** le dit pour le suivant.

## Dépannage

| Message ou symptôme                                                        | Que faire                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| « indiquez l’adresse de votre maison »                                     | _Paramètres → Maisons_ : placez la maison sur la carte, puis enregistrez de nouveau la configuration de l’intégration.                                                                                                                                                                                                 |
| « Gladys n’a pas partagé la position de votre maison »                     | Réinstallez l’intégration en acceptant l’accès à la position, ou tapez des codes d’arrêt.                                                                                                                                                                                                                              |
| Rien dans l’onglet Découverte                                              | Lisez le message de la page de configuration. Aucun arrêt à moins de 600 m de la maison ? Utilisez **Chercher un arrêt**.                                                                                                                                                                                              |
| « L’arrêt … n’est pas dans la liste nationale des arrêts »                 | Vérifiez le numéro avec **Chercher un arrêt**. Un tout nouvel arrêt arrive avec la version suivante de l’intégration.                                                                                                                                                                                                  |
| « gtfs.ovapi.nl a mal répondu ces derniers temps : prochain essai dans … » | Rien à faire : l’intégration réessaie seule à ce moment-là. Se voit pendant une minute environ quand l’intégration vient d’être redémarrée.                                                                                                                                                                            |
| « Les horaires (Transitous) ne répondent pas pour l’instant »              | Rien à faire : l’intégration réessaie seule.                                                                                                                                                                                                                                                                           |
| Un arrêt reste à 999                                                       | Aucun passage à venir (la nuit), un filtre de lignes qui ne correspond à aucune ligne de l’arrêt, ou une ligne rare absente des 100 prochains passages de l’arrêt.                                                                                                                                                     |
| Tous les passages portent un « ~ »                                         | Rien n’est en retard, les véhicules ne sont pas encore suivis, ou les horaires et le flux temps réel ne correspondent plus (ligne suivante).                                                                                                                                                                           |
| « ne nomme presque aucun des derniers passages de vos arrêts »             | Les derniers passages n’étaient pas dans le flux temps réel : les retards et les suppressions sont inconnus. Ces lignes ne sont peut-être pas suivies du tout. Si cela dure à un arrêt qui avait du temps réel, cherchez une mise à jour de l’intégration.                                                             |
| « ne disent pas les prochains passages de cet arrêt pour l’instant »       | Les horaires n’ont été lus qu’en partie, ou s’arrêtent trop tôt pour être sûr : les passages sont inconnus. L’intégration réessaie seule. Si cela dure, l’arrêt n’a sans doute aucun service prévu, et son numéro dans les données a changé : cherchez une mise à jour de l’intégration, ou choisissez un autre arrêt. |
| « (liste incomplète) » qui dure                                            | Une partie de l’arrêt a changé de numéro dans les données et n’a pas été retrouvée : des passages peuvent manquer. Cherchez une mise à jour de l’intégration.                                                                                                                                                          |
| La scène « Passage imminent » ne part pas                                  | Le véhicule n’était pas suivi en direct (**~**) : voyez **Passages pris en compte**.                                                                                                                                                                                                                                   |

## Vie privée, données et licences

- La position de votre maison est seulement comparée à la liste d’arrêts livrée
  avec l’intégration : elle n’est envoyée nulle part. Les arrêts que vous
  surveillez, et ceux trouvés près de chez vous, sont demandés à Transitous
  (leur numéro ou leur position) : ce service peut donc en déduire le quartier.
- Liste des arrêts et temps réel : **Stichting OpenGeo (OVapi)**, versés dans le
  domaine public sous [CC0 1.0](https://gtfs.openov.nl/LICENSE.TXT). Les données
  sont fournies « telles quelles », sans garantie.
- Horaires : [Transitous](https://transitous.org/sources/), à partir des mêmes
  données ouvertes et d’OpenStreetMap,
  [© les contributeurs d’OpenStreetMap](https://www.openstreetmap.org/copyright)
  (ODbL).
- Les noms et les logos des transporteurs sont ou peuvent être des marques de
  leurs propriétaires. Cette intégration est non officielle et n’utilise aucun
  logo.
- Code de l’intégration : licence Apache 2.0.
