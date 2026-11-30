<p align="center">
  <img src="tv-app/largeIcon.png" width="110" alt="">
</p>

<h1 align="center">VidéoBox</h1>

<p align="center">
  <b>Ta vidéothèque personnelle, façon plateforme de streaming, sur une TV LG webOS.</b><br>
  Un petit serveur sur ton Mac, une appli sur la TV, et tes films et séries rangés avec affiches, reprise de lecture et « Passer le générique ».
</p>

<p align="center">
  Node.js sans dépendance · ffmpeg · webOS 3 et plus · navigateur · accès hors de la maison en HTTPS
</p>

---

## Sommaire

- [Ce que ça fait](#ce-que-ça-fait)
- [Comment ça marche](#comment-ça-marche)
- [Application Mac](#application-mac)
- [Installation](#installation)
- [Utilisation](#utilisation)
- [La bibliothèque](#la-bibliothèque)
- [La lecture](#la-lecture)
- [Accès depuis l'extérieur](#accès-depuis-lextérieur)
- [Administration](#administration)
- [Données et confidentialité](#données-et-confidentialité)
- [Référence technique](#référence-technique)
- [Dépannage](#dépannage)
- [Limites](#limites)
- [Crédits](#crédits)

---

## Ce que ça fait

| | |
|---|---|
| 🎬 **Accueil par catégories** | Continuer à regarder, Ajouts récents, Animes, Séries, genres, sagas, studios… |
| 🖼️ **Visuels automatiques** | Affiches et images larges trouvées en ligne, ou extraites de la vidéo |
| 📺 **Séries** | Saisons, liste des épisodes, enchaînement automatique, reprise là où tu t'étais arrêté |
| ⏭️ **Passer le générique** | Génériques de début et de fin détectés en comparant le son des épisodes |
| 🔄 **Tous les formats** | Ce que la TV ne sait pas lire est converti à la volée par ffmpeg |
| 🗣️ **Langues et sous-titres** | Choix pendant la lecture, mémorisé pour les vidéos suivantes |
| 🔍 **Recherche** | Clavier à l'écran, résultats à chaque lettre, y compris par titre d'épisode |
| 🌍 **Hors de la maison** | Accès HTTPS protégé par un code, qualité adaptée à la connexion |
| 💻 **Dans un navigateur** | La même appli sur un ordinateur, une tablette ou un téléphone |
| 🔔 **Petits sons** | Sons d'interface discrets, désactivables |

---

## Comment ça marche

```
   ┌──────────────── Mac ────────────────┐
   │                                      │
   │  Dossiers de vidéos (disques)        │
   │          │                           │
   │          ▼                           │
   │  Serveur VidéoBox (Node, port 8765)  │──── Administration : http://localhost:8765/admin
   │   · catalogue, visuels, génériques   │
   │   · conversion à la volée (ffmpeg)   │
   │          │                           │
   │  Caddy (HTTPS, facultatif, port 443) │
   └──────────┬───────────────┬───────────┘
              │ réseau local  │ Internet (box : port 443 → Mac)
              ▼               ▼
        TV LG webOS     TV, téléphone ou ordinateur ailleurs
        navigateurs      (invitation)
```

- Le **serveur** tourne sur l'ordinateur qui contient les vidéos. Il ne lit que les dossiers que tu lui as donnés.
- L'**appli TV** (`tv-app/`) s'installe sur la TV. Elle est aussi servie aux navigateurs à l'adresse `/tv/`.
- Rien n'est écrit dans tes dossiers de vidéos. Les visuels et les analyses sont rangés dans `visuels/`, dans le dossier du projet.

---

## Application Mac

La façon la plus simple de faire tourner VidéoBox : une petite application Mac native (Swift) qui vit dans la **barre des menus**, sans terminal ni Homebrew. Tout est fourni dedans : Node (officiel), ffmpeg, ffprobe, Caddy, les outils webOS et le paquet de l'appli TV. Environ 230 Mo installée, 100 Mo en image disque.

**Le menu de l'icône** (petite boîte en haut de l'écran) :

| Entrée | Rôle |
|---|---|
| VidéoBox — En marche · N vidéos | État du serveur |
| Administration… | Ouvre l'administration dans une fenêtre |
| Ouvrir VidéoBox dans le navigateur | L'appli, version navigateur |
| Adresse pour la TV | Copie l'adresse à saisir sur la TV |
| Installer l'appli sur la TV… | Installe ou met à jour l'appli sur la TV, en un clic |
| Redémarrer le serveur · Journal du serveur | En cas de souci |
| Dossier des réglages et visuels | Ouvre `~/Library/Application Support/VidéoBox/` |
| Ouvrir au démarrage du Mac | Lance VidéoBox à l'ouverture de session |

**Installer sur la TV** : saisis l'adresse IP de la TV et, la première fois seulement, la passphrase affichée par l'appli Developer Mode, puis clique sur **Installer**. L'association est partagée avec les outils en ligne de commande (`~/.webos`, `~/.ssh/tv_webos`).

**Réglages et visuels** de l'application sont rangés dans `~/Library/Application Support/VidéoBox/` (et non dans le dossier du projet). Ne lance pas `npm start` en même temps : les deux serveurs utiliseraient le même port, et l'application le signale dans son menu.

### Construire l'application

Sur un Mac Apple Silicon avec les outils de développement d'Apple (`xcode-select --install`, pour compiler le Swift), Homebrew, ffmpeg, Caddy et Google Chrome (pour dessiner les icônes) :

```sh
brew install ffmpeg caddy
npm run app
```

Résultat : `desktop/dist/VideoBox.app` (à glisser dans Applications ; affichée « VidéoBox ») et `desktop/dist/VidéoBox.dmg`. ffmpeg et ses bibliothèques sont copiés depuis Homebrew et rendus autonomes ; Node est téléchargé sur nodejs.org (empreinte SHA-256 vérifiée) ; l'application est signée localement (« ad hoc »). Sur un autre Mac, le premier lancement demande un clic droit › **Ouvrir**, l'application n'étant pas notariée par Apple.

---

## Installation

### 1. Prérequis

- **macOS** (le serveur fonctionne ailleurs, mais l'encodage matériel, les chemins `/Volumes` et les commandes ci-dessous visent le Mac)
- **Node.js 18 ou plus**
- **ffmpeg** (avec `ffprobe`), pour analyser et convertir les vidéos :
  ```sh
  brew install ffmpeg
  ```
- **Caddy**, seulement pour l'accès depuis l'extérieur :
  ```sh
  brew install caddy
  ```

### 2. Lancer le serveur

```sh
git clone <ce dépôt> videobox
cd videobox
npm install        # outils webOS, utiles seulement pour installer l'appli sur la TV
npm start
```

Ouvre ensuite **http://localhost:8765/admin** sur le Mac, clique sur **Ajouter un dossier**, navigue jusqu'à tes films ou séries, puis clique sur **Ajouter ce dossier**. Les visuels arrivent en arrière-plan au fil des minutes.

> Le Mac doit rester allumé, sans mise en veille, pendant le visionnage.

### 3. Installer l'appli sur la TV

**Une seule fois** : installe l'application **Developer Mode** depuis le magasin LG, connecte-toi, active *Dev Mode Status* et *Key Server*, puis déclare la TV (remplace `IP_DE_LA_TV`) :

```sh
npx ares-setup-device --add tv -i "{'host':'IP_DE_LA_TV','port':'9922','username':'prisoner'}"
npx ares-novacom --device tv --getkey     # demande la passphrase affichée par Developer Mode
```

**À chaque nouvelle version** :

```sh
npm run package      # construit dist/com.local.videotheque_1.0.0_all.ipk
npm run tv:install   # l'envoie sur la TV (remplace l'ancienne version)
npm run tv:launch    # facultatif : lance l'appli
```

Au premier lancement, saisis l'adresse affichée dans l'administration (onglet *Bibliothèque*), par exemple `192.168.1.20`. Le port 8765 est ajouté tout seul.

> Developer Mode expire au bout de 50 heures : ouvre l'appli Developer Mode et clique sur *Extend* de temps en temps, sinon les applis installées sont désactivées.

---

## Utilisation

### Télécommande

| Touche | Dans les menus | Pendant la lecture |
|---|---|---|
| ◀ ▶ ▲ ▼ | Se déplacer | ◀ ▶ : reculer ou avancer de 30 s · ▲ ▼ : menu langue et sous-titres |
| **OK** | Ouvrir, lancer | Pause / lecture, ou **Passer le générique** quand le bouton est affiché |
| **Retour** | Écran précédent | Quitter la lecture (la position est gardée) |
| ▶ ⏸ ⏪ ⏩ | — | Lecture, pause, recul, avance |

La **Magic Remote** (pointeur) fonctionne aussi : survol et clic sur les cartes, les épisodes et les boutons.

### Boutons de l'accueil

- **Rechercher** : clavier à l'écran. Les résultats s'affichent à chaque lettre, sans tenir compte des accents ni des majuscules. ▶ depuis la dernière colonne du clavier passe aux résultats. Un clavier branché à la TV fonctionne aussi.
- **YouTube** : ouvre l'appli [YouTube AdFree (youtube-webos)](https://github.com/webosbrew/youtube-webos), à installer à part :
  ```sh
  npx ares-install --device tv youtube.leanback.v4_0.5.3_all.ipk
  ```
- **Actualiser** : recharge le catalogue.
- **Bibliothèques** : la liste des VidéoBox ajoutées sur cet appareil (la tienne, celles des invitations reçues), le choix de l'affichage, l'ajout d'une bibliothèque (adresse et code, ou lien d'invitation collé).
- **Nom de la bibliothèque ▸** (affichage « une à la fois ») : passe à la bibliothèque suivante.
- **Sons : oui / non** : active ou coupe les sons de l'interface (mémorisé).

### Plusieurs bibliothèques

L'appli peut afficher plusieurs VidéoBox : la tienne et celles qu'on t'a partagées (chacune avec son code d'invitation). Pas besoin d'avoir soi-même un serveur : l'appli seule suffit pour regarder les bibliothèques des autres.

| Affichage | Effet |
|---|---|
| **Tout ensemble** | Un seul accueil : les rangées de même nom sont réunies, « Ajouts récents » mélange les nouveautés de tout le monde. Un même film présent chez plusieurs personnes n'a qu'une carte (celle de la bibliothèque placée le plus haut). Les vidéos des autres portent une étiquette (« Chez Paul »). |
| **Une à la fois** | L'accueil montre une seule bibliothèque ; le bouton à son nom, en haut, passe à la suivante. |

- Une bibliothèque injoignable, ou dont le code a changé, est signalée en haut de l'accueil sans bloquer les autres ; « Code / adresse » dans l'écran Bibliothèques permet de saisir le nouveau code.
- La progression de lecture (« Continuer à regarder ») est gardée par bibliothèque.
- Les bibliothèques sont enregistrées sur chaque appareil (TV, navigateur) : rien n'est envoyé aux serveurs.

### Dans un navigateur

L'appli s'ouvre aussi dans un navigateur : `http://localhost:8765/tv/` sur le Mac, ou `http://ADRESSE_DU_MAC:8765/tv/` depuis un autre appareil du réseau. Clavier : flèches, Entrée (OK), Échap (Retour). La page s'adapte à la taille de la fenêtre.

Les navigateurs lisent bien moins de formats que la TV : seuls les MP4 en H.264 avec son AAC ou MP3 sont lus tels quels. Le reste est envoyé en MP4 fragmenté : image recopiée si elle est en H.264, sinon convertie en H.264 1080p (HDR converti en SDR), son converti en AAC.

---

## La bibliothèque

### Organisation de l'accueil

Hormis les deux premières rangées, chaque vidéo n'apparaît qu'une fois :

1. **Continuer à regarder** : l'épisode en cours, ou le suivant
2. **Ajouts récents** : d'après la date des fichiers
3. **Animes** : séries d'animation japonaise
4. **Films d'animation**
5. **Séries** : les autres séries
6. **Une rangée par genre** pour les autres films (Action & aventure, Comédies, Drames, Science-fiction & fantastique…), la plus fournie d'abord
7. **Collections** : une carte par saga, qui ouvre ses films dans l'ordre de sortie
8. **Studios** : une carte par studio (logo issu de Wikidata, ou son nom)
9. **Autres vidéos** : ce qui n'a pas été reconnu en ligne

Une collection ou un studio n'apparaît que s'il contient au moins deux vidéos. Les genres, sagas, studios et titres officiels en français sont trouvés en ligne avec les visuels. La recherche trouve aussi l'ancien nom du fichier.

### Séries

Une série apparaît comme une seule carte. Elle ouvre une page avec les saisons (◀ ▶) et la liste des épisodes. La lecture enchaîne sur l'épisode suivant.

Un dossier est reconnu comme une série :
- s'il contient des sous-dossiers de saison : `Saison 1`, `Season 02`, `S3`, `Specials`… (les autres sous-dossiers, comme `Bonus`, forment un groupe à part) ;
- ou si ses vidéos sont numérotées : `S01E02`, `1x02`, `Episode 12`, `001 …`, `Ma Serie - 012`.

Dans un dossier mélangé, les fichiers `NomSerie.S01E02…` d'une même série sont regroupés. Les séries de même nom réparties dans plusieurs dossiers sont réunies en une seule carte.

Exemple d'organisation qui fonctionne bien :

```
Films/
├── Mon Film (2021).mkv
├── Autre Film (2015).mp4
└── Autre Film (2015).srt
Séries/
└── Ma Série/
    ├── poster.jpg              ← visuel imposé (facultatif)
    ├── Saison 1/
    │   ├── Ma.Serie.S01E01.mkv
    │   └── Ma.Serie.S01E02.mkv
    └── Saison 2/
        └── …
```

### Doublons

Un même film présent en plusieurs fichiers (autre qualité, copie dans un autre dossier) n'a qu'une carte : la version la plus lourde, en général la meilleure. Deux fichiers sont considérés comme le même film :
- s'ils ont le même titre officiel trouvé en ligne et la même année dans leur nom (sans année : le même titre) ;
- ou le même titre de fichier une fois nettoyé et la même année (`Mon.Film.2021.2160p.mkv` et `Mon Film (2021).mp4`). Sans année, il faut la même taille exacte (une copie).

Des numéros différents (CD1 / CD2) ne sont jamais fusionnés. Les fichiers masqués sont listés dans le terminal (« Doublons masqués »). Dans une série, seuls les épisodes de même nom de fichier sont réunis.

### Visuels

Chaque film ou série reçoit une **affiche** (verticale, pour les cartes) et une **image large** (pour le haut de l'accueil et le fond des pages), créées en arrière-plan :

| Contenu | Source |
|---|---|
| Animes (séries et films) | [AniList](https://anilist.co), sans clé ni inscription |
| Autres séries | [TVmaze](https://www.tvmaze.com) |
| Films | Article Wikipédia du film (retenu seulement si c'est bien un film de la même année) |
| Épisodes, ou rien trouvé | Image extraite de la vidéo par ffmpeg, à 20 % de sa durée |
| Clé [TMDB](https://www.themoviedb.org/settings/api) (facultative, gratuite) | Passe avant les autres : meilleures images larges et titres français |

- **Imposer un visuel** : place une image à côté de la vidéo, `MonFilm.jpg` pour `MonFilm.mkv`, ou `poster.jpg` pour tout le dossier (`.jpg`, `.jpeg`, `.png`, `.webp`). Pour un épisode, seule l'image à son nom compte.
- **Corriger un mauvais visuel** : supprime son fichier dans `visuels/`. Il sera recréé, ou remplacé par ton image.
- Une recherche sans résultat est retentée après 7 jours.
- **Vidéo supprimée** : sa fiche et ses images sont effacées après 7 jours, ou tout de suite avec **Actualiser** dans l'administration (liste affichée avant confirmation).
- **Disque débranché** : ses fiches sont gardées, et une prise barrée le signale dans l'administration et sur l'accueil de la TV.

---

## La lecture

### Formats

Le serveur analyse chaque vidéo avec `ffprobe`. La TV lit directement les fichiers qu'elle sait décoder. Les autres sont convertis à la volée par `ffmpeg` : AVI, XviD/DivX, H.264 10 bits, son DTS, TrueHD, FLAC, Opus…

- Seule la piste en cause est convertie. Pour un MKV H.264 avec du son DTS, l'image est recopiée telle quelle et seul le son passe en AAC.
- Si la TV refuse quand même un fichier, l'appli le fait convertir, puis réencoder entièrement en H.264 + AAC (encodeur matériel du Mac).
- Pendant une conversion, ◀ ▶ relancent ffmpeg au nouveau point : une ou deux secondes de chargement.
- La TV et un navigateur peuvent regarder en même temps, avec une conversion par appareil.

### Langues et sous-titres

Pendant la lecture, ▲ ou ▼ ouvre le menu : langue à gauche, sous-titres à droite. Le choix est retenu et repris pour les vidéos suivantes quand c'est possible.

- **Langue** : une piste autre que celle par défaut passe par le Mac (la TV ne sait pas en changer). L'image est recopiée, seule la piste choisie est envoyée.
- **Sous-titres texte** (SRT, ASS, WebVTT) intégrés ou dans un fichier à côté : `MonFilm.srt`, `MonFilm.fr.srt`, `MonFilm.en.forced.srt`. Ils sont affichés par l'appli. La mise en forme ASS (couleurs, positions) n'est pas reproduite.
- **Sous-titres image** (PGS des Blu-ray, DVD) : incrustés dans l'image par le Mac, ce qui impose de la réencoder.

### Passer le générique

Pour chaque saison, le serveur compare le son des épisodes entre eux : le passage commun au début est le générique d'ouverture, celui de la fin le générique de fin. S'il y en a, les chapitres du fichier (« Opening », « Générique »…) sont utilisés directement.

- Pendant ces passages, un bouton **Passer le générique** apparaît en haut à droite. **OK** le déclenche.
- Sur le générique de fin, le bouton lance l'épisode suivant.
- L'analyse tourne en arrière-plan, après l'ajout d'un dossier. Elle se met en pause pendant une lecture, sauf pour la saison regardée, qui passe en priorité. Elle peut aussi être mise en pause dans l'administration.
- Les résultats sont gardés dans `visuels/segments.json` et recalculés seulement si un fichier change.

### Reprise

La position de lecture est enregistrée sur l'appareil (la TV ou le navigateur) : chaque appareil a son propre « Continuer à regarder ».

---

## Accès depuis l'extérieur

Pour regarder ta bibliothèque ailleurs qu'à la maison (chez des amis, en vacances, sur ton téléphone), il faut cinq choses :

1. **Une adresse IPv4 publique** (non partagée) de ton fournisseur d'accès. C'est le cas de la plupart des box fibre ; certaines offres partagent l'adresse (CGNAT), ce qui rend l'accès impossible.
2. **Un nom DynDNS** qui suit l'adresse de la box, par exemple un nom gratuit chez [No-IP](https://www.noip.com) (`monnom.ddns.net`), renseigné dans l'onglet DynDNS de la box.
   > Chez No-IP en offre gratuite, le nom doit être confirmé par e-mail tous les 30 jours.
3. **Une redirection de port** dans la box : **TCP 443 → l'adresse locale du Mac, port 443**. Le port 80 n'est pas nécessaire. Ne redirige **jamais** le port 8765.
4. **Caddy** installé (`brew install caddy`).
5. Dans l'administration, onglet **Partage** :
   - crée une **invitation** par personne (voir ci-dessous) ;
   - saisis le **nom DynDNS** et active le **HTTPS**.

Le serveur lance alors Caddy lui-même, qui obtient et renouvelle seul un certificat [Let's Encrypt](https://letsencrypt.org) et transmet les requêtes au serveur. Caddy s'arrête avec le serveur.

Sur l'appareil distant, ouvre le **lien d'invitation** (`https://monnom.ddns.net/?invitation=…`) dans un navigateur, ou saisis l'adresse `https://monnom.ddns.net` dans l'écran **Serveur** de l'appli TV, puis le code.

### Partage par invitations

Chaque personne à qui tu ouvres ta bibliothèque reçoit sa propre **invitation** :

| Réglage | Effet |
|---|---|
| **Nom** | « Paul », « Maman »… affiché dans l'administration |
| **Dossiers partagés** | Toute la bibliothèque, ou seulement certains dossiers et sous-dossiers. Le reste est invisible : ni titres, ni affiches, ni lecture |
| **Qualité** | 720p (3 Mb/s), 1080p (6 Mb/s) ou « comme à la maison » |
| **Lectures en même temps** | 1 à 5 : au-delà, l'appli affiche « Nombre de lectures simultanées atteint » |

- Le **code** (8 chiffres) n'est affiché qu'une fois, à la création, avec le lien d'invitation et un bouton pour copier un message tout prêt.
- **Nouveau code** : les appareils de cette personne doivent saisir le nouveau code ; les autres invitations ne sont pas touchées.
- **Supprimer** : la personne n'a plus accès ; son appli affiche « Accès retiré ou code changé ».
- **En ce moment** : qui regarde quoi depuis l'extérieur.
- Une ancienne installation avec un code unique est convertie toute seule en invitation « Moi » (toute la bibliothèque) : ses appareils restent connectés.

**Sécurité**

- Toute requête venant d'Internet exige une invitation. Sans invitation, l'accès extérieur est fermé.
- Les codes ne sont jamais stockés en clair (empreinte scrypt salée). Chaque appareil reçoit un jeton rattaché à son invitation.
- Après 5 essais ratés depuis une même adresse en 15 minutes, ou 30 au total en une heure, les tentatives sont refusées.
- L'administration n'est accessible que depuis le Mac lui-même, jamais depuis l'extérieur.

**Qualité** : hors de la maison, la vidéo est convertie pour tenir dans la connexion, selon la qualité de l'invitation.

---

## Administration

`http://localhost:8765/admin`, depuis le Mac uniquement. Quatre onglets :

| Onglet | Contenu |
|---|---|
| **Bibliothèque** | Dossiers ajoutés, nombre de vidéos, disques débranchés ou dossiers illisibles, adresses à saisir sur la TV |
| **Visuels** | Progression, totaux, clé TMDB |
| **Génériques** | Progression de l'analyse, bouton **Pause / Reprendre** |
| **Partage** | Invitations (dossiers, qualité, lectures simultanées), lectures en cours, nom DynDNS et état du HTTPS |

Le serveur ne lit que les dossiers ajoutés et leurs sous-dossiers. Le navigateur de dossiers de l'administration affiche seulement les noms des sous-dossiers du dossier ouvert.

---

## Données et confidentialité

**Ce qui reste sur le Mac**

| Fichier | Contenu |
|---|---|
| `server/config.json` | Dossiers ajoutés, clé TMDB, empreintes des codes d'invitation et jetons, nom DynDNS |
| `server/Caddyfile` | Configuration HTTPS générée (contient le nom DynDNS) |
| `visuels/` | Affiches, images, fiches et analyses des génériques |

Ces trois éléments sont exclus du dépôt Git (`.gitignore`) : **ne les publie pas.**

**Ce qui part sur Internet** : uniquement les **titres nettoyés** des vidéos (par exemple « Mon Film (2021) »), envoyés à TMDB, AniList, TVmaze, Wikipédia et Wikidata pour trouver les visuels. Aucun chemin, aucun nom de fichier brut, aucune information personnelle.

---

## Référence technique

### Structure du projet

```
server/
  server.js            serveur HTTP : catalogue, lecture, conversion, API, administration
  visuals.js           recherche et création des visuels
  segments.js          détection des génériques (file d'attente, priorités, pause)
  segments-worker.js   calcul des empreintes sonores, dans un thread à part
  access.js            invitations (partage), jetons, limites d'essais, qualité à distance
  https.js             lancement et surveillance de Caddy
  admin.html           page d'administration
tv-app/
  index.html, app.js, style.css   appli TV (et version navigateur)
  sounds.js            sons d'interface synthétisés (Web Audio)
  appinfo.json         description de l'appli webOS
  fredoka-600.woff     police du logo
  icon.png, largeIcon.png
desktop/
  VideoBox.swift       application native de la barre des menus : serveur, fenêtres, installation TV
  tv.html              fenêtre « Installer sur la TV »
  scripts/             prepare.js (Node, ffmpeg, caddy, outils webOS, .ipk), icons.js, build.js (.app et .dmg)
tools/
  icon.svg             dessin de l'icône
  make-icons.js        génère les PNG de l'icône (npm run icons)
```

### Scripts npm

| Commande | Rôle |
|---|---|
| `npm start` | Lance le serveur |
| `npm run package` | Construit le paquet `.ipk` de l'appli TV dans `dist/` |
| `npm run tv:install` | Installe le paquet sur la TV déclarée sous le nom `tv` |
| `npm run tv:launch` | Lance l'appli sur la TV |
| `npm run tv:setup` | Gère les TV déclarées (`ares-setup-device`) |
| `npm run app` | Construit l'application Mac (`desktop/dist/`) |
| `npm run icons` | Régénère les icônes à partir de `tools/icon.svg` (nécessite Google Chrome) |

### Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `8765` | Port du serveur |
| `VIDEOTHEQUE_CONFIG` | `server/config.json` | Fichier de réglages |
| `VIDEOTHEQUE_VISUALS` | `visuels/` du projet | Dossier des visuels (si `visualsDir` n'est pas réglé) |
| `VIDEOTHEQUE_VOLUMES` | `/Volumes` | Dossier des disques externes |
| `FFMPEG`, `FFPROBE` | `ffmpeg`, `ffprobe` | Chemins des outils |
| `CADDY` | cherché dans le `PATH` et Homebrew | Chemin de Caddy |

Le dossier des visuels se règle avec `"visualsDir"` dans `server/config.json`.

### Détection des génériques, en bref

Le son de chaque épisode (les 10 premières minutes et la fin) est réduit en mono 8 kHz, puis transformé en empreinte : 33 bandes de fréquence entre 300 et 3000 Hz, une valeur de 32 bits toutes les 0,1 s. Les épisodes d'une saison sont comparés deux à deux pour trouver le plus long passage commun. Le calcul tourne dans un thread séparé pour ne jamais ralentir le serveur.

---

## Dépannage

| Problème | Piste |
|---|---|
| L'appli TV ne trouve pas le serveur | Vérifie que `npm start` tourne, que le Mac n'est pas en veille, et l'adresse dans l'onglet *Bibliothèque* |
| L'appli a disparu de la TV | Developer Mode a expiré : rallonge-le dans l'appli Developer Mode, puis réinstalle avec `npm run tv:install` |
| « ffmpeg introuvable » | `brew install ffmpeg`, puis relance le serveur |
| Une vidéo ne se lance pas | Le terminal du serveur affiche l'erreur ; l'appli tente d'elle-même une conversion complète |
| « Sous-dossier illisible » | Droits d'accès (Réglages Système › Confidentialité › Accès complet au disque pour le Terminal) ou entrée abîmée sur un disque FAT32/exFAT : passe le disque à *S.O.S.* dans Utilitaire de disque |
| Le HTTPS reste en erreur | Vérifie le nom DynDNS (doit pointer vers l'adresse de la box), la redirection du port 443 et que Caddy est installé |
| L'accès extérieur ne marche plus après un mois | Le nom No-IP gratuit n'a pas été confirmé : reconnecte-toi sur No-IP |
| Le son des menus arrive en retard sur la TV | Latence propre au navigateur de la TV (ou d'une barre de son) ; bouton **Sons : non** pour les couper |

---

## Limites

- Sur le réseau local, il n'y a pas de mot de passe : tout appareil de la maison peut voir le catalogue et lire les vidéos des dossiers ajoutés.
- Le Mac doit rester allumé pendant le visionnage.
- La progression est enregistrée par appareil, pas sur le serveur.
- Les TV anciennes (webOS 3, 2016) peuvent refuser certains certificats récents ; l'accès HTTPS est surtout pensé pour les navigateurs et appareils récents.
- Projet personnel, testé sur une LG webOS 3 et un Mac ; d'autres modèles peuvent demander des ajustements.

---

## Crédits

- Police du logo : [Fredoka](https://fonts.google.com/specimen/Fredoka), licence SIL Open Font License 1.1.
- Données et images : [TMDB](https://www.themoviedb.org) (*ce produit utilise l'API TMDB mais n'est ni approuvé ni certifié par TMDB*), [AniList](https://anilist.co), [TVmaze](https://www.tvmaze.com) (CC BY-SA), [Wikipédia](https://fr.wikipedia.org) et [Wikidata](https://www.wikidata.org).
- Outils : [ffmpeg](https://ffmpeg.org), [Caddy](https://caddyserver.com), [webOS CLI](https://webostv.developer.lge.com).
- Lecture YouTube : [youtube-webos](https://github.com/webosbrew/youtube-webos), projet indépendant.
