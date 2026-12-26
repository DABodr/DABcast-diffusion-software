# Refonte de l'interface : liste de contrôle

But : la nouvelle interface (maquette A) remplace l'ancienne **sans rien perdre**.
Une ligne se coche quand la fonction marche dans la nouvelle interface, testée sur l'instance 9091.
Rien n'est publié tant que toutes les lignes ne sont pas cochées.

Marques : `[x]` = vérifié (parcours ON AIR : vrai multiplex sur une instance jetable 9092, fichiers minifiés, 2026-12-26) ; `[~]` = vérifié avec un état ON AIR simulé dans le navigateur, reste à revoir avec le vrai mux ; `[ ]` = à faire.

Règles du chantier :
- on ne touche que `web/` ; serveur, routes, `/api/state` et chaîne ODR ne changent pas ;
- on garde les identifiants (`id`) utilisés par `app.js` : la logique est réutilisée, pas réécrite ;
- la nouvelle interface est affichée par défaut ; pendant le développement, `?ui=old` montre l'ancienne dans l'onglet (`?ui=new` pour revenir) ;
- `?alarms=test` allume les quatre alarmes système de l’en-tête (valeurs fictives, affichage seul) : **à retirer à la sortie, avec `?ui=old`** ;
- `?update=test` montre une mise à jour 1.33.0 fictive (installation bloquée) : **à retirer à la sortie, avec `?ui=old`** ;
- à la release : une seule interface, l'interrupteur et l'ancien affichage sont retirés.

## 1. En-tête et état général

- [x] Nom du mux, sous-titre, version de DABcast
- [ ] Badge « mise à jour disponible » (`updateBadge`) et badge Sys. info
- [ ] Stop / Start : règles de verrouillage actuelles (tous les services OFF, démarrage en cours…)
- [x] ON AIR / OFF AIR et durée d'antenne
- [ ] Bandeau « mot de passe par défaut »
- [ ] Bandeau rouge des erreurs du serveur (`lastError`) et messages (toasts)
- [ ] Pastille « un canal d'alerte est actif » (`alertsDot`)
- [ ] Déconnexion, À propos / licence
- [ ] Bouton Dablin (caché dans Docker et sur téléphone)

## 2. Cartes d'état

- [ ] Ensemble, Capacité (CU, barre, dépassement de 864), Services, Encodeurs, Entrées mux, Métadonnées, Système, Alarmes
- [x] Clic sur Entrées mux → Niveaux
- [~] Téléphone : grille 4 × 2, toucher une carte affiche son détail

## 3. Multiplex

- [ ] Ligne de résumé : ensemble, sorties en pastilles, état en direct, émetteurs connectés
- [x] Bouton « Démarrage du mux au boot » ON / OFF
- [x] Bandeau orange des changements en attente : liste, abandonner tous, redémarrer maintenant
- [ ] Même bandeau : abandonner un seul changement ; rouge si plus de 864 CU
- [ ] Réglages de l'ensemble (nom, EId, ECC, table, décalage horaire, ports…)
- [ ] Sorties : ajouter, modifier, supprimer, ON / OFF, glisser-déposer, ▲ ▼, alerte de déconnexion par sortie
- [ ] Types de sortie : EasyDAB, ZMQ, EDI/TCP, EDI/UDP, EDI/SRT, ETI/TCP, fichier, SDR (HackRF, SoapySDR), USRP
- [ ] SDR : détection, « Appliquer maintenant », gain numérique et mode en direct
- [ ] Question de redémarrage seulement quand une sortie ON change
- [ ] SPI : activation, débit

## 4. Tableau des services

- [x] Colonnes : ordre, état, PS8 / PS16, PI, PTY, langue, débit, CU, protection, codec, canaux, échantillonnage, PAD (orange si trop petit), port, principal / secours, niveau, DLS, DL+, SLS, actions
- [ ] Points principal / secours : vert, orange, rouge, gris (règles actuelles)
- [x] États : EN COURS, ERREUR, SECOURS (flux coupé puis rétabli)
- [ ] États : ATTENTION, UNSTABLE, SILENCE, BUFFER OK
- [ ] Badge ⚠ des underruns, tampon anti-coupure « buffer N s »
- [ ] Vu-mètres LED : 3 zones, crête, saturation 10 s, silence ambre, pas de styles en ligne à chaque image
- [~] Vignette SLS : rotation logo / pochette, clic = aperçu ; services directs (slide décodé)
- [ ] Badge DL+ et texte « from encoder » des entrées directes
- [x] Ligne SPI (service de données)
- [x] ON / OFF : en attente (orange), annulé d'un clic
- [ ] ON / OFF : refus si dernier service ON ou CU dépassés
- [x] Modifier, Supprimer, Infos (panneau de détail à droite ; Supprimer n'est plus dans la ligne, sauf avec « Toutes les colonnes »)
- [x] Double-clic sur une ligne = modifier
- [~] Ordre : glisser-déposer, ▲ ▼, ordre en attente ON AIR (⇅ avant→après)
- [x] Recherche (touche /), filtres, colonnes affichées ; vue Compacte retirée exprès (une seule vue, décidé le 2026-12-26)
- [x] Import / Export (services .dct, configuration complète), + Ajouter
- [x] Modification groupée : aperçu, appliquer plus tard
- [ ] Modification groupée : appliquer et redémarrer
- [~] Téléphone : barre d'actions du service sélectionné → fiche plein écran (Écouter, Monter, Descendre, Exporter, Supprimer, Redémarrer, ON / OFF, Modifier)

## 5. Fenêtre d'un service

- [x] Onglets Général, Source audio, Métadonnées, Liaison (FM ; lien DAB non essayé)
- [ ] Champs en attente affichés en orange, choix « Redémarrer / Appliquer plus tard »
- [x] Nom et PTY changés en direct sans redémarrage
- [x] Sources, avec du vrai son : GStreamer, VLC, ZMQ, EDI (UDP / TCP), carte son (Détecter, Vérifier ; carte virtuelle), AES67 (émetteur local)
- [x] Bouton Test du flux (format audio), HLS
- [ ] Bouton Test : titre ICY d'un vrai flux
- [x] Silence de la carte son → secours, tampon anti-coupure et son test « coupure 3 s »
- [ ] Retour automatique au principal, compensation de dérive, autres tests du tampon
- [x] Redémarrer sur principal / secours
- [x] Métadonnées : aucun, texte manuel, JSON (Détecter les clés, Test, pochette, pub), PUSH (clé de station, clé fausse refusée, pochette)
- [ ] Métadonnées : Stream (ICY) d'un vrai flux, pochette du web, rotation des logos
- [x] Logos : envoyer, par adresse, gérer, aperçu
- [ ] Logos : plusieurs logos, suppression
- [ ] Aide PAD et estimation du temps d'envoi

## 6. Écoute

- [ ] Lecteur complet : niveaux, débit, titre, visuel, volume
- [x] Mini-lecteur PC : ▶ ■ ⏮ ⏭, écoute gardée d'une page à l'autre (lecture constatée, son non écouté)
- [ ] Mini-lecteur téléphone, station retenue, reprise après rechargement
- [ ] Écran de verrouillage du téléphone (Media Session)

## 7. Les autres pages

- [x] Les fenêtres du menu sont des pages : une seule ouverte, menu à jour, adresse `#…`, Précédent / Suivant, rechargement sur la même page, minuteries arrêtées en sortant
- [x] Changements non enregistrés : question avant de quitter la page (Multiplex avec ses sorties ajoutées / déplacées / supprimées, Alertes, Réglages, guide SPI)
- [x] Enregistrer / Annuler : la page reste ouverte avec les valeurs enregistrées
- [x] `?ui=old` : fenêtres comme avant, sur ordinateur et téléphone

Contenu de chaque page (affichage vérifié, actions à passer une par une) :

- [ ] Niveaux : Crêtes (gain conseillé, appliquer) et Loudness (LUFS, file d'attente, annuler)
- [x] Slides : plein écran
- [ ] Slides : mur S / M / L, carrousel
- [ ] SPI / EPG : logos (envoi, du web, depuis le diaporama), guide (grille, XMLTV, SPI XML), état, activation
- [ ] Journal : onglets, Erreurs (events.log), effacer, date de début de l'historique
- [ ] Alertes : Telegram, webhook, rapport (aperçu, envoi), test
- [ ] Système : composants, ressources, débit réseau du mux, diagnostic à télécharger
- [ ] Diagnostic avancé : graphiques, zoom, événements, export
- [ ] Paramètres : compte, mot de passe, port, langue, mises à jour automatiques
- [ ] Mise à jour : progression, Docker, erreur, retour à la version précédente

## 8. Transversal

- [ ] Touches : / (recherche), Échap (fermer), Entrée, espace, flèches (carrousel, ordre)
- [x] Clics d'un écran vers un autre (cartes, ligne SPI, alarmes) → bonne page
- [~] Rechargement automatique après mise à jour : jamais pendant une saisie (attend tant que la page a des changements non enregistrés)
- [ ] Préférences enregistrées dans le navigateur (`dabcast.*`) toujours lues
- [x] Traduction française complète (`node tools/i18n/i18n.mjs status` = 0 manquant)
- [x] Pas de défilement horizontal (pages mesurées à 1440, 1181, 821, 820, 740, 390, 340 px)
- [x] Processeur : pas plus que l'ancienne (12 s ON AIR, 4 services : fil principal 5,0 % contre 7,9 %)
- [x] Build : nouveaux fichiers ajoutés à `build/build.sh` (minification, mêmes commandes testées)
- [ ] Paquet .deb et image Docker complets, construits et ouverts

## 9. Nouveautés de la maquette A

- [x] Menu à gauche (réduit à des icônes sur écran étroit)
- [x] Colonne de droite : alarmes actives et événements récents (events.log), repliable
- [x] Carte des CU : un bloc par sous-canal, place libre
- [x] Services sur toute la largeur (bouton à droite de « Ajouter », Échap pour revenir, choix retenu)
- [x] Page Supervision (`#supervision`, en haut du menu ; dans « Plus » sur téléphone) : jauges rondes (capacité, processeur, mémoire, disque), cartes de comptage, émetteurs connectés avec leur débit réseau et le démarrage auto, carte des CU ; Services garde la capacité à côté du titre
- [ ] Services : bandeau des changements en attente seul au-dessus du tableau (à revoir ON AIR depuis Supervision)
- [~] Téléphone : onglets en bas (Services, Multiplex, Écoute, Alarmes, Plus), menu Plus, fiche d'un service, cartes à la place du tableau ; à essayer sur un vrai téléphone (iPhone, Android)
