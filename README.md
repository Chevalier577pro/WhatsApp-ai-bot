# 🤖 Bot WhatsApp IA (NVIDIA)

Un bot WhatsApp **100 % en français**, propulsé par les modèles IA de **NVIDIA** (**Nemotron 3 Ultra** comme IA par défaut, **Nemotron 3 Nano Omni** pour comprendre audio / vidéo / image, **Cosmos3 Nano** pour générer images et vidéos, et tous les autres modèles du catalogue NVIDIA).
Exception : les **appels vocaux** (`.aicall` / `.autoaicall`) sont **gratuits et sans NVIDIA** — IA **Z.ai GLM Flash** (+ secours **Gemini Flash-Lite**), écoute **Groq Whisper** (+ secours **Gemini Transcribe**, puis whisper.cpp hors ligne) et voix **Piper** ; voir « Appels vocaux IA » plus bas.
Il se connecte à **ton propre compte WhatsApp** (comme WhatsApp Web) grâce à un **SESSION_ID** généré en une minute sur le **[site d'appairage public](https://chevalier577pro.github.io/whatsapp-pairing-site)**.

**Chacun héberge son propre bot** (GitHub Actions gratuit, ta propre clé NVIDIA) : ce dépôt ne contient que le bot, pas le site. L'appairage se fait uniquement sur le site ci-dessus.

> 🆕 **Nouveau :**
> - **Notes vocales dans les deux sens** : l'IA **écoute et transcrit** les notes vocales reçues (pour y répondre) et peut **répondre par une vraie note vocale** avec sa voix Piper (`.vocal auto/on/off/test`, `.ecoute on/off`).
> - **Appels programmés** : `.aicall +33612345678 à 18h` (ou « dans 2h », « demain 9h ») → l'IA appelle le contact à l'heure dite.
> - **Commandes vocales pendant un appel** : dis « cherche sur Internet… » pour une recherche, ou « raccroche » pour terminer.
> - **Plage silencieuse / mode nuit** : `.nuit 22h-8h` → plus de réponses aux messages ni d'appels décrochés pendant la plage.

**Sommaire** : [Fonctionnalités](#-fonctionnalités) · [Installation](#-installation-gratuite-en-5-étapes) · [Utilisation](#-utilisation) · [Musique et vidéos](#-musique-et-vidéos--song-et-video)

## ✨ Fonctionnalités

- 🔑 **SESSION_ID** : généré sur le [site d'appairage](https://chevalier577pro.github.io/whatsapp-pairing-site) (code à 8 caractères ou QR code). Le bot se reconnecte tout seul après chaque redémarrage.
- 🤖 **`.ai`** : un assistant IA répond aux messages de la discussion où tu l'actives.
- 🪞 **`.meai`** : l'IA répond **à ta place**, avec ton style (et se tait si tu réponds toi-même).
- 🙋 **`.aai`** : l'IA te répond **aussi à toi** dans une discussion ou un groupe où `.ai` ou `.meai` est actif.
- 🎙️ **Notes vocales (nouveau)** : les **notes vocales reçues** sont transcrites automatiquement (Groq Whisper, sinon Gemini, sinon whisper.cpp hors ligne — `.ecoute off` pour couper) pour que l'IA les comprenne et y réponde. Et l'IA peut **répondre en note vocale** avec sa voix Piper : `.vocal auto` (quand on t'envoie une note vocale), `.vocal on` (toujours, si la réponse est courte), `.vocal test` (exemple) ; sinon texte.
- 📞 **Appels vocaux IA (nouveau)** : de **vrais appels WhatsApp** (pas de lien) ! **`.aicall`** appelle un contact et l'IA lui parle à la voix (elle comprend la conversation, répond instantanément et se tait si on lui coupe la parole) ; **`.aicall +33612345678 à 18h`** programme l'appel ; pendant l'appel, dis **« cherche sur Internet… »** ou **« raccroche »** ; **`.autoaicall`** fait répondre l'IA aux appels entrants d'un contact ; **`.voix`** choisit sa voix (femme, homme, alien, robot, chipmunk, démon…). Tout est **gratuit** (voix Piper + écoute gratuite Groq/Gemini, ou whisper.cpp hors ligne en dernier recours) et **sans NVIDIA pour le téléphone** : le chat reste sur NVIDIA, seuls les appels utilisent Z.ai GLM Flash / Gemini Flash-Lite / Groq Whisper (clés gratuites `ZAI_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`). À la fin de chaque appel, le bot envoie dans « Moi » le résumé **et la transcription complète** (ce que l'interlocuteur a dit + ce que l'IA a répondu), activée par défaut et désactivable avec **`.transcription off`**. Pour la réactivité (« comme ChatGPT »), l'accueil est immédiat, la fin de phrase est détectée en 0,6 s et un **modèle rapide dédié aux appels** répond en ~1 s (modifiable avec **`.modelappel`**, bascule automatique sur Gemini Flash-Lite puis sur le modèle du chat s'il est indisponible).
- 🌙 **Plage silencieuse / mode nuit (nouveau)** : **`.nuit 22h-8h`** (ou `23h30-7h`, `minuit-8h`, `off`) → pendant cette plage, l'IA ne répond plus aux messages et ne décroche plus aux appels entrants (ton téléphone sonne normalement) ; les messages restent en mémoire.
- 💬 **IA privée** : active `.ai` dans ta discussion « Moi » pour discuter avec ton IA.
- 🔎 **Recherche Internet (nouveau, gratuite et sans clé)** : l'IA cherche toute seule sur Internet dès qu'on lui demande une info récente ou précise (actualité, météo, score, prix, horaire, sortie, personne ou lieu peu connu…). Ça marche avec **tous les modèles, NVIDIA compris** (chat et appels vocaux). Le bot fait la recherche (DuckDuckGo, puis Bing, puis Wikipédia), lit les extraits des pages et redonne les résultats au modèle qui rédige la réponse — les balises `<web>…</web>` ne sont jamais envoyées ni lues à voix haute. **`.web on/off`** active ou coupe (activé par défaut, aussi dans le menu n° 22) ; **`.web <question>`** cherche tout de suite et répond avec les sources.
- 🛰️ **IA spécialisées (nouveau)** : l'IA par défaut comprend ta demande, puis choisit qui répond.
  - Question normale → elle répond elle-même, comme d'habitude.
  - Tu envoies une **vidéo / un vocal / une image** et tu demandes de la comprendre → l'IA par défaut rédige le prompt et le confie à l'**IA de compréhension** (Nemotron 3 Nano Omni) : c'est elle qui te répond.
  - Tu demandes de **générer une vidéo ou une image** → l'IA par défaut rédige le prompt (en anglais) et le confie à l'**IA de génération** (Cosmos3 Nano) : c'est elle qui t'envoie le résultat.
- 💭 **Raisonnement en direct (nouveau, activé par défaut)** : pendant que l'IA réfléchit, son raisonnement s'affiche dans un message **modifié en temps réel**, puis **supprimé** dès que la réponse est envoyée. `.pensee off` (ou menu n° 23) pour le couper. Jamais utilisé avec `.meai`.
- 👁️ **L'IA comprend images, vidéos et audios** : envoie le média (avec ou sans légende) puis pose ta question (`.vision` pour régler).
- 📎 **L'IA envoie des fichiers** : demande-lui une page `.html`, un `.txt`, un `.csv`, du code… elle l'envoie en pièce jointe (avec `.ai`, `.aai` et `.ask`, pas avec `.meai`).
- 📎 **L'IA lit tous les fichiers** : PDF, Word, Excel, PowerPoint, `.txt`, `.md`, `.env`, `.json`, code, `.csv`, `.zip`… et **plusieurs fichiers / plusieurs images en même temps** (`.fichiers on/off`).
- 🛠️ **L'IA lance les commandes elle-même** : « tu peux me télécharger cette vidéo ? » → *« Oui, je la télécharge maintenant ! »* puis elle tape `.video` dans son coin et t'envoie le résultat (`.song`, `.video` et toutes tes autres commandes).
- ⏰ **`.program`** et **`.programai`** : le bot demande le message (ou la consigne pour l'IA) puis l'heure, et l'envoie tout seul. Ouvert à tout le monde.
- 🗓️ **L'IA programme elle-même** : « programme-moi demain à 16h pour Valentin (+33…) le message : salut » → c'est programmé et envoyé à la bonne personne, à la bonne heure (messages, demandes à l'IA ou commandes).
- 🌐 **`.ai` par tes contacts** (option `.publicai on`) : dans une discussion où l'IA est coupée, la personne écrit `.ai` et choisit la durée (jusqu'à 1 h).
- ♾️ **Consignes perso sans limite de caractères** (`.prompt`, `.perso`) : `.prompt +texte` ajoute à la suite, ou envoie un fichier `.txt` avec la légende `.prompt`.
- ♾️ **Longueur illimitée par défaut** (`.tokens <n>` pour limiter) ; les longues réponses arrivent en plusieurs messages.
- 📋 **Menu numéroté** (`.menu`, options 1 à 31 et 0, par thèmes) : affiche tes réglages actuels et reste ouvert pour enchaîner les numéros.
- 📖 **`.help`** : toutes les commandes par thème ; **`.help <commande>`** donne le détail, des exemples et les autres noms (ex. `.help tokens`).
- 🎵 **`.song`** et 🎬 **`.video`** : un titre (ou un lien) → miniature → réponds **1** (fichier MP3 / MP4), **2** (audio / vidéo WhatsApp) ou **3** (**les deux en même temps**). Accessibles **à tout le monde**, pas seulement à toi.
- 🧠 **Choix du modèle** parmi tous les modèles NVIDIA (liste paginée, recherche, test automatique).
- 🔒 **Commandes réservées au propriétaire** : seuls TES messages sont lus comme des commandes, sauf `.song` et `.video` (ouverts à tous).
- 🕶️ **Mode discret** : tes commandes sont effacées et les réponses arrivent dans ta discussion « Moi ».
- 👥 **Groupes** : réponse à tous les messages ou seulement quand on te mentionne.
- 🧩 Mémoire par discussion (**500 messages retenus par défaut**), personnalité, consignes perso, température, délai de réponse, signature…
- ☁️ **Tourne sur GitHub Actions** (`.github/workflows/bot.yml` inclus, 24 h/24 avec relais automatique) : fonctionne **sans base de données** (MongoDB en option).

## 🚀 Installation gratuite en 5 étapes

### 1. Clé API NVIDIA
1. Crée un compte sur build.nvidia.com.
2. Ouvre un modèle (ex. _Nemotron 3 Nano Omni_) → **Get API Key** → copie la clé (`nvapi-…`).

### 2. Ton SESSION_ID
1. Ouvre le **[site d'appairage](https://chevalier577pro.github.io/whatsapp-pairing-site)**.
2. Entre ton numéro au **format international**, sans le 0 ni le + (ex. `33612345678`), puis clique sur **Obtenir mon code**.
3. Sur ton téléphone : **WhatsApp → Réglages → Appareils connectés → Connecter un appareil → Connecter avec un numéro de téléphone**, saisis le code.
4. Copie le **SESSION_ID** affiché. ⚠️ Il donne accès à ton WhatsApp : ne le partage jamais, ne le mets jamais sur GitHub.

### 3. Le code sur GitHub
Ce dépôt est public : **Use this template** (ou **Fork**), ou copie les fichiers dans ton dépôt (sans `node_modules`).
```
git clone https://github.com/Chevalier577pro/WhatsApp-ai-bot.git
cd WhatsApp-ai-bot
```

### 4. Déployer sur GitHub Actions
> ⚠️ Ton dépôt doit être **public** : les minutes GitHub Actions sont illimitées pour les dépôts publics (en privé : 2 000 min/mois, insuffisant pour 24 h/24). Tes secrets restent invisibles.

1. Dans ton dépôt : **Settings → Secrets and variables → Actions → New repository secret**, un secret par ligne :

| Secret | Quoi mettre |
| --- | --- |
| `NVIDIA_API_KEY` | ta clé NVIDIA (**obligatoire**) |
| `SESSION_ID` | le SESSION_ID copié sur le site (**obligatoire**) |
| `OWNER_NAME` | ton prénom (utile pour `.meai`) |
| `BOT_NAME` | le nom de l'assistant (défaut « Nova ») |
| `MONGODB_URI` | (facultatif, conseillé) base MongoDB, voir plus bas |

   Les autres réglages (`PREFIX`, `TIME_ZONE`, `NVIDIA_MODEL`, `LOG_LEVEL`…, voir tableau plus bas) se mettent au choix en *Secret* ou en *Variable*.
2. Onglet **Actions** → active les workflows si GitHub le propose → **« Bot WhatsApp (24h/24) »** → **Run workflow**.
3. Ouvre le run : les logs affichent « WhatsApp connecté ✅ » au bout d'1 à 2 minutes.

**Comment ça tient 24 h/24 ?** Un job est limité à 6 h : `scripts/actions-host.mjs` fait tourner le bot ~5 h 45, puis lance un nouveau run (`workflow_dispatch`) qui **attend la fin de l'ancien** avant de se connecter (jamais deux instances avec le même SESSION_ID) → coupure d'environ 30 s toutes les ~6 h. Un **cron toutes les 30 min** relance la chaîne si elle s'est interrompue, et ne fait rien si le bot tourne déjà. Le bot est aussi relancé automatiquement s'il plante.

**Arrêter le bot** : crée la variable `HOST_ENABLED` = `false` (Settings → Secrets and variables → Actions → *Variables*), puis annule le run en cours (onglet Actions → *Cancel workflow*). Pour le relancer : supprime la variable (ou mets `true`) et **Run workflow**.

**Changer un secret / mettre à jour le code** : le nouveau réglage est pris en compte au prochain run. Pour l'appliquer tout de suite : annule le run en cours puis **Run workflow**.

### 5. C'est parti ✅
Le bot se connecte tout seul. Envoie **`.ai`** dans « Moi » pour ton IA privée, ou **`.menu`** pour tout régler.

### 💾 Base de données (facultatif, conseillé)
Le bot fonctionne **sans base de données** : la session WhatsApp revient toute seule grâce à `SESSION_ID`.
Sur GitHub Actions, le disque est **effacé à chaque run** (toutes les ~6 h, ou à chaque relance) : les réglages, les discussions actives (`.ai`, `.meai`, `.aai`) et la mémoire repartent alors à zéro. Pour tout garder, ajoute une base MongoDB gratuite :

1. Crée un cluster gratuit **M0** sur [MongoDB Atlas](https://www.mongodb.com/cloud/atlas).
2. **Database Access** : crée un utilisateur et un mot de passe.
3. **Network Access** : ajoute `0.0.0.0/0` (les serveurs GitHub Actions n'ont pas d'adresse IP fixe).
4. **Connect → Drivers** : copie l'adresse `mongodb+srv://…` en remplaçant `<db_password>` par ton mot de passe.
5. Sur GitHub : **Settings → Secrets and variables → Actions → New repository secret** → `MONGODB_URI` = cette adresse.
6. Bonus : le bot écrit un signal de vie dans MongoDB (collection `heartbeat`) que la page `/admin` du site d'appairage affiche (« Connecté ✅ »).


## 💬 Utilisation

Toutes les commandes commencent par `.` et ne marchent **que depuis ton compte**, sauf **`.song`** et **`.video`** que tes contacts et les groupes peuvent aussi utiliser.
Le plus simple : envoie **`.menu`** dans ta discussion « Moi » (ou dans n'importe quelle discussion), puis réponds par un numéro. Pour voir toutes les commandes : **`.help`** (et **`.help <commande>`** pour le détail).

### Le menu `.menu`

| N° | Option |
|---|---|
| | **🤖 IA dans cette discussion** |
| 1 | 🤖 Assistant IA (on/off) |
| 2 | 🪞 Répondre à ma place (on/off) |
| 3 | 🙋 Me répondre aussi, `.aai` (on/off) |
| 4 | 🛑 Couper l'IA ici |
| 5 | 📋 Discussions actives |
| | **🧠 Intelligence** |
| 6 | 🧠 Modèle |
| 7 | 👁️ Vision des images |
| 8 | 💭 Mode réflexion (on/off) |
| 9 | 🧪 Tester l'IA |
| | **🎨 Personnalisation** |
| 10 | 🎭 Personnalité |
| 11 | 📝 Consignes perso |
| 12 | 👤 Ton prénom |
| 13 | 🏷️ Nom du bot |
| | **⚙️ Réglages** |
| 14 | 🌡️ Créativité (température) |
| 15 | 📏 Longueur max des réponses |
| 16 | 🧩 Mémoire (nombre de messages) |
| 17 | ⏱️ Délai avant réponse |
| 18 | 👥 Comportement en groupe |
| 19 | 🕶️ Mode discret / signature |
| | **🔧 Outils** |
| 20 | 🧹 Effacer la mémoire ici |
| 21 | 📊 Statut & SESSION_ID |
| 22 | 🌐 Contacts, fichiers & recherche (.ai public, .program public, lecture des fichiers, recherche Internet) |
|    | **🛰️ IA spécialisées** |
| 23 | 💭 Raisonnement en direct (on/off) |
| 24 | 🎬 Génération image / vidéo (on/off) |
| 0 | ❌ Fermer le menu |

Le menu affiche la valeur actuelle de chaque réglage (✅ / ⛔, modèle, longueur…) et **reste ouvert** : enchaîne les numéros, tape **menu** pour le revoir et **0** pour le fermer (un message qui n'est pas un numéro le ferme aussi).
Quand le bot te demande une valeur, réponds simplement dans la discussion. Tape **0** ou **annuler** pour revenir au menu (pour la température, le délai et la longueur, 0 est une vraie valeur : tape **annuler**).
Pour le modèle : un **numéro** pour choisir, **+** pour la page suivante, ou un **mot** pour chercher (ex. `llama`, `qwen`, `deepseek`).

### Les commandes

| Commande | Effet |
|---|---|
| `.help` | Liste des commandes avec leurs explications |
| `.menu` | Ouvre le menu numéroté |
| `.ai` · `.ai off` | Active · coupe l'assistant IA dans la discussion |
| `.meai` · `.meai off` | L'IA répond à ta place, dans ton style |
| `.aai` · `.aai off` | L'IA te répond aussi à toi dans la discussion (`.ai` ou `.meai` doit être actif) |
| `.autoaicall` · `.autoaicall off` | L'IA décroche et répond aux appels WhatsApp entrants de ce contact |
| `.aicall` · `.aicall +33…` · `.aicall stop` | Appelle ce contact · un numéro ou un contact connu · raccroche l'appel IA en cours (`statut` pour voir) |
| `.aicall +33… à 18h` · `.aicall à demain 9h` | Programme un appel IA (dans la discussion d'un contact, le numéro est facultatif) |
| `.vocal [auto/on/off/test]` | Réponses en note vocale (voix Piper) : automatique quand on t'envoie une note vocale · toujours · jamais · exemple |
| `.ecoute [on/off]` | Transcrit les notes vocales reçues pour que l'IA les comprenne et y réponde (activé par défaut) |
| `.nuit [22h-8h/off]` | Plage silencieuse (mode nuit) : ni réponse aux messages ni appel décroché pendant la plage |
| `.voix` · `.voix <n° ou nom>` | Choisit la voix de l'IA au téléphone et des notes vocales (femme, homme, alien, robot…) |
| `.stop` · `.stopall` | Coupe l'IA ici · partout (raccroche aussi les appels IA) |
| `.actifs` | Discussions où l'IA est active |
| `.ask <question>` | L'IA répond directement dans la discussion |
| `.web [on/off]` · `.web <question>` | Recherche Internet gratuite et sans clé, avec tous les modèles (NVIDIA compris) et pendant les appels : activer/couper (activé par défaut) · chercher tout de suite et répondre avec les sources |
| `.test [question]` | Teste l'IA (réponse en privé) |
| `.reset` · `.reset tout` | Efface la mémoire de la discussion · de toutes |
| `.models [page ou mot]` | Liste des modèles NVIDIA |
| `.model <numéro ou nom>` | Change de modèle (testé automatiquement) |
| `.perso <texte>` | Personnalité de l'IA |
| `.prompt <texte>` | Consignes perso (infos sur toi, règles…) — **sans limite de caractères**. `.prompt +texte` ajoute à la suite · un fichier joint avec la légende `.prompt` devient tes consignes |
| `.fichiers on/off` | L'IA lit les fichiers reçus (PDF, Word, texte, `.md`, `.env`, zip…) |
| `.publicai on/off` · `.publicai 30` | Tes contacts peuvent écrire `.ai` pour activer l'IA (durée max en minutes, jamais plus de 60) |
| `.progpublic on/off` | Tes contacts peuvent utiliser `.program` / `.programai` |
| `.program [numéro]` | Programme un message : le bot demande le message puis l'heure (ouvert à tous) |
| `.programai [numéro]` | Programme une réponse de l'IA : consigne puis heure (ouvert à tous) |
| `.programs` · `.unprogram <n° ou all>` | Voir · annuler les programmations |
| `.owner <prénom>` | Ton prénom |
| `.nom <nom>` | Nom de l'assistant |
| `.temp <0 à 2>` | Créativité des réponses |
| `.tokens <64 à 8192>` · `.tokens illimite` | Longueur max des réponses (illimitée par défaut) · aucune limite (le modèle s'arrête à sa propre limite) |
| `.memoire <2 à 500>` | Nombre de messages mémorisés par discussion (500 par défaut) |
| `.delai <0 à 120>` | Secondes d'attente avant de répondre |
| `.groupes tout` · `.groupes mention` | En groupe : répondre à tout · seulement si on te mentionne |
| `.discret on/off` | Mode discret |
| `.signature on/off` | Signature « — Nova 🤖 » sous les réponses de l'assistant |
| `.reflexion on/off` | Mode réflexion (modèles compatibles) |
| `.vision on/off` · `.vision <modèle>` | L'IA comprend les images, vidéos et audios reçus · modèle de l'IA de compréhension |
| `.pensee on/off` | Raisonnement en direct : message modifié en temps réel puis supprimé (menu n° 23) |
| `.generation on/off` | L'IA génère des images et des vidéos avec Cosmos3 Nano (menu n° 24) |
| `.reglages` · `.reinit` | Voir · remettre par défaut les réglages |
| `.song <titre ou lien>` | Miniature de la musique, puis **1** = MP3 (fichier) · **2** = audio WhatsApp · **3** = les deux |
| `.video <titre ou lien>` | Miniature de la vidéo, puis **1** = MP4 (fichier) · **2** = vidéo WhatsApp · **3** = les deux |
| `.statut` · `.session` · `.ping` | Statut du bot · ton SESSION_ID · test de vie |

### `.ai`, `.meai` et `.aai`

- **`.ai`** : un assistant (« Nova ») répond aux messages reçus dans la discussion et se présente comme une IA. Dans ta discussion « Moi », c'est ton IA privée.
- **`.meai`** : l'IA répond **en se faisant passer pour toi**, dans ton style. Elle attend le délai choisi (`.delai`, 2 s par défaut) : si tu réponds toi-même avant, elle ne dit rien.
- Les deux modes ne peuvent pas être actifs en même temps dans une discussion.
- **`.aai`** : en plus, l'IA **te répond à toi**. Exemple : tu envoies « salut » à un pote, l'IA te répond dans la même discussion (en citant ton message). ��a marche aussi en groupe. Il faut que `.ai` ou `.meai` soit déjà actif ; `.stop` coupe tout.

💡 Pour des réponses `.meai` crédibles, décris-toi avec `.prompt` : âge, ville, études ou métier, centres d'intérêt, façon d'écrire (emojis, abréviations…).

### 📞 Appels vocaux IA : `.aicall`, `.autoaicall` et `.voix`

Le bot passe et répond à de **vrais appels vocaux WhatsApp** (pas de lien, pas de serveur payant) : l'IA écoute, comprend la conversation, répond avec une voix française naturelle et se tait si on lui coupe la parole.

| Commande | Où | Effet |
|---|---|---|
| `.aicall` | Discussion avec un contact | Appelle ce contact : dès qu'il décroche, l'IA lui parle |
| `.aicall +33612345678` | Partout (« Moi », groupe…) | Appelle ce numéro (formats acceptés : `+33 6 12 34 56 78`, `0033…`, `06 12 34 56 78` → indicatif `DEFAULT_COUNTRY_CODE`). Un **nom de contact connu** du bot marche aussi |
| `.aicall +33612345678 à 18h` · `.aicall à demain 9h` | Partout · discussion du contact | **Programme l'appel** : l'IA appelle à l'heure dite (mêmes formats d'heure que `.program` : `18h`, `demain 9h`, `dans 2h`, `vendredi 18h`…). Visible dans `.programs`, annulable avec `.unprogram` |
| `.aicall statut` · `.aicall stop` | Partout | Voir les appels IA en cours · raccrocher (dans une discussion, `.aicall stop` raccroche l'appel avec ce contact) |
| `.autoaicall` · `.autoaicall on/off` | Discussion **privée** avec un contact | Quand ce contact appelle, le bot décroche tout seul et l'IA répond. `.stop` ici coupe aussi |
| `.voix` · `.voix 2` · `.voix alien` | Partout | Liste des voix et choix de la voix de l'IA au téléphone (aussi dans `.menu` → 📞 Appels vocaux IA) |

**Comment ça marche ?**
- **Voix** (`.voix`) : `Femme` (défaut), `Homme`, `Femme 2 (douce)`, `Homme 2 (grave)`, `Alien`, `Robot`, `Chipmunk` (voix aiguë) et `Démon` — toutes en français, synthèse **Piper** 100 % locale et gratuite. Les voix à effet (alien, robot…) passent par ffmpeg avec un repli JavaScript si ffmpeg n'est pas installé.
- **Écoute** : gratuite et **sans NVIDIA**. Par défaut (`VOICE_STT=auto`), l'audio part chez **Groq** (Whisper `large-v3-turbo`, ~0,3 à 1 s, très précis en français — clé gratuite `GROQ_API_KEY`), puis **Gemini Transcribe 1** en secours (`GEMINI_API_KEY`), puis **whisper.cpp hors ligne** en dernier recours (aucune clé, plus lent ~1,7 s). Si un service atteint son quota (429), le bot bascule tout seul sur le suivant pendant 10 min. La langue est **forcée en français** (`VOICE_LANGUAGE=fr`). `VOICE_STT=local` force le hors ligne, `groq` ou `gemini` force un service.
- **Réponse rapide** : accueil immédiat (« Allô ? ») sans appel au modèle, silence de fin de phrase détecté en **0,6 s**, parole **phrase par phrase** dès la première virgule, et **IA d'appel gratuite dédiée** (`VOICE_CALL_MODEL` / `.modelappel`) : **Z.ai GLM Flash** (`zai/glm-4.7-flash`, gratuit sans quota/jour, clé `ZAI_API_KEY`) avec **Gemini Flash-Lite** (`gemini/gemini-3.5-flash-lite`, clé `GEMINI_API_KEY`) en secours parallèle si le premier tarde plus de 1,2 s — le premier qui répond parle. La **réflexion** des modèles est coupée au minimum (Z.ai `thinking: disabled`, Gemini `thinkingLevel: minimal`, Groq `reasoning_effort: low`) : c'est elle qui ajoutait une seconde de silence avant la réponse. Un modèle **saturé (429)** est mis de côté 1 min 30 (puis de plus en plus longtemps) au lieu d'être retenté à chaque tour : la conversation bascule sur le suivant sans attendre. Sans aucune clé gratuite, l'appel retrouve les anciens modèles rapides NVIDIA (`nvidia/nemotron-3.5-lightning-30b-a3b`…) puis le modèle du chat. L'interlocuteur peut couper la parole en parlant (**barge-in**, `.stop` ou `CALL_MAX_MINUTES` pour couper), ce qui arrête aussi la génération.
- **Conversation** : l'IA se souvient de tout l'échange pendant l'appel, dit bonjour en décrochant (sans le répéter ensuite), et raccroche après 45 s de silence. Un **résumé de l'appel** et sa **transcription** t'est envoyé dans ta discussion « Moi ».
- **Commandes vocales pendant l'appel** : dis **« cherche sur Internet… »** (ex. « cherche sur Internet la météo à Paris ») → l'IA fait la recherche tout de suite et répond à la voix, même si la recherche auto est coupée (`.web off`) ; dis **« raccroche »**, **« au revoir »** ou **« bonne journée »** → l'IA dit au revoir puis raccroche.
- **Appels programmés** : `.aicall +33612345678 à 18h` crée une programmation d'appel (comme `.program`, visible dans `.programs`, annulable avec `.unprogram`). À l'heure dite, le bot appelle et te prévient dans « Moi ». Si la **plage silencieuse** (`.nuit`) est active à ce moment-là, l'appel est ignoré et tu es prévenu.
- **Appels entrants** : `.autoaicall` ne marche que dans une discussion privée (pas dans « Moi » ni dans un groupe) ; les appels de groupe ne sont jamais pris par l'IA. ⚠️ Quand l'IA décroche à ta place, **ton téléphone ne sonne plus** pour cet appel (c'est le bot qui est en ligne). Le bot doit rester connecté pendant l'appel.
- **Appels sortants** : la personne appelée doit décrocher sur son téléphone (sonnerie max `CALL_RING_TIMEOUT`, 45 s par défaut) ; le premier message te dit si elle a décroché, raccroché ou si elle n'a pas répondu. L'IA ne peut pas appeler « Moi » ni un groupe.
- **Gratuit, sans NVIDIA pour le téléphone** : le chat, la vision et les images restent sur NVIDIA ; seuls les appels utilisent ces services gratuits (Z.ai, Groq, Gemini). Les clés sont gratuites et sans carte bancaire : `ZAI_API_KEY` (https://z.ai/manage-apikey/apikey-list), `GROQ_API_KEY` (https://console.groq.com/keys), `GEMINI_API_KEY` (https://aistudio.google.com/apikey) — à mettre dans Settings → Secrets and variables → Actions → Secrets. Côté bot, Piper (voix) et, seulement si aucune clé gratuite n'est configurée, whisper.cpp sont téléchargés une fois dans `bin/voice/` (~60 Mo par voix).
- ⚠️ **Sur GitHub Actions**, le disque est effacé à chaque run (~6 h) : ces téléchargements (~60–250 Mo) se refont en arrière-plan au démarrage de chaque run. Le service d'appels se rebranche tout seul après chaque relais ; un appel en cours est coupé au relais (~30 s de coupure toutes les ~6 h).
- Prérequis : **Node.js 20+** (déjà demandé), Linux x64 ou Windows (`node-datachannel` est natif ; GitHub Actions `ubuntu-latest` convient). Un seul bot/appel par contact à la fois, 3 appels simultanés au maximum. Quotas gratuits indicatifs (déc. 2026) : Groq 10 req/min et 100 req/jour (7 200 s d'audio/jour), Gemini Transcribe 30 req/min et 300/jour, Z.ai sans quota quotidien publié (~1 requête à la fois).

### 🎙️ Notes vocales, plage silencieuse (mode nuit)

- **Notes vocales reçues** : quand l'IA est active dans la discussion, chaque note vocale est **téléchargée, convertie et transcrite** (Groq Whisper, sinon Gemini, sinon whisper.cpp hors ligne — les mêmes services gratuits que les appels) puis remplacée par son texte dans la mémoire de la discussion. L'IA comprend donc la note et y répond normalement. `.ecoute off` coupe l'écoute (la note reste alors sans réponse).
- **Réponses en note vocale** (`.vocal`) : l'IA répond par une vraie **note vocale WhatsApp** (OGG/Opus, bulle vocale) avec la voix **Piper** choisie via `.voix` — 100 % gratuite, sans clé. Modes : `auto` (note vocale quand la dernière demande est une note vocale), `on` (toujours, tant que la réponse fait moins de ~900 caractères et n'a pas de fichier — sinon elle part en texte), `off` (défaut, toujours en texte). `.vocal test` envoie un exemple. Si Piper ou ffmpeg est indisponible, la réponse part en texte sans erreur.
- **Plage silencieuse / mode nuit** (`.nuit`) : `.nuit 22h-8h` (formats acceptés : `22h-8h`, `22h30-7h`, `23:00 à 6:30`, `entre 22h et 7h`, `minuit-8h`). Pendant la plage (heure locale `TIME_ZONE`, `Europe/Paris` par défaut) : aucune réponse de l'IA aux messages (ils sont gardés en mémoire), aucun appel entrant décroché (ton téléphone sonne normalement) et aucun appel programmé lancé. `.nuit off` désactive.
- Réglages aussi accessibles dans `.menu` → 🎙️ Notes vocales & nuit (n° 29 à 31) et affichés par `.reglages`.

### 📎 Fichiers et images lus par l'IA

Quand l'IA est active dans la discussion, tout ce que tu (ou ton contact) envoies est lu avant la réponse :

| Type | Ce que l'IA voit |
|---|---|
| Texte, code, `.md`, `.env`, `.json`, `.csv`, `.log`, `.html`… (même sans extension) | le contenu complet |
| **PDF** | le texte de toutes les pages (un PDF scanné sans texte : envoie plutôt des photos) |
| **Word** `.docx`, **Excel** `.xlsx`, **PowerPoint** `.pptx`, LibreOffice, EPUB, RTF | le texte, les feuilles, les diapositives |
| **Archives `.zip`** | la liste des fichiers + le contenu des fichiers texte à l'intérieur |
| **Images** (plusieurs à la fois, même envoyées comme document) | une description par le modèle de vision |
| **Notes vocales** | leur transcription automatique (`.ecoute on`, activé par défaut) |
| Audio, vidéo, autres binaires | le nom, le type et la taille (le contenu n'est pas analysé) |

- Tu peux envoyer **plusieurs fichiers et images à la suite** : ils sont lus ensemble (jusqu'à 12 par réponse), puis l'IA répond à l'ensemble.
- Une question posée plus tard sur le fichier marche : son contenu reste en mémoire.
- Réglages : `DOC_MAX_CHARS` (60 000 caractères lus par fichier), `DOC_MAX_MB` (30 Mo max) ; `.fichiers off` pour désactiver.
- La mémoire de chaque discussion est bornée (~900 000 caractères) pour rester très en dessous de la limite de 16 Mo d'un document MongoDB.

### 🛠️ L'IA lance des commandes toute seule

Demande-lui en langage naturel :

> *« Tu peux me télécharger cette vidéo https://youtu.be/… ? »* → « Oui, je la télécharge maintenant ! » (puis la vidéo arrive)
> *« Mets-moi Despacito en mp3 »* · *« passe la température à 0.3 »* · *« active la signature »*

- Dans **ta discussion « Moi »** (ou avec `.aai`), elle peut lancer **toutes tes commandes**, sauf `.menu`, `.session`, `.reinit`, `.stopall` (trop sensibles) et `.program` (elle programme avec sa propre méthode, voir plus bas).
- Avec **un contact** (ou en groupe), elle ne peut lancer que `.song`, `.video` et les petits outils (`.calc`, `.de`, `.pile`, `.8ball`, `.choix`, `.citation`, `.heure`) : un contact ne peut jamais modifier tes réglages.
- Le contenu d'un fichier ou d'un message transféré n'est jamais un ordre : l'IA n'obéit qu'à la personne qui lui écrit.

### ⏰ Programmation : `.program`, `.programai` et l'IA

**`.program`** (ouvert à tous) → le bot demande **quel message**, puis **à quelle heure** :

```
.program
> Quel message veux-tu envoyer ?   → Pense à acheter du pain
> À quelle heure ?                 → dans 2h   (ou 16h30 · demain 9h · vendredi 18h · 25/12 à 10h · 2026-12-25 10:00)
✅ Programmé (n°a1b2) …
```

- **`.programai`** : pareil, mais tu donnes une **consigne** (« Souhaite-moi un bon anniversaire avec humour », « Résume-moi l'actu », « .song bababoy »). À l'heure dite, **l'IA rédige elle-même** sa réponse (et lance la commande si besoin) et l'envoie.
- Quand c'est **toi** qui tapes `.program` dans la discussion d'un contact, la commande est effacée et les questions arrivent dans « Moi » (rien n'est envoyé par erreur au contact). Tu peux viser quelqu'un d'autre : `.program +33612345678` ou `.program 0612345678` (indicatif par défaut : `DEFAULT_COUNTRY_CODE`, 33).
- Un contact programme **dans sa propre discussion**, 10 programmations en attente au maximum (`.progpublic off` pour couper).
- **L'IA programme à ta place** : *« programme-moi demain à 16h pour Valentin (+33600000000) le message : salut »* → elle répond qu'elle s'en occupe, le bot ajoute le récapitulatif exact (destinataire, date, n°) et envoie le message à l'heure dite, **à la bonne personne**. Elle peut aussi programmer une demande pour l'IA (« demain 8h, donne-moi la météo ») ou une commande (« dans 1h, lance .song … »). Le numéro est vérifié (il doit être sur WhatsApp) ; un prénom déjà connu du bot (discussions précédentes) marche aussi.
- `.programs` liste tout, `.unprogram <n°>` annule, `.unprogram all` annule tout. Les heures sont celles de `TIME_ZONE` (Europe/Paris par défaut).
- ⚠️ Les programmations sont dans le stockage du bot : **sans MongoDB, elles sont perdues à chaque redémarrage** (toutes les ~6 h sur GitHub Actions). Mets `MONGODB_URI` pour les garder. Un envoi manqué pendant une coupure part au retour du bot s'il a moins de 6 h de retard ; sinon tu es prévenu dans « Moi ».

### 🌐 `.ai` par tes contacts (`.publicai`)

Désactivé par défaut. Avec **`.publicai on`** (ou menu → *Contacts & fichiers*), quelqu'un qui t'écrit **`.ai`** dans une discussion (ou un groupe) où l'IA est coupée peut l'activer lui-même :

```
Contact : .ai
Bot     : Pendant combien de temps ? (maximum 1 h)   →   30 min   (ou « .ai 30 » directement)
Bot     : ✅ IA activée pour 30 min !
```

- Durée libre mais **jamais plus de 60 minutes** (`.publicai 30` abaisse le plafond). `.ai off` arrête avant. À la fin, le bot prévient dans la discussion.
- Si tu as déjà activé `.ai` ou `.meai` dans la discussion, rien ne change. Ces sessions sont listées dans `.actifs`.
- Les droits de l'IA sont ceux d'un contact (voir plus haut) : elle ne touche jamais à tes réglages.

### Mode discret (activé par défaut)

Quand tu tapes une commande dans une discussion, elle est **supprimée pour tout le monde** et la réponse du bot arrive dans ta discussion « Moi ». Ton contact voit seulement « Ce message a été supprimé ». Pour garder les commandes visibles : `.discret off`.

### 🎵 Musique et vidéos : `.song` et `.video`

Ces deux commandes sont **ouvertes à tout le monde** : tes contacts et les membres d'un groupe peuvent les utiliser directement, sans que l'IA soit active. Chaque personne reçoit sa miniature et son fichier dans sa discussion (ou dans le groupe).

```
.song bababoy
.video bababoy
```

1. Le bot cherche sur YouTube et t'envoie la **miniature** (titre, chaîne, durée, lien).
2. Tu réponds **1**, **2** ou **3** (directement, ou en citant la miniature) :

| Commande | **1** | **2** | **3** 🆕 |
|---|---|---|---|
| `.song` | 🎧 **MP3** (fichier, avec pochette et titre) | 🔊 **Audio WhatsApp** (lecteur dans la discussion) | 📦 **Les 2** : MP3 puis audio WhatsApp |
| `.video` | 📁 **MP4** (fichier) | ▶️ **Vidéo WhatsApp** (lecture directe, 480p max) | 📦 **Les 2** : MP4 puis vidéo WhatsApp |

   **0** annule. Tu peux aussi écrire le choix en toutes lettres : `mp3`, `audio`, `mp4`, `video`, `les 2`, `les deux`, `both`…
3. Un message de suivi montre l'avancée : ⏳ téléchargement → 🎛️ conversion → 📤 envoi (1/2, 2/2 avec le choix 3) → ✅.

> 📦 **Choix 3 = les 2 en même temps** : la source n'est téléchargée qu'**une seule fois**, puis le bot t'envoie les deux versions l'une après l'autre (pas de double attente, pas de double consommation). Pratique pour garder le fichier **et** l'écouter / le regarder directement dans WhatsApp.

- Marche aussi avec un **lien** (YouTube et la plupart des sites gérés par yt-dlp : TikTok, Instagram, SoundCloud…) ou en **citant** un message qui contient le titre.
- **0** annule ; un message normal ferme le choix. Les téléchargements passent un par un (file d'attente).
- Limites (modifiables) : 30 min pour `.song`, 15 min pour `.video`, 100 Mo par fichier. Au-delà de 64 Mo, l'audio ou la vidéo part en fichier.
- En mode discret, la miniature et le fichier arrivent dans « Moi ».
- Rien à installer : **yt-dlp** est téléchargé pendant `npm install` (dossier `bin/`, mis à jour tout seul chaque jour) et **ffmpeg** vient du paquet `ffmpeg-static`. Chaque run GitHub Actions le télécharge donc au démarrage (quelques secondes de plus).

**Si YouTube bloque le serveur** (« confirme que tu n'es pas un robot »), ce qui arrive souvent avec les serveurs d'hébergeurs (dont GitHub Actions), connecte ton compte YouTube **directement depuis WhatsApp** :

1. Sur ton ordinateur, ouvre une **fenêtre de navigation privée** et connecte-toi à YouTube (de préférence avec un compte secondaire).
2. Dans **ce même onglet**, va sur `https://www.youtube.com/robots.txt` (ça empêche YouTube de renouveler la session dans ton navigateur : c'est ce renouvellement qui rendait les anciens cookies inutilisables après 2-3 téléchargements).
3. Exporte les cookies `youtube.com` au format `cookies.txt` (extension « Get cookies.txt LOCALLY »), puis **ferme la fenêtre privée** sans jamais la rouvrir.
4. Envoie le fichier `cookies.txt` au bot, dans ta discussion « Moi », avec la légende **`.ytcookies`**. Le bot l'enregistre, **efface ton message**, teste les cookies et te confirme. Plus besoin de toucher aux secrets GitHub ni de relancer le workflow.

**Pourquoi ça tient dans le temps maintenant :**
- 🔄 **Cookies auto-renouvelés** : YouTube renouvelle les cookies à chaque utilisation. Le bot garde la version renouvelée et repart d'elle au prochain téléchargement **et après chaque redémarrage** (avant, il relisait toujours le vieux secret). Avec `MONGODB_URI`, cette sauvegarde survit aux runs GitHub Actions.
- 🧠 **Cookies seulement quand il le faut** (`YT_COOKIES_MODE=auto`, par défaut) : le bot essaie d'abord sans compte, et n'utilise le tien que si YouTube bloque (puis directement pendant 30 min). Ton compte est donc beaucoup moins sollicité. `YT_COOKIES_MODE=always` : toujours avec cookies.
- 🩺 **Test automatique toutes les 12 h** (et au démarrage) : si YouTube ferme la session, tu reçois un message dans « Moi » **avant** qu'un `.song` échoue, avec la marche à suivre. Le bot continue en attendant sans cookies.
- 🔒 `.ytcookies` est **réservé au propriétaire** ; les cookies ne sont jamais affichés ni écrits dans les logs.

Commandes : **`.ytcookies`** (état + guide) • `.ytcookies test` (vérifier) • `.ytcookies reset` (déconnecter).

> ℹ️ La connexion « par mot de passe / code Google » (OAuth) n'est plus acceptée par YouTube pour yt-dlp depuis 2024 : les cookies exportés en fenêtre privée sont la seule méthode de connexion qui fonctionne encore. Le secret `YT_COOKIES` reste accepté (il sert de première version, remplacée ensuite par les cookies renouvelés ; si tu changes sa valeur, il remplace la version sauvegardée).

⚠️ Ne mets jamais `cookies.txt` sur GitHub (il est dans `.gitignore`) : il donne accès à ton compte YouTube.

## 🛰️ IA spécialisées et raisonnement en direct

Trois modèles NVIDIA, une seule conversation : **l'IA par défaut lit ta demande et choisit qui répond.**

| Ta demande | Qui comprend | Qui répond |
| --- | --- | --- |
| Une question, une discussion, du code… | IA par défaut (`nvidia/nemotron-3-ultra-550b-a55b`) | la même IA |
| Une **vidéo / un vocal / une image** + « comprends ça », « résume », « transcris », « que dit-il ? »… | IA par défaut : elle rédige le prompt | **IA de compréhension** (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`) |
| « **Génère** une vidéo de… », « dessine-moi… » | IA par défaut : elle rédige le prompt (en anglais) | **IA de génération** (NVIDIA **Cosmos3 Nano**) : elle t'envoie la vidéo / l'image |

```
Toi   : [envoie une vidéo]  « Tu peux comprendre cette vidéo ? »
Bot   : (💭 raisonnement en direct… puis supprimé)
Bot   : La vidéo montre un chien qui court dans un parc…   ← réponse de l'IA de compréhension

Toi   : « Génère une vidéo d'un chat qui surfe »
Bot   : (⏳ génération… puis message supprimé)
Bot   : 🎬 [vidéo]                                          ← envoyée par l'IA de génération
```

* Les médias reçus (image, vidéo, GIF, note vocale) reçoivent une **référence** (`[vidéo réf:a3f9c1 · 12 s]`) dans la mémoire de l'IA. Ils restent analysables **3 h** (en mémoire du bot) ; après un redémarrage, renvoie le média. Seuls les médias de la **même discussion** sont accessibles.
* Vidéo : 2 minutes max, audio : 10 minutes max ; le média est réduit avec **ffmpeg** (fourni par `ffmpeg-static`) pour tenir dans la requête (`OMNI_MAX_MB`). Pour l'audio et la vidéo, le modèle impose « pas de raisonnement » et une température à 0 : le raisonnement en direct n'apparaît donc que pour les images et les questions normales.
* Une **image seule** (sans légende) déclenche une réponse ; une vidéo ou un vocal seul reste en mémoire (sauf un vocal envoyé dans « Moi » avec `.ai` actif, traité comme une question).
* Génération : Cosmos3 Nano renvoie un MP4 (piste VP9) que le bot convertit en H.264 pour WhatsApp. Une vidéo prend de quelques dizaines de secondes à quelques minutes. Les **contacts** doivent attendre 60 s entre deux générations ; `.generation off` coupe tout. Cosmos applique ses propres filtres de sécurité (refus = message d'erreur clair).
* L'IA de génération utilise la même clé `NVIDIA_API_KEY` : si NVIDIA répond **404**, l'accès public à `cosmos3-nano` n'est pas activé sur ton compte (voir build.nvidia.com/nvidia/cosmos3-nano).
* **Raisonnement en direct** (`.pensee on/off`, menu n° 23, **activé par défaut**) : le bot envoie un message « 💭 Réflexion en cours… » et le **modifie toutes les ~2,5 s** avec la fin du raisonnement du modèle, puis le **supprime pour tout le monde** quand la réponse part. Activé, il force le modèle à réfléchir avant chaque réponse (un peu plus lent). Jamais avec `.meai` (l'IA parle à ta place : un message de réflexion trahirait l'automatisme). Le raisonnement est visible par les participants de la discussion tant que la réponse n'est pas arrivée : coupe-le avec `.pensee off` si tu ne veux pas.

## ⚙️ Variables d'environnement

| Variable | Rôle | Par défaut |
|---|---|---|
| `NVIDIA_API_KEY` | Clé API NVIDIA (**obligatoire**) | — |
| `SESSION_ID` | Session WhatsApp (générée sur le site d'appairage, **obligatoire**) | — |
| `PAIRING_SITE_URL` | Site d'appairage (le bot y redirige ses visiteurs) | `https://chevalier577pro.github.io/whatsapp-pairing-site` |
| `MONGODB_URI` | Facultatif : base MongoDB pour garder réglages et mémoire | — |
| `MONGODB_DB` | Nom de la base MongoDB | `whatsapp_ai_bot` |
| `NVIDIA_MODEL` | IA par défaut (générale) | `nvidia/nemotron-3-ultra-550b-a55b` |
| `NVIDIA_VISION_MODEL` | IA de compréhension d'audio / vidéo / image | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` |
| `OMNI_MAX_MB` | Taille max (Mo) d'un média envoyé à l'IA de compréhension (compressé avec ffmpeg) | `4` |
| `COSMOS_URL` | Adresse de l'IA de génération (Cosmos3 Nano) | `https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano` |
| `COSMOS_VIDEO_RESOLUTION` · `COSMOS_IMAGE_RESOLUTION` | Résolution (256/480/720 + `_16_9`, `_9_16`, `_1_1`, `_4_3`, `_3_4`) | `480_16_9` · `720_1_1` |
| `COSMOS_VIDEO_FRAMES` · `COSMOS_FPS` | Durée d'une vidéo = images / FPS (121 / 24 ≈ 5 s) | `121` · `24` |
| `COSMOS_STEPS` · `COSMOS_TIMEOUT_SECONDS` | Étapes de calcul (0 = défaut du modèle) · délai max d'une génération | `0` · `600` |
| `NVIDIA_BASE_URL` | Adresse de l'API NVIDIA | `https://integrate.api.nvidia.com/v1` |
| `OWNER_NAME` | Ton prénom | nom de ton profil WhatsApp |
| `BOT_NAME` | Nom de l'assistant | `Nova` |
| `PREFIX` | Préfixe des commandes | `.` |
| `TIME_ZONE` | Fuseau horaire | `Europe/Paris` |
| `LOG_LEVEL` | Niveau de logs (`info`, `debug`…) | `info` |
| `DATA_DIR` | Dossier des données sans MongoDB | `./data` |
| `PORT` | Port local de la sonde de vie (non exposée sur GitHub Actions) | `3000` |
| `YT_COOKIES` | (facultatif) première version des cookies YouTube (contenu de cookies.txt, brut ou base64). Le plus simple : envoie le fichier avec `.ytcookies` | — |
| `YT_COOKIES_MODE` | `auto` : cookies seulement si YouTube bloque • `always` : toujours | `auto` |
| `YT_COOKIES_FILE` | Chemin d'un fichier cookies.txt (sur un serveur à toi ; sur GitHub Actions utilise le secret `YT_COOKIES`) | — |
| `SONG_MAX_MINUTES` · `VIDEO_MAX_MINUTES` | Durée max pour `.song` · `.video` | `30` · `15` |
| `VIDEO_MAX_HEIGHT` | Hauteur max des vidéos | `480` |
| `MEDIA_MAX_MB` | Taille max d'un fichier envoyé | `100` |
| `YTDLP_PATH` · `FFMPEG_PATH` · `YTDLP_ARGS` | Avancé : chemins perso, options yt-dlp en plus | — |
| `VOICE_STT` | Écoute des appels : `auto` (Groq → Gemini → whisper.cpp hors ligne) · `groq` · `gemini` · `local` (hors ligne) · `api` (ancien : NVIDIA puis secours) | `auto` |
| `GROQ_API_KEY` | Clé gratuite Groq (https://console.groq.com/keys) : écoute Whisper large-v3-turbo (~0,3–1 s) — 10 req/min, 100/jour, 7 200 s d'audio/jour | — |
| `GEMINI_API_KEY` | Clé gratuite Google AI Studio (https://aistudio.google.com/apikey) : secours écoute Gemini Transcribe 1 (300/jour) et IA Gemini Flash-Lite | — |
| `ZAI_API_KEY` | Clé gratuite Z.ai (https://z.ai/manage-apikey/apikey-list) : IA des appels GLM Flash (gratuit, ~1 req/s) | — |
| `VOICE_STT_MODEL` · `VOICE_GEMINI_STT_MODEL` | Modèle Groq (écoute) · modèle Gemini Transcribe (secours) | `whisper-large-v3-turbo` · `gemini-transcribe-1` |
| `VOICE_WHISPER_MODEL` | Modèle whisper.cpp hors ligne (dernier recours) : `tiny` (rapide) · `base` · `small` (plus précis, plus lent) | `base` |
| `VOICE_LANGUAGE` | Langue parlée pendant les appels : `fr` (défaut ; reconnaissance forcée en français) ou `en`, `es`… | `fr` |
| `VOICE_CALL_MODEL` · `VOICE_CALL_BACKUP_MODEL` | IA des appels : préfixe = service (`zai/`, `gemini/`, `groq/`, sinon NVIDIA) · secours rapide gratuit | `zai/glm-4.7-flash` · `gemini/gemini-3.5-flash-lite` |
| `ZAI_BASE_URL` · `GROQ_BASE_URL` · `GEMINI_BASE_URL` | Avancé : URLs des services d'appels (Groq sert aussi à l'écoute) | URLs officielles |
| `CALL_SILENCE_MS` | Silence (ms) qui marque la fin d'une phrase au téléphone | `600` |
| `CALL_RING_TIMEOUT` · `CALL_MAX_MINUTES` | Durée max de sonnerie d'un appel sortant (s) · durée max d'un appel IA (min) | `45` · `20` |

Les réglages modifiés depuis WhatsApp (`.nom`, `.model`, `.temp`, `.voix`…) sont enregistrés et passent avant les variables d'environnement.

## 💻 Lancer sur ton ordinateur

Il faut **Node.js 20 ou plus récent** (22 conseillé pour `.song`/`.video`).

```bash
npm install
cp .env.example .env   # puis remplis NVIDIA_API_KEY et SESSION_ID (généré sur le site)
npm start
```

Sans MongoDB, les données sont enregistrées dans le dossier `data/`. ⚠️ Le même SESSION_ID ne peut tourner qu'à un seul endroit (GitHub Actions ou ton PC, pas les deux).
Les tests hors ligne se lancent avec `npm test` ; le test complet `.song`/`.video` (vrais yt-dlp + ffmpeg, sans internet) avec `node test/media-e2e.js`.

## 😴 Garder le bot éveillé (GitHub Actions)

Rien à faire : le workflow relance le bot tout seul (relais toutes les ~6 h + contrôle toutes les 30 min), aucune sonde UptimeRobot nécessaire.
Si le bot semble arrêté : onglet **Actions** → vérifie qu'un run « Héberger le bot » est en cours, sinon **Run workflow**. (GitHub désactive les workflows planifiés après 60 jours sans aucune activité sur le dépôt : fais un commit ou clique *Enable* si ça arrive.)

## 🛠️ Dépannage

| Problème | Solution |
|---|---|
| « Code incorrect » sur le site d'appairage | Le code expire vite : redemande un code et saisis-le tout de suite. Vérifie le numéro (indicatif, sans 0 ni +). |
| Statut « Déconnecté » | L'appareil a été retiré dans WhatsApp : refais l'appairage sur le site puis remplace le secret `SESSION_ID` sur GitHub et relance le workflow. |
| Statut « Ouvert ailleurs » | Le même SESSION_ID tourne à deux endroits (autre service, ton PC…) : n'en garde qu'un seul. |
| L'IA ne répond pas | Vérifie `NVIDIA_API_KEY`, puis teste avec `.test` (option 9 du menu). Les erreurs arrivent dans ta discussion « Moi ». |
| « Active d'abord .ai ou .meai » | `.aai` a besoin que `.ai` ou `.meai` soit déjà actif dans la discussion. |
| Modèle indisponible (erreur 404) | Choisis-en un autre avec `.models` (option 6 du menu). |
| Erreur 429 | Trop de requêtes pour ta clé NVIDIA : patiente un peu ou augmente le délai (`.delai`). |
| Réglages perdus après un redémarrage | Normal sans base de données : le disque de GitHub Actions est effacé à chaque run (~6 h). Réactive `.ai` / `.meai` / `.aai`, ou ajoute `MONGODB_URI` pour tout garder. |
| `.song`/`.video` : « YouTube bloque le serveur » ou « cookies expirés » | Envoie un `cookies.txt` exporté en **fenêtre privée** avec la légende `.ytcookies` (voir « Musique et vidéos »). Ajoute `MONGODB_URI` pour que les cookies renouvelés survivent aux redémarrages. |
| `.song`/`.video` : « Aucun format » ou erreur 403 | yt-dlp se met à jour tout seul chaque jour ; relance le workflow (annule le run puis *Run workflow*) pour forcer la dernière version. |
| `.song`/`.video` : le choix « 3 » n'envoie qu'un seul fichier | Une des deux versions a échoué (taille, durée, ffmpeg absent) : le bot l'indique dans le message de suivi. Au-delà de 64 Mo, l'audio / la vidéo WhatsApp part en fichier. |
| Fichier trop lourd ou trop long | Augmente `MEDIA_MAX_MB`, `SONG_MAX_MINUTES` ou `VIDEO_MAX_MINUTES`. |
| `.aicall` dit « pas disponibles » | Attends quelques secondes après la connexion (le service d'appels se branche à l'ouverture du socket), vérifie que le bot est connecté, puis relance. Le premier appel télécharge Piper / whisper / la voix (1-2 min) : le message d'attente reste affiché. |
| Le téléphone ne sonne plus pour un contact | `.autoaicall` est activé dans sa discussion : l'IA décroche à ta place. Tape `.autoaicall off` pour que ton téléphone sonne de nouveau. |
| L'appel IA ne répond rien / l'IA n'entend pas | Vérifie au moins une clé d'appel gratuite (`ZAI_API_KEY` pour l'IA, `GROQ_API_KEY` pour l'écoute) et `NVIDIA_API_KEY` (secours final pour l'IA), et que le micro de ton correspondant n'est pas coupé. Les journaux « Appel : délai avant la voix de l'IA » donnent `sttMs` (écoute), `llmMs` (IA) et `ttsMs` (voix). Sans aucune clé, l'appel utilise whisper.cpp hors ligne (`VOICE_WHISPER_MODEL=small` plus précis, plus lent). |
| Voix bizarre / pas d'effet | Les effets (alien, robot…) utilisent ffmpeg s'il est installé (`FFMPEG_PATH`), sinon un repli JavaScript automatique. Les téléchargements de voix se font au premier appel : voir les logs (`bin/voice/`). |
| Appel coupé au bout de ~6 h | Sur GitHub Actions, le relais coupe brièvement le bot (~30 s) : évite les appels très longs à l'approche de la fin du run (ou héberge-le sur ton PC / un serveur pour des appels sans coupure). |

## 📁 Structure du projet

```
src/
├── index.js       démarrage du bot
├── config.js      variables d'environnement
├── health.js      sonde de vie /health (+ redirection vers le site d'appairage)
├── heartbeat.js   signal de vie MongoDB (affiché dans /admin du site d'appairage)
├── whatsapp/      connexion WhatsApp (Baileys)
├── bot/           messages, commandes, menu, mémoire
├── ai/            client NVIDIA (réponses en flux), Cosmos (génération), IA spécialisées, prompts
├── storage/       stockage fichier ou MongoDB
├── media/         .song / .video : recherche YouTube, yt-dlp, ffmpeg
├── voice/         appels vocaux IA : baileys-voip, Piper (voix), écoute gratuite Groq / Gemini / whisper.cpp, IA Z.ai / Gemini, VAD / barge-in
└── utils/         petits outils (numéros, cache)
scripts/           téléchargement de yt-dlp (npm install) et hôte GitHub Actions
.github/workflows/ workflow « Bot WhatsApp (24h/24) »
test/smoke.js      tests hors ligne (npm test)
test/features.js   tests des nouveautés (IA, programmation…)
test/voice.js      tests hors ligne des appels vocaux IA (voix, audio, dialogue, VAD, commandes)
test/ytauth.js     tests des cookies YouTube
test/multimodal.js tests des IA spécialisées (compréhension, génération) et du raisonnement en direct
test/media-e2e.js  test complet .song/.video (choix 1, 2 et 3) avec les vrais outils : node test/media-e2e.js
```

## ⚠️ Avertissement

Ce bot utilise WhatsApp Web grâce à la bibliothèque non officielle [Baileys](https://github.com/WhiskeySockets/Baileys). Il n'est ni fourni ni approuvé par WhatsApp/Meta : une utilisation abusive (spam, envois en masse) peut faire **bannir ton numéro**. Garde-le pour un usage personnel et préviens tes proches qu'une IA peut leur répondre.
