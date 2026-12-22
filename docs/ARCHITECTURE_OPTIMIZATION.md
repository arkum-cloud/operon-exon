# Autopsie Technique & Blueprint d'Optimisation : Module Operon Exon

> **Statut** : Document de référence architectural  
> **Auteur** : Antigravity (Assistant Lab Hugo)  
> **Date** : 21 Novembre 2026  
> **Cible** : Conception et optimisation du futur module `operon-exon` (Operon Lab / Devbox)

---

## 1. Contexte & Problématique

Jusqu'à présent, **OpenCode / Exon** (l'interface d'agent IA exposée sur `https://agent.masterh.me`) tournait colocalisé à l'intérieur du conteneur Sysbox monolithique `devbox`.

Dans cette configuration :
- Un script de supervision bash (`entrypoint.sh`) maintenait en vie `opencode serve --hostname 0.0.0.0 --port 4096`.
- Le conteneur partageait ses ressources avec `dockerd` interne, `code-server` (VS Code web), les daemons PTY, les MCP servers et les processus de build/dev.
- Une limite cgroup stricte de **8 Go** (`mem_limit: 8g`, `memswap_limit: 8g`) était imposée par Docker Compose.

### Les Symptômes Observés en Production
1. **Boucle infinie de crashs (OOM Killer)** : Le kernel hôte tuait régulièrement le processus `opencode` avec un signal `SIGKILL (OOM-Kill)`, le tas anonyme RSS d'un seul tour dépassant 5 à 6 Go.
2. **Gels de l'Event Loop (State `Rl`)** : Le serveur consommait 100 % d'un cœur CPU, ne répondait plus aux requêtes HTTP (`Recv-Q` TCP saturé à 39+ requêtes bloquées), menant à des timeouts `504 Gateway Time-out` et des redémarrages intempestifs par le watchdog.
3. **Prolifération de processus fantômes** : Plus de 15 processus Node.js et Chromium headless restaient ouverts en arrière-plan sans libérer leur mémoire.
4. **Inflation massive de la base SQLite** : `opencode.db` a grimpé à plus de 240 Mo avec des dizaines de Mo de WAL, conservant des milliers d'anciens messages et des blobs de données obsolètes.

---

## 2. Autopsie Approfondie des 5 Goulots d'Étranglement

### Goulot n°1 : L'explosion mémoire du Streaming SSE, V8 ConsString & Diffs Toxiques

#### Le Mécanisme du Désastre
OpenCode utilise **Effect-TS** et le runtime Node/Bun pour sérialiser et streamer les messages, sessions et artifacts vers l'interface.

Deux déclencheurs majeurs d'explosion ont été identifiés au milliseconde près dans les logs noyau :
1. **Les payloads de streaming géants (SVG / Images)** : Lorsqu'un agent manipule 140 Ko de code SVG pur, V8 crée une arborescence de chaînes (`ConsString`). Chaque passe regex ou chunking SSE duplique des portions en mémoire, saturant le garbage collector.
2. **Le piège de la dernière session active chargée au boot de l'UI** :
   - L'autopsie du crash de 14:00:40 a révélé un pic de **11,42 Go de RAM RSS** (`anon-rss: 11420368 kB` tué par le kernel cgroup).
   - En analysant SQLite, nous avons découvert que la session la plus récente (`ses_e53642ddbffev0JYd0zvUJ1GW0`) accumulait **2 828 parts** et **734 messages**, dont un message contenant un diff git complet de **1,73 Mo d'un bundle JavaScript minifié** (`dist-public/assets/index-C0BbTM56.js`).
   - Dès qu'un navigateur se connecte sur `https://agent.masterh.me`, l'UI demande immédiatement le chargement de la dernière session active.
   - Le moteur Node/Effect-TS tente de désérialiser ce blob de 1,73 Mo en un graphe d'objets JavaScript. Les allocations récursives provoquent une fuite en chaîne dans le tas V8, faisant exploser la RAM de 500 Mo à plus de 11 Go en moins de 3 minutes !

```
Chunk SSE (1 Ko) ──> Concaténation V8 (ConsString) ──> Arborescence V8 non aplatie
                                                             │
                  140 Ko de SVG brut ────────────────────────┼──> Duplication regex/split
                                                             ▼
                                                    Spike RAM : 500 Mo -> 6.2 Go
                                                             ▼
                                                    cgroup OOM Kill (SIGKILL)
```

---

### Goulot n°2 : Multi-instanciation MCP & Processus Playwright zombies

#### Le Mécanisme
OpenCode charge les serveurs MCP configurés (`playwright`, `browse`, `grafana`, `stripe`) au niveau de la configuration globale (`~/.config/opencode/opencode.json`) ET au niveau de chaque sous-dossier de projet (`projects/*/.opencode/opencode.json`).

Conséquences directes :
- **Multiplication par N** : Si 4 projets ont été scannés ou ouverts par l'utilisateur, OpenCode démarre 4 à 8 processus Node.js indépendants exécutant `npm exec @playwright/mcp@latest`.
- **Zombies Chromium** : Chaque fois qu'une navigation Playwright était exécutée par un agent, un Chromium headless s'ouvrait (consommant entre 150 Mo et 400 Mo de RAM).
- **Absence d'auto-close natif** : Ni OpenCode ni l'adaptateur MCP ne fermaient le navigateur à la fin du prompt d'un utilisateur. Les navigateurs restaient résidents indéfiniment en RAM.

---

### Goulot n°3 : Blocage de l'Event Loop (Single Thread Monolith)

OpenCode est une application Node/Bun monothreadée sur son event loop principal.
Toutes les actions suivantes s'exécutaient sur le même thread :
- Réception des requêtes HTTP des utilisateurs (`/api/event`, `/path`, `/api/sessions`).
- Écoute des sondes de santé du watchdog.
- Traitement lourd des payloads d'artifacts (`POST /api/experimental/artifacts` avec des corps de 140 Ko).
- Notification des watchers de fichiers inotify sur des dizaines de milliers de fichiers de projets.

**Conséquence fatale** :
Lorsqu'un payload lourd était parsé, l'event loop était monopolisé pendant 15 à 30 secondes. Pendant cet intervalle, OpenCode ne traitait plus aucune requête réseau entrante (`Recv-Q` plein). Le watchdog d'`entrypoint.sh`, constatant qu'OpenCode ne répondait pas dans les 5 secondes, considérait le serveur comme mort et le tuait sauvagement avec `kill -9`.

---

### Goulot n°4 : Rétention nulle et fragmentation SQLite (`opencode.db`)

- OpenCode enregistre chaque delta, log d'outil, output de terminal et événement dans SQLite sans stratégie d'expiration.
- Avant notre premier nettoyage :
  - **3 791 vieux messages** et **62 sessions mortes** étaient conservés.
  - La base pesait 240 Mo, et le fichier WAL plusieurs dizaines de Mo.
  - Lors du boot d'OpenCode, la lecture de cet historique imposait une latence I/O et une surcharge mémoire initiale importante.
  - SQLite ne réduit jamais la taille physique de ses fichiers sans commande explicite `VACUUM`.

---

### Goulot n°5 : Absence de discipline d'assets chez les agents IA

Les agents LLM généraient de longs fichiers SVG ou des données base64 directement dans le corps de leur réponse ou dans les paramètres JSON des outils. Injecter 100 000 caractères de balises XML dans un contexte LLM :
- Brûle du quota de tokens inutilement.
- Fait saturer le parsing JSON côté serveur.
- Déclenche les mécanismes de fuite de mémoire V8 décrits au Goulot n°1.

---

## 3. Architecture Cible pour le futur Module `operon-exon`

Pour que le futur module `operon-exon` soit ultra-performant, indestructible et léger, il ne doit **plus** être un simple script bash lancé dans `devbox`. Il doit devenir un module Operon Lab dédié, découpé en services spécialisés.

### Diagramme d'Architecture Cible

```mermaid
flowchart TD
    subgraph Client
        Browser["Navigateur (agent.masterh.me)"]
    end

    subgraph Traefik["Traefik Reverse Proxy"]
        TR["Route SSL / Middleware Authelia"]
    end

    subgraph OperonExonPod["Stack Dédiée : operon-exon"]
        ExonCore["exon-core (Bun / OpenCode API)
        - Limite V8 Heap (--max-old-space-size=4096)
        - Ingestion out-of-band d'artifacts
        - Purge automatique SQLite"]
        
        ExonDB[(SQLite + LiteFS / WAL compacté
        /data/opencode.db)]
        
        MCPGateway["exon-mcp-gateway (Service Partagé)
        - Instance unique Playwright Browserless
        - Idle timeout 30s strict
        - Quotas process & mémoire (1 Go max)"]
        
        WatchdogSmarter["Sidecar Health & Metrics
        - Probe /healthz dédiée
        - Alerting avant OOM"]
    end

    subgraph DevboxContainer["Conteneur devbox (Isolé)"]
        Workspaces["Projets (/home/dev/projects)"]
        CodeServer["code-server (IDE)"]
        DockerInside["Dockerd Sysbox"]
    end

    Browser --> TR
    TR --> ExonCore
    ExonCore --> ExonDB
    ExonCore --> MCPGateway
    ExonCore -. Montage Volumes .- Workspaces
```

---

## 4. Principes Directeurs pour l'Optimisation Extrême

### 1. Découplage Exon vs Devbox
- `devbox` redevient strictement un environnement de code et de test (compilation, containers de test, IDE VS Code).
- `operon-exon` tourne dans son propre conteneur Docker avec son propre `compose.yaml` dans le repository Operon Lab.
- Les dossiers `/home/dev/projects` sont montés en volume partagé afin qu'Exon puisse lire et modifier les fichiers de dev sans partager le namespace des processus.

### 2. Gestion de la Mémoire V8 et Backpressure
Dans la commande de lancement du serveur Exon :
```bash
# Limiter strictement le tas V8 et activer le compactage agressif
NODE_OPTIONS="--max-old-space-size=4096 --expose-gc" bun run exon serve ...
```
- Implémenter dans le runtime un hook qui invoque `global.gc()` immédiatement après la fin d'un tour de session manipulant plus de 10 Mo de delta mémoire.

### 3. Ingestion "Out-of-Band" des Artifacts
**Règle d'or** : Ne JAMAIS faire transiter de gros blobs de données (fichiers SVG, JSON géants, images générées) dans le canal streaming SSE.
- L'outil côté agent doit écrire le fichier directement sur le disque (`/tmp/artifacts/<uuid>.svg`).
- L'événement envoyé à l'interface ne doit contenir qu'une référence légère :
  ```json
  {
    "type": "artifact_ref",
    "path": "/api/artifacts/<uuid>",
    "size": 138806,
    "mime": "image/svg+xml"
  }
  ```
- L'interface web télécharge l'artifact de façon asynchrone via une simple requête GET de fichier statique, libérant totalement le thread de l'agent.

### 4. Pool MCP Centralisé & Auto-Close Agressif
Ne plus jamais laisser chaque dossier instancier son propre binaire Playwright :
- Déployer un conteneur unique ou un daemon dédié de navigateur headless (ex: Browserless / Playwright Server).
- Configurer un idle-timeout universel : si aucune commande de navigation n'est reçue pendant **30 secondes**, la page Chromium et le contexte de navigation sont détruits.

### 5. Maintenance Automatique Native (Session Hygiene intégrée au Core)
Intégrer le script `devbox-clean` directement sous forme de tâche d'arrière-plan résidente dans Exon :
- **Purge horaire** : Fermeture de tous les PIDs orphelins liés à des sessions terminées.
- **Purge quotidienne** : Suppression des sessions inactives depuis plus de 7 jours et de leurs messages associés.
- **Compaction SQLite** : Exécution d'un `VACUUM` chaque dimanche matin ou dès que l'espace libre dans la base dépasse 30 %.

### 6. Garde-fous Prompt dans `AGENTS.md`
Conserver et renforcer la section de discipline de contexte :
- Interdiction stricte de dumper du SVG / Base64 dans les messages.
- Génération d'assets par scripts disques (`script/generate-*.mjs`).
- Compactage automatique (`/compact`) dès que le token count d'une session franchit 80k tokens.

---

## 5. Checklist d'Implémentation pour le futur Module Operon

- [ ] **Définition Compose `operon-exon`** : Créer le module dans le dépôt Operon avec allocation de 8 Go de RAM isolée.
- [ ] **Conteneurisation dédiée** : Image basée sur Node/Bun alpine ultra-légère avec uniquement les binaires nécessaires.
- [ ] **Daemon MCP isolé** : Configuration d'un proxy MCP unifié pour Playwright et les outils de diagnostic.
- [ ] **Stockage SQLite persistant** : Volume dédié pour `opencode.db` avec synchronisation WAL sûre.
- [ ] **Healthcheck robuste** : Remplacement du watchdog simpliste par un endpoint `/healthz` qui vérifie le lag de l'event loop.
- [ ] **Intégration Traefik & DNS** : Route propre `agent.masterh.me` avec gestion automatique des certificats SSL Let's Encrypt et authentification Authelia en amont.
