# Venezia TPL live

Mappa in tempo reale di autobus, tram e vaporetti ACTV di Venezia, con pannelli delle fermate e delle corse, pianificatore di percorso,
avvisi di servizio, avvisi di arrivo (notifiche), marea e preferiti. È una **PWA** (si installa come app) servita da un **server Node.js
senza database**, che gira gratis su Render oppure su un computer di casa.

Indirizzo pubblico: <https://veneziatpl.onrender.com> · Repository: <https://github.com/nickg1093/TPL-Venezia> · Versione candidata server e interfaccia **v34.2** (novità in [CHANGELOG.md](CHANGELOG.md), deploy manuale da verificare con `/api/about`) · Criteri permanenti per ogni aggiornamento: [CRITERI.md](CRITERI.md) · Stato del progetto, da leggere per primo in una nuova conversazione: [STATO.md](STATO.md)

---

## Indice

1. [Come funziona, in breve](#1-come-funziona-in-breve)
2. [Struttura del progetto: ogni file, cosa fa, come modificarlo](#2-struttura-del-progetto)
3. [Le funzioni dell'app, una per una](#3-le-funzioni-dellapp)
4. [Cosa resta salvato e dove (persistenza)](#4-cosa-resta-salvato-e-dove)
5. [API del server](#5-api-del-server)
6. [Configurazione: variabili d'ambiente](#6-configurazione)
7. [GitHub: workflow, rami, segreti, impostazioni](#7-github)
8. [Render: impostazioni del servizio](#8-render)
9. [Prove e test: comandi da digitare](#9-prove-e-test)
10. [Modifiche frequenti: ricette](#10-modifiche-frequenti)
11. [Pubblicare una nuova versione e tornare indietro](#11-pubblicare-e-tornare-indietro)
12. [Novità della v33](#12-novità-della-v33) · [v32](#novità-della-v32) · [v31](#novità-della-v31) · [v30](#novità-della-v30) · [v29](#novità-della-v29) · [v28](#novità-della-v28) · [v27](#novità-della-v27) · [v26](#novità-della-v26) · [v25](#novità-della-v25) · [v24](#novità-della-v24)
- Appendici tecniche: [A. GTFS statici](#a-gtfs-statici-perché-non-si-sovrascrivono-più) · [B. Regole del motore tempo reale](#b-eccezioni-e-contromisure-del-codice-elenco-dettagliato) · [C. Sicurezza](#c-sicurezza-securityjs-serverjs) · [D. Dati sul telefono e CDN](#d-dati-sul-telefono-e-cdn-ramo-dati) · [E. Orari per giorno e memoria](#e-orari-per-giorno-e-memoria-del-server-v28)

---

## 1. Come funziona, in breve

```
 FONTI ESTERNE                         SERVER (Node.js, server.js)                        TELEFONO / BROWSER (public/)
 ───────────────                       ─────────────────────────────                     ──────────────────────────────
 GTFS statici ACTV (zip) ──► data/gtfs ─► gtfsstore.js sceglie la versione ─► gtfs.js ─┐
 GTFS-Realtime ACTV (ogni 5 s) ─────────► live.js + tracker.js + turni.js + assign.js ──┼─► /api/* e flusso SSE ─► app.js (mappa,
 RSS ACTV + Telegram ───────────────────► avvisi.js (+ archivio GitHub, + AI facoltativa)│                          pannelli, pianificatore,
 Marea CPSM (dati.venezia.it) ──────────► tide.js                                       │                          preferiti, notifiche)
 Rete pedonale OSM (pedonale-*.txt) ────► percorso.js (RAPTOR) ─────────────────────────┘                          service worker sw.js
 Servizi Web Push (Google, Apple…) ◄──── watch.js + push.js (avvisi di arrivo)

 GitHub Actions «dati» ─► ramo «dati» (fermate, linee, tracciati, rete pedonale OSM in mattonelle) ─► CDN jsDelivr ─► telefono
                          (il server pubblica solo le impronte in /api/fissi: il telefono usa un file solo se coincide)   (salvati sul dispositivo;
                                                                                                                             percorsi a piedi calcolati lì)
```

- **Il server** legge i dati ACTV, li collega tra loro e risponde alle richieste. Non salva nulla su disco durante il funzionamento
  (su Render il disco è temporaneo): tutto ciò che deve durare sta in **GitHub** (GTFS e archivio avvisi) o **sul telefono** (preferiti,
  impostazioni, avvisi di arrivo attivi).
- **La pagina** (`public/`) è un'app a pagina singola: niente framework, moduli JavaScript nativi, Leaflet per la mappa, nessuno script
  di terze parti, CSP rigida.
- **GitHub Actions** scarica le nuove versioni dei GTFS (ogni 6 ore), archivia gli avvisi (ogni 20 minuti), prepara i dati fissi e la rete
  pedonale per i telefoni (ramo `dati`) e tiene sveglio il server.
- **Il telefono** tiene salvati fermate, linee, tracciati e la rete pedonale e li riscarica solo quando cambiano, dal **CDN** e non dal server
  (appendice [D](#d-dati-sul-telefono-e-cdn-ramo-dati)); i percorsi a piedi li calcola lui.

---

## 2. Struttura del progetto

### 2.1 Server (cartella principale)

| File | Cosa fa | Quando lo modifichi |
|---|---|---|
| `server.js` | Server web: instradamento delle richieste, tabella delle API (`API`), file statici in memoria, flusso SSE, avvio dei moduli. | nuova API, nuovo parametro, cambio di comportamento di un endpoint |
| `env.js` | Legge `.env.local` (solo in locale) prima di tutto il resto. | mai, di solito |
| `security.js` | Intestazioni di sicurezza (CSP, HSTS…), limiti di frequenza per IP, controllo dei token, validazione degli identificativi. | cambiare limiti (`LIMITS`) o la CSP |
| `live.js` | **Motore tempo reale**: legge i feed GTFS-RT, collega mezzi e corse, mantiene lo stato di ogni corsa, sceglie i GTFS per data (`dataFor`). | regole dei mezzi, frequenza di lettura |
| `tracker.js` | Stima dove si trova ogni corsa (fermata attuale, fase, arrivi previsti) fondendo GPS, previsioni e orario. | etichette «in arrivo/in fermata», stime |
| `assign.js` | Decide a quale corsa appartiene un mezzo (si segue ACTV, con controlli). | casi di mezzi associati male |
| `turni.js` | Mezzo molto in ritardo che di fatto fa la corsa successiva del suo turno. | regole dei turni |
| `motion.js`, `geo.js` | Velocità dai rilevamenti GPS; distanze e geometria comuni. | raramente |
| `schedule.js`, `calendar.js` | Orari programmati, passaggi alle fermate, calendario dei servizi (date di Venezia). | regole degli orari |
| `gtfs.js`, `gtfsstore.js`, `csv.js`, `zip.js`, `ids.js` | Lettura dei GTFS (zip in memoria), archivio e scelta della versione, collegamento degli identificativi feed ↔ GTFS. | formati nuovi di ACTV |
| `stopgroups.js`, `prossime.js`, `area.js` | Fermate equivalenti (stesso palo), fermate successive mostrate nei pannelli, area servita sulla mappa. | raramente |
| `mose.js` | **Stato del MOSE**: legge la tabella «Bocche di porto · Barriere · Stato» della pagina «Operatività M.O.S.E.» dell'Autorità per la Laguna di Venezia, la traduce in semafori, cache 4-10 min | se la pagina cambia struttura: `parse()` e `tests/mose.test.js` |
| `orari.js` | **Orari di un'altra data** («Programmato», percorso in un altro giorno): file per giorno sul CDN (generati dal workflow «dati» con questo stesso modulo) o, in riserva, lettura dallo ZIP dei soli tre giorni utili. Vedi sezione E. | formato dei file per giorno |
| `memoria.js` | **Protezione della memoria**: livelli ok / alto (400 MB) / critico (450 MB), cache liberate, lavoro pesante rinviato; tempo reale e notifiche mai toccati. | soglie (variabili `MEM_ALTO_MB`, `MEM_CRITICO_MB`) |
| `fissi.js` | **Dati fissi per i telefoni**: file di fermate, linee e tracciati per versione dei GTFS con impronta SHA-256 (`/api/fissi`, `/api/fisso`), lettura dell'indice del ramo `dati`. Usato anche dal workflow, così i byte coincidono. | formato dei file (cambiare anche `FORMATO`) |
| `percorso.js` | **Pianificatore** (algoritmo RAPTOR): soluzioni con cambi e tratti a piedi, preferenze, alternative; usa gli orari della data scelta. | parametri del calcolo (oggetto `C`) |
| `pedonale-laguna.txt`, `pedonale-terraferma.txt` | Distanze a piedi tra fermate sulla rete pedonale di OpenStreetMap (generate da `scripts/pedonale.js`). | dopo grandi cambi di fermate |
| `avvisi.js` | Avvisi di servizio: legge RSS ACTV e Telegram, riconosce linee, fermate, date ed eventi (aggiornamenti, ripristini, annullamenti). | regole di riconoscimento |
| `avvisi-archivio.js` | Legge l'archivio degli avvisi dal ramo `archivio-avvisi` di GitHub (sola lettura) e le interpretazioni AI. | raramente |
| `avvisi-ai.js` | Interpretazione AI facoltativa degli avvisi (Cloudflare Workers AI): prompt, schema, validazione. | prompt o regole di validazione |
| `watch.js`, `push.js` | Avvisi di arrivo e del viaggio guidato (ruoli esci/cambio/scendi): regole dei messaggi, ciclo di controllo, ripristino dopo un riavvio, invio Web Push cifrato (VAPID). | testi delle notifiche, tempi |
| `tide.js` | Marea CPSM: livello, tendenza, estremi, storia. | soglie e testi della marea |
| `meteo.js`, `meteo-parse.js` | **Meteo** (da Intranet-BIS): cicli di lettura indipendenti per Centro Maree (vento, pressione, temperatura aria e acqua, umidità), vePORTO (visibilità) e METAR LIPZ; ultima misura per sensore in RAM, niente storico. | fonti, soglie di freschezza, decodifica |
| `flusso.js` | Flusso SSE dei mezzi: elenco completo all'apertura, poi solo le differenze, compresso. | raramente |
| `feedaudit.js` | Diagnosi dei feed GTFS-RT (riservata). | mai |
| `avvia-windows.bat`, `avvia.command`, `avvia.sh` | Avvio con doppio clic in locale (Windows, macOS, Linux). | mai |

### 2.2 Interfaccia (`public/`)

| File | Cosa fa |
|---|---|
| `index.html` | Struttura della pagina: mappa, controlli, schede (marea, avvisi, preferiti, informazioni), pannello con la linguetta dei comandi, barra in basso. Testi legali e privacy. |
| `css/app.css` | Tutto lo stile. In testa le variabili (colori dei due temi, misure); in fondo le sezioni **v24** (scala, linguetta, preferiti, pianificatore) e **v25** (scheda «tutto a piedi»). |
| `js/app.js` | App principale: mappa e mezzi in movimento, ricerca, pannelli fermata/zona/corsa, navigazione tra pannelli e tasto «indietro», mezzi «?», collegamento di tutti i moduli. |
| `js/nav.js` | Tasto e gesto **«indietro»** del sistema: una voce di cronologia per ogni livello aperto. |
| `js/percorso.js` | Pianificatore lato telefono: punti di partenza/arrivo, quando, opzioni, soluzioni, dettaglio, disegno sulla mappa. |
| `js/viaggio.js` | Viaggio guidato («In viaggio», notifiche, schermo acceso, tempo reale della corsa che conta), «I miei viaggi», proposta esatta (firma, link, riapertura), testo da condividere, posizione a fasi. |
| `js/orarioggi.js` | **Orari programmati di oggi senza rete** (v33.12): file per giorno del CDN salvati sul telefono e partenze calcolate quando il server non risponde (README §12). |
| `js/fissi.js` | **Dati fissi sul telefono**: fermate, linee e tracciati salvati nella cache del sito (`tpl-fissi-1`), scaricati dal CDN con controllo dell'impronta, o dal server. Restituisce gli stessi dati dei vecchi `/api/stops`, `/api/routes`, `/api/shapes`. |
| `js/pedoni.js` | **Percorsi a piedi**: rete pedonale in mattonelle caricate quando servono, aggancio dei punti alla strada, ricerca del percorso (Dijkstra/A*). Puro, senza import (provato anche con `node --test`). |
| `js/acqua.js` | **Acqua alta**: regole pure (quote stimate delle calli, passerelle posate, stagione, MOSE, metri bagnati di un tratto, costo per il percorso). Provato con `node --test`. |
| `js/livelli.js` | Pulsanti **Mezzi sulla mappa** e **Livelli della mappa** (menu compatti), scaricamento su richiesta di `/acqua/*.json`, disegno di allagamento e passerelle. |
| `js/camminata.js` | Collega `pedoni.js` al CDN e al pianificatore (con l'acqua alta, v33): distanze verso le fermate vicine e percorsi da disegnare, entro 30 minuti a passo svelto; se la rete non c'è, linea d'aria come prima. |
| `js/fav.js` | Memoria dei preferiti (fermate e percorsi), copia di sicurezza (esporta/importa). |
| `js/favs.js` | Pannello **Preferiti** (stella in basso a destra): schede Fermate/Percorsi, modifica, copia. |
| `js/notify.js` | Avvisi di arrivo sul telefono: permessi, iscrizione push, elenco attivo, ripristino dopo un riavvio del server. |
| `js/avvisi.js`, `js/tide.js`, `js/info.js` | Finestre Avvisi, Marea e Informazioni. |
| `js/zones.js` | Zone di fermate (pali dello stesso luogo, es. Piazzale Roma A, B, C…). |
| `js/locate.js` | Posizione GPS (solo su richiesta, resta sul telefono). |
| `js/guida.js` | Guida interattiva della prima apertura e delle novità (`GUIDA_VER`, campo `since` dei passi). |
| `js/pwa.js`, `sw.js`, `manifest.webmanifest` | Installazione come app, service worker (cache e notifiche), scorciatoie dall'icona. |
| `js/theme-init.js` | Tema chiaro/scuro prima del primo disegno; altezza reale dello schermo e tastiera aperta. |
| `js/util.js` | Funzioni comuni: testo sicuro (`esc`), icone (`icon`), mattonelle delle linee (`badge`), colori, etichette di stato, `api()`. |
| `icons/sprite.svg` | **Tutte** le icone dell'interfaccia (`<symbol id="i-nome">`). Icone dell'app: i PNG nella stessa cartella. |

### 2.3 Altre cartelle

| Cartella | Contenuto |
|---|---|
| `data/acqua/` | Dati di partenza dell'acqua alta (v33): `passerelle-atlante.json` (tabella ufficiale delle passerelle con i capi dei percorsi) e `quote-riferimenti.json` (curva ufficiale del suolo allagato, punti noti, zone del modello, griglia del rilievo e fonte/licenza del rilievo RAMSES), con le fonti. |
| `dati-passerelle/` | **Solo sul computer** (in `.gitignore`): i 10 PDF dell'Atlante passerelle (Centro Maree), letti da `scripts/atlante/` (v33.10). |
| `data/acqua/passerelle-tavole.json` | Tracciati delle passerelle georeferenziati dalle tavole dell'Atlante, verificati (v33.10). |
| `dati-ramses/` | **Solo sul computer, mai su GitHub** (in `.gitignore`): `curve-livello-shp.zip` (rilievo RAMSES, «Fonte informativa: Insula spa», ~333 MB), letto da `genera-acqua.js --ramses` (v33.7). |
| `public/acqua/rilievo/` | Tessere delle quote misurate prodotte da `genera-acqua.js --ramses` (v33.8), pubblicabili con «Fonte informativa: Insula spa» (condizioni d'uso del sito di Insula). Senza la cartella l'app usa la stima. |
| `public/acqua/` | File per i telefoni generati da `scripts/genera-acqua.js` (~16 kB compressi): per la prova in locale; poi andranno sul ramo `dati`. |
| `data/gtfs/<nav\|aut>/` | Archivio dei GTFS statici (`<inizio validità>_<hash>.zip`), aggiornato dal workflow. `data/actv_*.zip` sono versioni storiche ancora usate per le date vecchie: **non cancellarle**. |
| `scripts/` | `update-gtfs.js` (scarica i GTFS), `archivia-avvisi.js` e `interpreta-avvisi.js` (workflow degli avvisi), `pedonale.js` (distanze a piedi tra fermate), `genera-dati.js` e `pedoni-core.js` (file del ramo `dati`: dati fissi e rete pedonale in mattonelle, con il segno «ponte»), `genera-acqua.js`, `acqua-core.js` e `ramses-core.js` (dati dell'acqua alta, v33; quote misurate dal rilievo RAMSES, v33.7), `vapid-keys.js` (chiavi delle notifiche). |
| `tests/` | Prove automatiche (`*.test.js`, `node --test`), feed simulato (`fakefeed.js`), prove dell'interfaccia (`ui/run.py`, Playwright). Per la skill Alexa: `alexa-*.test.js` e `alexa-fixtures.js`. |
| `alexa/` | **Skill vocale Alexa «Venezia TPL»** (indipendente, non ufficiale): logica in Node (`skill.js` e moduli), funzione Lambda gratuita (`lambda/`), modello di interazione italiano e manifesto (`skill-package/`), generatore del modello (`scripts/`). Riusa le API di questo server senza duplicare dati. Guida completa: `alexa/README.md`; stato e decisioni: `alexa/STATO.md`. |
| `.github/workflows/` | `update-gtfs.yml`, `archivio-avvisi.yml`, `dati.yml`, `keepalive.yml` (vedi [7](#7-github)). |

---

## 3. Le funzioni dell'app

### 3.1 Mappa e mezzi
- Simboli: **cerchi** = battelli, **mattonelle** = bus e tram, colori della linea. Bordo tratteggiato = posizione da orario; grigio = mezzo non associato a una corsa.
- Il mezzo si muove lungo il tracciato tra due rilevamenti, senza mai superare l'ultimo punto ricevuto (nessuna posizione inventata).
- **Mezzi senza linea («?»)**: mezzi che il feed ACTV non associa a nessuna linea. Sono **nascosti** di norma; l'interruttore nel menu
  **Mezzi sulla mappa** li mostra, **grigi e trasparenti**. La scelta resta sul telefono (`tpl.mezziSenzaLinea`). Codice: `isUnk`, `showUnk` in `app.js`.
- Pulsanti a destra (v33): **Mezzi sulla mappa** · **Livelli della mappa** | ricerca · posizione · tema | avvisi · marea · installa.
  *Mezzi*: menu con Navigazione, Automobilistico, Mezzi senza linea (punto sul pulsante se un filtro è diverso dal solito).
  *Livelli*: **Allagamento della città** (stima, solo su calli, fondamenta e campi della rete pedonale, blu più scuro dove l'acqua è più alta;
  ponti asciutti; con la mappa lontana, zoom sotto 13, non si disegna e una nota invita ad avvicinarla) e **Percorsi su passerelle** (posati
  alla quota di marea, tratteggiati se il tracciato è indicativo), all'ora scelta: *Adesso*, *Colmo previsto* o l'ora del cursore nel grafico della marea.
  Automatici (si accendono da soli dalla marea in città di +80 cm; passerelle solo dal 15 settembre al 30 aprile) o accesi/spenti a mano
  (`tpl.livelli`). MOSE programmato o alzato e previsione oltre 110 cm: in città si conta al massimo +88 cm, con una nota. Oltre +120 cm: avviso
  che alcuni tratti delle passerelle possono essere sommersi. Esc e «indietro» chiudono i menu. Dettagli: appendice D, «Acqua alta». In basso a destra: **preferiti** (stella),
  avvisi di arrivo attivi (campanella, solo se ce ne sono), informazioni («i»).
- Il pulsante **«Percorso»** sta sopra i crediti della mappa all'apertura; quando i crediti si riducono (dopo 5 secondi o alla prima mossa) scende al bordo.

### 3.2 Pannello fermata, zona e corsa
- **Linguetta dei comandi**: preferito, condividi, percorso da qui, avviso di arrivo, segui il mezzo e chiudi stanno in una linguetta **fuori dal
  pannello** (a destra su schermi larghi, sopra il bordo sul telefono). Il **nome** resta su **una riga**: se non entra scorre avanti e indietro.
  La parte di mappa coperta dalla linguetta è esclusa quando l'app centra un mezzo o una fermata (`freeBox` in `app.js`).
- Righe dei passaggi (tre righe): destinazione · **fermate successive** (scorrono di continuo verso sinistra se non entrano, `ticker`) ·
  pontile/corsia, stato e mezzo (**avanti e indietro** se non entra, `marquee`). Con «riduci movimento» del sistema non scorre nulla.
- Viste «Orario» e «Per linea», «Partiti da poco», campanella per l'avviso di arrivo su ogni passaggio, avvisi di servizio in cima.

### 3.3 Navigazione e tasto «indietro»
Ogni livello aperto (pannello, pannello precedente, pagine del pianificatore, avvisi, marea, preferiti, informazioni, ricerca, scelta sulla mappa)
ha una voce nella cronologia del browser (`nav.js`). Il **tasto o gesto «indietro»** del telefono (e il tasto **Esc** sul computer) chiude il livello
più in alto o torna al pannello precedente; con nulla aperto esce dall'app. L'ordine è in `backOne()`, il conteggio dei livelli in `levels()` (`app.js`).
**Uscita per sbaglio** (v31): nell'app installata (Android, computer) con nulla aperto il primo «indietro» mostra «Premi di nuovo «indietro» per
uscire» e il secondo esce. La voce di protezione si aggiunge solo al primo tocco (Chrome e Safari saltano le voci aggiunte senza un gesto) e dopo
l'avviso si riaggiunge solo al tocco successivo: chi preme di nuovo esce sempre. Nel browser normale e sull'iPhone (nessun gesto «indietro»
nell'app installata) nessuna protezione.

### 3.4 Pianificatore di percorso
- **Quando**: interruttore *Adesso · Partenza · Arrivo*; con un orario scelto compaiono **giorno** e **ora**. Le date ammesse sono quelle coperte
  dai GTFS in archivio (le stesse della modalità *Programmato*, `/api/dates`) e per ogni data si usano **gli orari di quella data**
  (`plannerGtfs` in `server.js` → `live.dataFor`): stesso motore di caricamento della modalità Programmato.
- **Opzioni** (salvate sul telefono): *Mezzi* in cima (Navigazione · Automobilistico, almeno uno), *Cosa conta di più* (Arrivare prima ·
  Camminare meno · Meno cambi) e *Andatura* (Con calma · Normale · Svelta). Le vecchie impostazioni si convertono da sole; i vecchi parametri dei link restano accettati.
- **Giorno e ora** (v29, `public/js/scegli.js`): calendario e orologio dell'app al posto dei selettori del browser (anche nella modalità
  Programmato): stesso aspetto ovunque, icone con il contrasto del tema, sempre dentro lo schermo (foglio dal basso sul telefono; sul computer
  sotto, sopra o accanto al campo, dove c'è posto). Esc chiude, frecce tra i giorni; i giorni senza orari sono disattivati.
- **Soluzioni** (v29): la *consigliata* in evidenza in cima. Sotto ogni scheda gli **altri orari dello stesso percorso come pulsanti** (uno tocco
  apre quella partenza); sotto la consigliata **«Simili, con altre linee»**: una riga ciascuna con la differenza in minuti (caricate subito con
  `/api/percorso-simili`, già pronte quando si apre la consigliata); poi «Altre soluzioni». **«Mostra soluzioni più tardi»** (con «arrivo entro»:
  «che arrivano prima») AGGIUNGE in fondo le soluzioni successive, senza cambiare l'orario scelto né togliere quelle già mostrate.
- **Orari di un altro giorno in caricamento**: proposte, partenze della fermata e mezzi della modalità Programmato di un altro orario o giorno
  si tolgono subito; resta un avviso chiaro («Carico gli orari di mar 24/11…») al centro del pannello o della mappa, finché sono pronti.
- Avvisi sui cambi in frase intera, con fermata e linea:
  *a rischio* («Cambio a Rialto con 1 solo minuto di margine: basta un piccolo ritardo per perdere la linea 2») e, in tempo reale, *non riesce*
  («Con i ritardi di adesso arrivi a … dopo la partenza della linea …: guarda le altre soluzioni»); nel dettaglio il margine di ogni cambio.
- **Attesa sempre visibile** (v29): barra animata sul bordo del pannello e della barra in basso durante i caricamenti, anche tra un tentativo
  e l'altro; nel pianificatore il motivo (es. «Carico gli orari del giorno scelto: la prima volta può volerci fino a un minuto»).
- **Parametri del calcolo** (`percorso.js`, oggetto `C`), tutti in un posto:

  | Parametro | Valore | Cosa fa |
  |---|---|---|
  | Costo percepito, partenza «alle»/adesso | arrivo + 0,25 × durata + TP × cambi + (WW − 1) × secondi a piedi | prima conta arrivare presto; 4 minuti di viaggio in più valgono 1 minuto di arrivo |
  | Costo percepito, «arrivo entro» | − partenza + 0,25 × durata + TP × cambi + (WW − 1) × secondi a piedi | prima conta partire tardi; la durata conta sempre |
  | Arrivare prima (predefinita) | TP 8 min, WW 1,5 | un cambio vale 8 minuti, un minuto a piedi 1,5 |
  | Camminare meno | TP 8 min, WW 3, cambi a piedi ≤ 10 min | il mezzo si propone anche se a piedi si farebbe prima |
  | Meno cambi | TP 20 min, WW 1,5 | meglio aspettare il diretto |
  | Passo normale | 4,5 km/h in laguna, 4,8 km/h in terraferma | ponti, scale e folla a Venezia |
  | Andatura con calma / svelta | tempi a piedi × 1,3 (+2 min per ogni cambio) / × 0,8 | ≈ 3,5 / 5,6-6 km/h |
  | Tempo per salire (v29) | nessuno fisso: contano i tempi a piedi dell'andatura; con calma almeno 2 min per ogni cambio | prima 1 min autobus e tram, 2 battello |
  | Coincidenza a rischio (v29) | cambio con meno di 2 min di margine | proposta lo stesso, segnata, e costa 5 minuti in più nel confronto |
  | Cambi | al massimo 4 (5 corse); a piedi tra due mezzi ≤ 15 min | |
  | Fermate di partenza e arrivo | entro 1,5 km in linea d'aria (× 1,3), o fino a 3,5 km misurati lungo le strade dal telefono | |
  | Tutto a piedi | fino a 40 min lungo la rete pedonale | se arriva prima, i mezzi con cambi o tanta strada a piedi non si propongono |
  | Proposte | 5 al massimo, una per «famiglia» (stesse linee e fermate), con gli altri orari | etichette Consigliata · Arrivo prima / Parti più tardi · Meno cambi · Meno a piedi |
  | Proposte inutili | tolte se un'altra costa almeno 30 s meno ed è almeno altrettanto buona in partenza e arrivo (±2 min) | |
  | Partenza «alle» | tolte le proposte che arrivano più di 30 min dopo la prima (50 con Camminare meno / Meno cambi) | |
  | «Arrivo entro» | ultima partenza utile per bisezione al minuto, poi le partenze una per una nella mezz'ora prima; tolte le proposte che partono più di 25 min prima dell'ultima utile; «entro le 9:00» comprende chi arriva alle 9:00 | |
  | Fermata più comoda (v28) | dopo il calcolo, sulle stesse corse: salita con meno strada e partenza più tardi, cambi con meno strada (a parità più tempo per cambiare), discesa con meno strada | prima si poteva salire a una fermata lontana per una corsa che passava poco dopo sotto casa |
  | Orizzonte | viaggi fino a 5 ore; in tempo reale anche corse fino a 30 min prima (in ritardo) | |
- **Sul telefono**, mentre si scelgono partenza, arrivo e opzioni il pianificatore occupa **tutto lo schermo** (la tastiera non copre nulla e la barra in
  basso si toglie); con le soluzioni torna un foglio in basso e la mappa mostra il percorso. «Scegli sulla mappa» lo toglie di mezzo.
- **Mezzi sulla mappa**: con il pianificatore aperto si vedono **solo i mezzi delle corse della soluzione mostrata** (la prima dell'elenco o quella
  aperta); per un orario futuro i mezzi compaiono quando le corse entrano in servizio. Chiudendo il pianificatore tornano tutti.
- **Riapertura** (v29): entro 30 minuti il pianificatore si riapre com'era (punti, orario, soluzioni aggiornate); dopo, o alla prima apertura
  della pagina, si apre pulito (da «la mia posizione», «Adesso»). Gli **ultimi 5 percorsi** restano tra i suggerimenti («Percorsi recenti»,
  solo sul telefono; «la mia posizione» senza coordinate).
- **Preferiti e condivisione**: il percorso preferito salva solo partenza e arrivo, mai l'orario (si riapre sempre con «Adesso»); il link
  condiviso porta anche l'orario se ne è stato scelto uno (`quando=partenza|arrivo&ora=HHMM&data=AAAAMMGG`), così chi lo apre vede lo stesso
  viaggio; «la mia posizione» non si condivide mai.
- **Percorsi preferiti**: stella nella linguetta; nel pannello Preferiti (scheda Percorsi) si possono **rinominare** («Casa → Lavoro»), riordinare ed eliminare.
- Tempo reale per le partenze di adesso, orari programmati per gli altri orari; «a piedi» sulla rete pedonale OSM.
- **A piedi lungo le strade** (v25): dal punto di partenza (posizione o punto sulla mappa) alle fermate vicine e dalle fermate all'arrivo il telefono
  misura la distanza **lungo calli, ponti e marciapiedi** (fino a 30 minuti a passo svelto, circa 3 km) e la manda al server al posto della linea
  d'aria (`~r`); anche «tutto a piedi» (`piedi=…&piedir=1`). I tratti a piedi sulla mappa seguono le strade e nel dettaglio ne compare la lunghezza;
  la scheda «A piedi: circa …» si tocca per vedere il percorso. La posizione non esce dal telefono. Senza rete pedonale (CDN irraggiungibile,
  browser senza HTTPS) tutto funziona come prima, in linea d'aria.

- **Dopo aver scelto una soluzione** (v30, `public/js/viaggio.js`). Nel dettaglio:
  - **Inizia il viaggio** (solo se la soluzione parte entro 2 ore, o è partita da meno di 10 minuti): notifiche per ogni momento — *esci*
    (preavviso = minuti a piedi + 2), *cambio* (minuti a piedi + 3), *scendi* (2 minuti prima) — che si sostituiscono l'una con l'altra (una
    sola notifica «In viaggio» per volta). Con l'app davanti, schermata **In viaggio**: cosa fare adesso con il conto alla rovescia, le tappe
    fatte e da fare, cambio a rischio segnalato già a bordo, corsa soppressa, «Ricalcola da qui», «Termina viaggio» (due tocchi). Lo schermo
    resta acceso (Screen Wake Lock, si può spegnere). Il pulsante «Percorso» sulla mappa diventa «In viaggio · Esci tra 3 min» e riporta alla
    schermata; toccare una notifica la apre. Il viaggio finisce da solo 20 minuti dopo l'arrivo.
  - **In secondo piano** nessun browser lascia lavorare una pagina web: lì lavorano le notifiche (Web Push), anche a schermo spento. iPhone e iPad:
    con l'app installata sulla schermata Home (iOS 16.4 o successivo). Senza Web Push le indicazioni arrivano finché l'app resta aperta (detto chiaramente).
  - **Salva viaggio** (soluzioni future): «**I miei viaggi**», in cima ai suggerimenti del pianificatore, separati dai preferiti (che sono luoghi e
    percorsi senza orario). Al massimo 10, sul telefono, cancellati da soli dopo l'arrivo; vicino alla partenza compare «Inizia il viaggio».
  - **Proposta esatta (v33.2)**: viaggio salvato e link condiviso portano la **firma della soluzione scelta** (corse in ordine, giorno, partenza e
    arrivo, famiglia e linee: parametri `sol`, `fam`, `rotte`, `arr` oltre a `da`, `a`, `quando`, `ora`, `data`). Alla riapertura: se la partenza è
    già passata, messaggio «già partita» e soluzioni di adesso; entro 90 minuti ricerca «Adesso» (tempo reale), più avanti all'orario della proposta;
    la proposta si cerca tra le soluzioni e poi tra gli altri orari dello stesso percorso (`/api/percorso-simili`) e si apre **direttamente nel
    dettaglio**; se non c'è più, messaggio chiaro sopra le soluzioni migliori (mai una schermata vuota). Il link letto è controllato campo per campo:
    se è manomesso si apre il tragitto normale. Con una proposta aperta anche il pulsante di condivisione in alto condivide la proposta.
  - **Percorso preferito** (stella): solo partenza e arrivo, si apre sempre con «Adesso».
  - **Condividi** (v33.2): testo ordinato con il simbolo del mezzo (⛴️ battello, 🚌 bus, 🚊 tram, 🚝 People Mover, 🚶 a piedi), linea tra parentesi
    quadre, orari di salita e discesa, cambi, fermate e il link «Apri questa proposta». Il **calendario è stato tolto** (v33.2: niente `/api/ics`, niente `ics.js`).
  - **Posizione durante il viaggio** (v33.2): il GPS si accende solo a piedi verso la fermata (5 minuti prima di uscire), nei cambi a piedi e
    negli ultimi minuti prima di scendere (distanza dalla fermata), con `maximumAge` 15 s; è spento a bordo, a fine viaggio e con l'app nascosta.
    Si accende da solo solo se il permesso è già concesso o dal tocco su «Inizia il viaggio» / sull'interruttore; la posizione non esce dal telefono.
    La schermata dice se è accesa o in pausa e perché, e spiega che con lo schermo spento o l'app chiusa lavorano le notifiche del server.
  - **Alternativa più veloce** (v33.2): con l'app davanti, solo se c'è un problema vero (corsa soppressa, cambio perso con i tempi aggiornati,
    arrivo in ritardo di 8 minuti o più), al massimo una ricerca ogni 3 minuti: se una soluzione da dove sei fa arrivare almeno 6 minuti prima (o il
    viaggio non regge più), compare un riquadro discreto «Trovata alternativa più veloce»; il viaggio non cambia finché non lo tocchi.
- **Scelta delle soluzioni (v33.1, 19/11/2026)**: oltre 10 minuti a piedi in tutto ogni minuto in più pesa un minuto in più; a costi equivalenti
  (meno di 1 minuto) si consiglia chi ha meno cambi, poi meno strada a piedi, e il diretto non si scarta; in tempo reale la *consigliata* resta la
  stessa famiglia agli aggiornamenti se costa al massimo 3 minuti più della migliore (memoria del server: 500 tragitti, 10 minuti). Cambi tra
  servizi diversi (bus/tram/People Mover ↔ battello: P.le Roma, Ferrovia, Lido, Tronchetto) «a rischio» sotto i 3 minuti di margine e
  **irrealistici** sotto 1 minuto (pesano come 4 coincidenze a rischio: restano tra le proposte, segnati, ma non sono la consigliata se c'è altro);
  una corsa di meno di 3 minuti in una soluzione con cambi costa 2 minuti in più.
  - *Adesso*: corse **soppresse** e **fermate saltate** del feed non si propongono; le corse in ritardo ancora raggiungibili sì, con l'orario
    previsto (anche quando il pannello della fermata non ha la riga); niente proposte che chiederebbero di essere già partiti; una coincidenza già
    persa con i tempi aggiornati compare solo se non c'è altro.
  - *Partenza alle*: le regole sopra (prima combinazione sensata, niente attese inutili ai cambi: a parità d'arrivo vince chi parte dopo).
  - *Arrivo entro* (v33.2): oltre all'ultima partenza utile con tutti i cambi, si cercano le ultime partenze **senza cambi** e **con un cambio**;
    restano proposte le soluzioni fino a 40 minuti prima dell'ultima partenza (60 per chi ha meno cambi o 5 minuti in meno a piedi). Ogni proposta ha
    il **margine** sull'orario chiesto (`margine`, minuti): sotto i 5 minuti o con un cambio stretto è «**al limite**» (`limite`), mostrata con
    «Arrivo al limite (margine 2 min): un piccolo ritardo può farti arrivare dopo le HH:MM»; le altre «Arrivi N min prima delle HH:MM».
    Una coincidenza a rischio pesa 15 minuti invece di 5; «troppo presto» si misura dall'ultima partenza **sicura**, così una
    partenza al limite non fa sparire le soluzioni sicure di poco prima.
  - *Proseguire sullo stesso mezzo al capolinea*: **rinviato** (nei GTFS ACTV `block_id` è vuoto e il tempo reale non dice la corsa successiva del mezzo).
  - **Avvisi di servizio sulla soluzione**: quelli delle sue linee e fermate **nel giorno e nelle ore del viaggio** (con periodo: se si sovrappone;
    senza periodo, es. guasti: solo se in corso e il viaggio parte entro 3 ore; sciopero: tutti i viaggi del periodo). Una riga sulla scheda, l'elenco
    nel dettaglio. Un avviso che riguarda solo un pontile o una fermata (`ambito: 'fermate'`, es. «sospesa la fermata di Crea») vale solo se la
    soluzione sale o scende lì, non per tutte le soluzioni con quella linea. Il server pubblica gli avvisi in corso e quelli dei prossimi 3 giorni.
  - **Marea**: con tratti a piedi nella città storica (Giudecca e Murano comprese) e marea in città di almeno 90 cm nelle ore del viaggio (o MOSE
    che la limita), una nota con il livello e lo stato del MOSE. Usa i dati della marea già sul telefono (previsione fino a circa 18 ore).
  - **Acqua alta nei tratti a piedi** (v33): con la marea in città da +80 cm all'ora del tratto (partenza o arrivo della corsa precedente) e i dati
    dell'acqua sul telefono, il percorso a piedi evita le calli allagate senza passerella (un metro con l'acqua vale 8 metri nel confronto, ma resta
    possibile se non c'è altra strada) e usa le passerelle posate; le distanze mandate al server sono i metri veri del giro scelto. Nel dettaglio di
    ogni tratto: «su passerella …» o «acqua possibile per circa … m, fino a ~… cm (stima)»; sulla mappa in blu le parti con acqua e nel colore delle
    passerelle quelle su passerella. Senza dati, fuori modello o con la marea bassa: tutto come prima. Calcolo solo sul telefono.

### 3.5 Preferiti
Stella in basso a destra → pannello con schede **Fermate** e **Percorsi**. Un tocco apre; **Modifica** per riordinare, rinominare (percorsi) ed eliminare;
**Salva una copia** scarica un file JSON; **Ripristina** lo rilegge e lo **unisce** a quelli presenti (cambio di telefono o di browser).

### 3.6 Avvisi di arrivo (notifiche)
Campanella su un passaggio o nel pannello della corsa → scelta del preavviso (2, 5, 10, 15 min). Notifica di sistema anche ad app chiusa (Web Push);
dove non c'è Web Push (iPhone senza app installata) l'app aperta mostra i messaggi. Dopo un **riavvio o un aggiornamento del server** il telefono
ripresenta da solo gli avvisi attivi (`/api/watch/restore`), all'apertura dell'app, al ritorno in primo piano e quando il flusso si ricollega.
- **Deploy e riavvii su Render** (v31): Render avvia la nuova istanza, le passa il traffico e manda SIGTERM alla vecchia 60 s dopo; la vecchia
  passa allora tutti gli avvisi attivi alla nuova tramite l'indirizzo pubblico (`/api/watch/handoff`, firmato con una chiave derivata da
  `VAPID_PRIVATE_KEY`, stato completo: niente conferme ripetute). Se non riesce (riavvio senza nuova istanza, errore grave) manda a ogni dispositivo
  una notifica «avvisi in pausa: apri l'app per riattivarli»; aprendo l'app il telefono li ripresenta.
- **Ogni push mostra una notifica** (v30.1): Safari revoca l'iscrizione dopo 3 push senza notifica; con l'app davanti la notifica è senza suono.
- **Notifiche perse** (v31): con avvisi attivi, se il telefono non può più riceverli (permesso tolto, iscrizione revocata) una barra lo dice e
  «Riattiva» (dentro il tocco, come vuole Safari) passa gli avvisi alla nuova iscrizione (`/api/watch/restore` aggiorna l'iscrizione con il token).
- **Alla riapertura** gli avvisi attivi si rileggono dalla memoria del telefono (difetto corretto nella v31: dalla v24 la lista ripartiva vuota).

### 3.7 Avvisi di servizio, marea, modalità Programmato, guida, link
- **Avvisi**: sito ACTV + Telegram, collegati a linee e fermate (bordo rosso sulla mappa, «!» nei pannelli); archivio storico nel ramo `archivio-avvisi`.
- **Sciopero** (v33.3): l'avviso di sciopero (`effect: 'strike'`) porta `sciopero: { inizio, fine, da, fino, fasce, link }` (`avvisi.js`, `strikeMeta`):
  finestra di evidenza **da 8 ore prima dell'inizio alle 05:00 del giorno dopo** (ripresa con le prime corse del mattino, come nei comunicati
  ACTV); in elenco resta «in corso» fino alle 05:00; **fasce garantite** lette solo dalle frasi con «garantit…» del comunicato o del messaggio
  Telegram; **link ufficiali** (comunicato ACTV, messaggio Telegram, altre pagine o PDF ACTV citati) solo dai domini ACTV/Telegram (gli
  indirizzi brevi come bit.ly si scartano). Sul telefono: **scheda all'accesso** (corse non regolari, orari programmati, non tutte le corse
  garantite, fasce, link in una nuova scheda) che si chiude con «Ho capito», la X, Esc, «indietro» o un tocco fuori, e **non si ripropone**
  (memoria `tpl.sciopero`) finché il comunicato non cambia o per 6 ore; **pulsante «Sciopero»** sopra «Percorso» (stessa larghezza e altezza,
  segue i suoi spostamenti e si nasconde quando lui non si vede: pannello aperto sul telefono, tastiera, scelta sulla mappa), rosso ad alto
  contrasto nei due temi, con un lampeggio discreto spento da «riduci movimento»; **avvertenza** nei pannelli fermata/corsa e nel pianificatore
  (elenco e dettaglio) quando gli orari cadono nella finestra dello sciopero. Nessuna richiesta in più al server: i dati sono in `/api/avvisi`.
  **Giorno dello sciopero (v33.4)**: i messaggi Telegram successivi al comunicato (aggiornamenti «+++ aggiornamento +++», corse aggiuntive,
  effettuate o soppresse, risposte a un messaggio dello sciopero) **restano dentro l'avviso** (`sciopero.aggiornamenti`, dal più recente) e
  non lo sostituiscono più: titolo, fasce e **link al comunicato ACTV** (sempre il primo) restano quelli dell'avviso principale. L'avviso si
  toglie solo per **revoca, annullamento, differimento, rinvio o precettazione** scritti nel messaggio (`STRIKE_STOP_RE`).
- **Marea**: livello CPSM, tendenza, prossimi estremi, grafico con cursore.
- **Programmato** (barra in basso): posizioni e orari di un altro giorno o di un'altra ora, con riproduzione accelerata.
- **Guida**: alla prima apertura e, dopo un aggiornamento, solo le novità (`guida.js`, `GUIDA_VER = 'v31'`).
- **Link condivisibili**: `?fermata=nav:5013`, `?zona=…`, `?corsa=nav:…`, `?da=…&a=…`; scorciatoie `?apri=percorso|vicine|preferiti|viaggio`.

### 3.8 Scala della grafica
La dimensione di base del testo segue lo schermo: 16 px da circa 720 px di larghezza, in proporzione fino a 14 px sui telefoni stretti e in orizzontale;
tutto ciò che è in `rem` (testi, righe, mattonelle) si adegua insieme, e chi ingrandisce il testo dalle impostazioni del telefono lo trova ingrandito.
I bersagli di tocco restano tra 44 e 48 px. La regola è in testa alla sezione v24 di `app.css` (`html{font-size:clamp(...)}`).

---

## 4. Cosa resta salvato e dove

| Dato | Dove | Dura | Note |
|---|---|---|---|
| Fermate e percorsi preferiti, nomi dei percorsi | telefono (`localStorage`: `tpl.favorites`, `tpl.percorsi`) | finché non si cancellano i dati del sito | `navigator.storage.persist()` chiesto all'avvio; copia di sicurezza dal pannello Preferiti |
| Tema, vista dei passaggi, opzioni del pianificatore, mezzi «?», guida vista | telefono (`localStorage`) | come sopra | sopravvivono agli aggiornamenti dell'app |
| Avvisi di arrivo attivi | telefono (`tpl.watches`) **e** memoria del server | al massimo 3 ore | dopo un riavvio del server il telefono li ripresenta (`watch.restore`) |
| Viaggio in corso (v30) | telefono (`tpl.viaggio`, pochi KB) e i suoi avvisi come sopra | fino a 20 minuti dopo l'arrivo o «Termina» | schermo acceso: scelta in `tpl.viaggio.schermo` |
| Dimensione del testo (v31) | telefono (`tpl.testo`) | finché non si cambia | Informazioni → «Dimensione del testo» |
| I miei viaggi (v30) | telefono (`tpl.viaggi`, al massimo 10) | fino all'arrivo di ciascun viaggio | dati ricostruiti e controllati a ogni lettura |
| Chiavi delle notifiche (VAPID) | variabili d'ambiente su Render | sempre | senza, le iscrizioni non valgono più dopo un riavvio |
| GTFS statici | repository GitHub (`data/gtfs/`) | sempre | aggiunti dal workflow, mai sovrascritti |
| Archivio avvisi e interpretazioni AI | ramo GitHub `archivio-avvisi` | 6 mesi letti dal server | scritto solo dal workflow |
| Fermate, linee, tracciati, rete pedonale | telefono (cache del sito `tpl-fissi-1`) | finché non cambiano | riscaricati solo con una nuova versione dei GTFS o della rete; le versioni vecchie si cancellano da sole |
| Orari programmati per l'uso senza rete (v33.12) | telefono (`tpl-fissi-1`, chiavi `/__orari/<impronta>`; `tpl.orari`; ultimo indice dei dati fissi `tpl.fissi.indice`) | ieri, oggi, domani | file per giorno del CDN della versione in uso, verificati con l'impronta; gli altri giorni si cancellano da soli |
| File per i telefoni (dati fissi, mattonelle) | ramo GitHub `dati`, letto dal CDN jsDelivr | sempre | scritto solo dal workflow `dati.yml` |
| Stato tempo reale, cache | memoria del server | fino al riavvio | si ricostruisce in pochi secondi |

**Perché niente database**: il piano gratuito di Render ha disco temporaneo e il Postgres gratuito scade dopo 30 giorni; tutto ciò che è
personale resta sul dispositivo dell'utente (privacy) e ciò che è pubblico sta su GitHub.

---

## 5. API del server

| Endpoint | Metodo | Cosa restituisce |
|---|---|---|
| `/api/vehicles?src=nav,aut` | GET | mezzi in tempo reale (risposta condivisa, ETag) |
| `/api/stream?d=1&src=…` | GET (SSE) | flusso dei mezzi: elenco completo, poi differenze |
| `/api/scheduled?src=…&secs=…&date=AAAAMMGG` | GET | posizioni da orario (modalità Programmato) |
| `/api/metriche` | GET | **riservato (DIAG_TOKEN)**: misure aggregate dall'ultimo avvio (richieste e kB per endpoint, durata media/P95, codici, flusso, CPU, memoria) |
| `/api/metriche/giorni` | GET | **riservato (DIAG_TOKEN)**: persone diverse stimate e operazioni riuscite di oggi e degli ultimi 60 giorni (solo numeri, in memoria) |
| `/api/mose` | GET | stato delle barriere del MOSE (Autorità per la Laguna di Venezia), con fonte e ora; letto al massimo ogni 4-10 minuti |
| `/api/fissi` | GET | indice dei dati fissi: impronte SHA-256 dei file della versione in uso, indirizzi del CDN, rete pedonale (ETag) |
| `/api/fisso?src=nav&f=stops\|routes\|shapes&h=<impronta>` | GET | un file dei dati fissi (se l'impronta è quella in uso; in cache per sempre) |
| `/api/stops`, `/api/routes`, `/api/shapes?id=…`, `/api/area` | GET | fermate, linee, tracciati, area servita (per le app non aggiornate e come riserva; stops e routes con ETag) |
| `/api/stop?id=nav:5013`, `/api/zone?ids=…` | GET | passaggi di una fermata o di una zona (`&secs=&date=` per Programmato) |
| `/api/trip?id=nav:<corsa>[&lite=1]` | GET | dettaglio di una corsa (`lite=1`: senza tracciato, per il viaggio guidato) |
| `/api/percorso?da=…&a=…[&secs=&date=&arrivo=1&mezzi=nav,aut&pref=…&cambi=…&piedimax=…&passo=…&margine=…&piedi=…&piedir=1]` | GET | soluzioni del pianificatore. `da`/`a`: `src:id~metri` (linea d'aria) o `src:id~metri~r` (lungo le strade, misurati dal telefono). Con `arrivo=1` ogni soluzione ha anche `margine` (minuti prima dell'orario) e `limite` (al limite: meno di 5 minuti o cambio stretto) |
| `/api/percorso-simili?…&fam=…&rotte=…&arr=hh:mm` | GET | alternative di una soluzione; usata anche per ritrovare una proposta salvata o condivisa tra gli altri orari |
| `/api/dates` | GET | date coperte dai GTFS in archivio |
| `/api/avvisi`, `/api/tide`, `/api/about`, `/api/push-key` | GET | avvisi, marea, versione e contatto, chiave pubblica VAPID |
| `/api/meteo` | GET | meteo: ultima misura di ogni sensore (visibilità, vento, temperatura aria e acqua, umidità, pressione, rugiada, METAR decodificato), fonti, stato dei cicli; filtri `?stazione=` e `?fonte=cpsm\|veporto\|metar` |
| `/api/meteo/visibilita`, `/vento`, `/temparia`, `/tempacqua`, `/umidita`, `/pressione`, `/metar` | GET | una sola grandezza, stessi filtri |
| `/api/watch`, `/api/watch/cancel`, `/api/watch/resub`, `/api/watch/restore` | POST | avvisi di arrivo: crea, annulla, nuova iscrizione, ripristino dopo un riavvio |
| `/api/watch/poll?id=&token=` · `?ids=id.token,…` | GET | messaggi per i dispositivi senza Web Push (`ids`: fino a 8 avvisi con una richiesta) |
| `/api/errore` | POST | errore imprevisto di un telefono: solo testo tecnico, contato in memoria (`/api/metriche` → `errori_telefoni`) |
| `/api/watch/handoff` | POST | passaggio degli avvisi dalla vecchia alla nuova istanza durante un deploy (firmato; mai da un browser) |
| `/api/audit`, `/api/gtfs`, `/api/avvisi-eventi`, `/api/whoami`, `/api/tide?debug=1`, `/api/meteo/diagnosi` | GET, **DIAG_TOKEN** | diagnosi (per il meteo: controlli, 304, errori, periodo e ritardo di pubblicazione stimati, prossimo controllo) |
| `/api/reload-gtfs` | POST, **ADMIN_TOKEN** | ricontrolla e ricarica i GTFS |
| `/api/alexa` | POST, **ALEXA_TOKEN** | skill Alexa «Venezia TPL» (cartella `alexa/`): riceve la richiesta di Alexa dalla funzione gratuita di Alexa-hosted, risponde con voce e scheda. Spenta (404) senza `ALEXA_TOKEN`. Limite 90 richieste/min per indirizzo |
| `/api/alexa/flash` | GET | feed pubblico di sola lettura per il Flash Briefing di Alexa (avvisi in corso e marea), in memoria per 60 s |
| `/healthz` | GET | `ok` (controllo di salute di Render e keep-alive) |

---

## 6. Configurazione

### 6.1 Variabili d'ambiente (Render → servizio → *Environment*; in locale: file `.env.local`)

| Variabile | Obbligatoria | A cosa serve |
|---|---|---|
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | **sì** per le notifiche | chiavi delle notifiche; si generano con `node scripts/vapid-keys.js`. Senza, cambiano a ogni riavvio e le iscrizioni si perdono |
| `DIAG_TOKEN` | consigliata | abilita le API di diagnosi (stringa casuale di almeno 16 caratteri) |
| `ALEXA_TOKEN` | solo per la skill Alexa | abilita `POST /api/alexa` (almeno 16 caratteri; lo stesso valore va in `alexa/lambda/segreto.js`). Senza, la skill è spenta. Cancellarla = interruttore di emergenza |
| `ALEXA_SKILL_ID` | facoltativa | ID della skill (`amzn1.ask.skill.…`): se impostato, il server rifiuta le richieste di altre skill |
| `ADMIN_TOKEN` | consigliata | abilita `POST /api/reload-gtfs` |
| `FORCE_HTTPS` | `1` in produzione | reindirizza a HTTPS e attiva HSTS |
| `TRUST_PROXY` | `1` su Render | numero di proxy fidati: serve a leggere l'IP vero per i limiti di frequenza |
| `APP_CONTACT` | consigliata | contatto mostrato nella pagina Informazioni (privacy e segnalazioni) |
| `PUSH_CONTACT` | facoltativa | `mailto:…` per i servizi di notifica |
| `RT_POLL_MS` | facoltativa | intervallo massimo di lettura dei feed (default 5000, minimo 3000) |
| `AVVISI_ARCHIVIO` | facoltativa | indirizzo della cartella `avvisi` dell'archivio, oppure `0` per non usarlo |
| `DATI_CDN` | facoltativa | `0` = niente CDN: dati fissi solo dal server, orari di altre date solo dagli ZIP, niente percorsi a piedi lungo le strade (prove) |
| `MEM_ALTO_MB`, `MEM_CRITICO_MB` | facoltative | soglie della protezione della memoria (predefinite 400 e 450 MB; Render gratuito ha 512 MB) |
| `DATI_REPO` | facoltativa | repository del ramo `dati` (`utente/nome`); predefinito quello da cui Render prende il codice |
| `VEPORTO_ENABLED` | facoltativa | `true` = legge i visibilimetri vePORTO (San Servolo, Marittima, Sant'Andrea) con l'accesso anonimo della loro PWA; senza, la visibilità viene solo dal METAR dell'aeroporto |
| `METEO` | facoltativa | `0` = nessuna lettura meteo (prove) |
| `MAREA_ARCHIVIO` | facoltativa | `0` = all'avvio non si recupera la storia della marea dal ramo `archivio-marea` (prove) |
| `KEEPALIVE_URL` | facoltativa | su Render basta `RENDER_EXTERNAL_URL`, impostata da Render |
| `PORT`, `HOST`, `TLS_CERT`, `TLS_KEY` | solo in locale | porta, indirizzo di ascolto, HTTPS in rete di casa |

> **Non più usate dalla v24** (si possono cancellare da Render): `ACTV_CENTRALE`, `ACTV_CENTRALE_RPM` — il confronto con la centrale ACTV
> era spento (`ACTV_CENTRALE=0`) ed è stato tolto dal codice.

Come si usano i token (mai nell'indirizzo, mai nel browser), da **PowerShell**:
```powershell
$h = @{ Authorization = "Bearer IL_TUO_DIAG_TOKEN" }
Invoke-RestMethod -Uri https://veneziatpl.onrender.com/api/gtfs -Headers $h | ConvertTo-Json -Depth 6
```

### 6.2 File `.env.local` (solo in locale, mai su GitHub)
Copia `.env.local.esempio` come `.env.local` e togli il `#` davanti alle righe che servono. Lo legge `env.js` all'avvio; le credenziali
Cloudflare servono solo alle prove locali dell'interpretazione AI.

---

## 7. GitHub

### 7.1 Workflow (scheda *Actions*)
| Workflow | Quando | Cosa fa |
|---|---|---|
| **Aggiorna GTFS ACTV** (`update-gtfs.yml`) | ogni 6 ore e a mano | scarica le versioni nuove dei GTFS in `data/gtfs/` senza sovrascrivere; commit su `main` solo se c'è qualcosa di nuovo |
| **Archivio avvisi ACTV** (`archivio-avvisi.yml`) | ogni 20 minuti e a mano | salva RSS e Telegram nel ramo `archivio-avvisi`; se ci sono i segreti Cloudflare, interpreta con l'AI le comunicazioni nuove |
| **Dati per i telefoni (CDN)** (`dati.yml`) | dopo ogni aggiornamento dei GTFS, ogni lunedì (rete pedonale) e a mano | scrive nel ramo `dati` fermate, linee e tracciati di ogni versione dei GTFS e, il lunedì, la rete pedonale da OpenStreetMap (Geofabrik + osmium, 2-3 minuti). A mano: *Run workflow*, con `pedoni = 1` per rifare subito la rete |
| **Archivio marea** (`archivio-marea.yml`) | ogni 15 minuti (3 letture a 5 minuti) | scrive nel ramo `archivio-marea` i livelli di marea (un file al giorno, 30 giorni); il server li rilegge all'avvio |
| **Keep-alive Render** (`keepalive.yml`) | ogni 10 minuti | chiama `/healthz` perché il servizio gratuito non si addormenti (GitHub può ritardare: consigliato anche un pinger esterno, es. UptimeRobot ogni 5 min) |

### 7.2 Rami
- `main`: codice e GTFS. È il ramo che Render pubblica.
- `archivio-avvisi`: solo dati degli avvisi (scritto dal workflow). **Non** unirlo a `main`.
- `archivio-marea`: solo letture della marea (scritto dal workflow `archivio-marea.yml`). **Non** unirlo a `main`.
- `dati`: solo file per i telefoni (scritto dal workflow `dati.yml`, letto dal CDN). **Non** unirlo a `main` e non modificarlo a mano.
- `dependabot/npm_and_yarn/adm-zip-0.6.1`: **obsoleto** (adm-zip non è più una dipendenza dalla sostituzione con `zip.js`): chiudi la richiesta di
  modifica e cancella il ramo (*Pull requests* → la richiesta di Dependabot → *Close*; poi *Delete branch*).

### 7.3 Segreti (Settings → Secrets and variables → Actions)
`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (solo per l'interpretazione AI degli avvisi). Facoltativa la variabile `AI_MODELLO`.

### 7.4 Impostazioni consigliate (verificate il 12/11/2026)
| Dove | Ora | Consiglio | Perché |
|---|---|---|---|
| Settings → Actions → General → *Workflow permissions* | Read and write | **Read repository contents** | i workflow che scrivono (`update-gtfs`, `archivio-avvisi`) dichiarano già `contents: write`: tutto il resto resta in sola lettura (minimo privilegio) |
| stessa pagina → *Allow GitHub Actions to create and approve pull requests* | attivo | **disattivato** | nessun workflow ne ha bisogno |
| stessa pagina → *Actions permissions* | tutte le azioni | facoltativo: **solo azioni di GitHub** (`actions/checkout`, `actions/setup-node`) | riduce il rischio di azioni di terzi compromesse |
| Security → *Secret scanning* | disattivato | **attivarlo** (gratis per i repository pubblici) | avvisa se per errore si carica una chiave o un token |
| Security → *Security policy* | assente | aggiunto il file `SECURITY.md` | dice come segnalare una vulnerabilità |
| Rulesets / branch protection su `main` | nessuna | facoltativo: impedire la cancellazione e il push forzato su `main` | protezione da errori; i commit dei workflow continuano a funzionare |
| Visibilità | pubblico | resta pubblico | il server legge l'archivio avvisi da `raw.githubusercontent.com` senza credenziali; nel repository non ci sono segreti |

### 7.5 File che non devono stare nel repository
`.env.local`, `node_modules/`, `certs/`, `tmp/`, file `*.log` (già in `.gitignore`). Nella v24 sono stati tolti `data/alilaguna.zip` (non usato)
e i moduli della centrale ACTV.

---

## 8. Render

Impostazioni del servizio **VeneziaTPL** (verificate il 12/11/2026):

| Impostazione | Valore | Giudizio |
|---|---|---|
| Piano | Free (512 MB di memoria) | ok per il traffico attuale; vedi nota sulla memoria |
| Regione | Virginia (US East) | **consiglio Frankfurt (EU Central)**: utenti in Italia (circa 90-100 ms in meno a ogni richiesta) e dati in Europa. La regione non si cambia: bisogna creare un nuovo servizio (stesse impostazioni e variabili) e poi eliminare il vecchio; l'indirizzo `onrender.com` cambierebbe |
| Branch | `main` | ok |
| Build command | `npm ci` | ok (installa esattamente `package-lock.json`) |
| Start command | `npm start` | ok |
| Health check path | `/healthz` | ok |
| Auto-Deploy | Off (deploy manuale) | ok, voluto: si pubblica quando si decide |
| Variabili | `ADMIN_TOKEN`, `APP_CONTACT`, `DIAG_TOKEN`, `FORCE_HTTPS`, `TRUST_PROXY`, `VAPID_*` | ok; **cancellare** `ACTV_CENTRALE` e `ACTV_CENTRALE_RPM` (non più usate) |

**Memoria**: il 9/11/2026 alle 00:21 Render ha riavviato il servizio per «memoria oltre 512 MB» (scheda *Events*). I picchi arrivano quando si
caricano insieme gli orari in uso e quelli di un'altra data (modalità Programmato o pianificatore). La v24 riduce il consumo togliendo la centrale
ACTV (pagine e indici in memoria) e limita gli indici del pianificatore a due. Se capita ancora: *Events* mostra l'ora; si può valutare un piano
a pagamento con più memoria.

**Manutenzione annunciata da Render**: 18 novembre 2026, 3:00 (ora italiana): possibile breve interruzione.

---

## 9. Prove e test

Tutti i comandi sono per **PowerShell** di Windows, dalla cartella del progetto (es. `cd D:\Downloads\TPL-Venezia`). Serve **Node.js 22**
(`node -v` deve dire `v22.x`).

### 9.1 Installazione e prove automatiche
```powershell
npm ci                                   # installa le librerie esattamente come su Render (la prima volta e dopo un cambio di package-lock.json)
npm test                                 # tutte le prove (atteso: «# fail 0»)
node --test tests/percorso.test.js       # un solo file di prove
node --test --test-name-pattern="v25"    # solo le prove il cui nome contiene «v25»
node --test tests/pedoni.test.js tests/fissi.test.js   # percorsi a piedi e dati fissi
```

Rigenerare in locale i file del ramo `dati` (di solito lo fa il workflow):
```powershell
node scripts/genera-dati.js fissi C:\temp\dati              # fermate, linee e tracciati di ogni GTFS in data/gtfs
# la rete pedonale richiede osmium (https://osmcode.org/osmium-tool/) e l'estratto Geofabrik: vedi i passi in .github/workflows/dati.yml
```

### 9.2 Avviare l'app sul computer
```powershell
npm start                                # poi apri http://localhost:3000
```
Oppure doppio clic su `avvia-windows.bat`. Per cambiare porta: `$env:PORT=3111; npm start`.

### 9.3 App con dati simulati (senza internet per i feed ACTV)
```powershell
$env:PORT=3111; $env:TRUST_PROXY=1; $env:AVVISI_ARCHIVIO=0; $env:DATI_CDN=0
node -r ./tests/fakefeed.js server.js    # mezzi, avvisi e marea simulati: utile per provare l'interfaccia
```
Per richiudere: `Ctrl+C`. Per tornare alle impostazioni normali nella stessa finestra: `Remove-Item Env:PORT, Env:TRUST_PROXY, Env:AVVISI_ARCHIVIO, Env:DATI_CDN`.
Senza `DATI_CDN=0` l'app usa il CDN anche in locale (serve internet): così si provano i percorsi a piedi lungo le strade.

### 9.4 Prove dell'interfaccia (6 dimensioni di schermo, con screenshot)
Una volta sola: `pip install playwright` e `python -m playwright install chromium`. Poi, con l'app simulata avviata (9.3) in un'altra finestra:
```powershell
python tests/ui/run.py http://localhost:3111 C:\temp\ui     # atteso: «FALLITI: 0»; gli screenshot finiscono in C:\temp\ui
python tests/ui/viaggio.py http://localhost:3111 C:\temp\ui # viaggio guidato, I miei viaggi, proposta esatta (link valido e scaduto), condividi (atteso: «Tutto ok»)
python tests/ui/sistema.py http://localhost:3111 C:\temp\ui # indietro nell'app installata, testo grande, testi che scorrono, notifiche perse, errori
$env:TESTO="1.3"; python tests/ui/run.py http://localhost:3111 C:\temp\ui13; Remove-Item Env:TESTO   # tutte le prove con il testo «Molto grande»
powershell -ExecutionPolicy Bypass -File tests\ui\tutte.ps1 http://localhost:3111 C:\temp\ui   # v34: TUTTE le prove in fila (circa 40 minuti), registri in C:\temp\ui\log
```
Prove v34 sul campo (anche singolarmente): `viaggio-gps.py` (posizioni GPS progressive e orologio simulato: mezzo perso, discesa
mancata, salto del GPS, GPS negato, app in secondo piano, rete assente, corsa soppressa, fermata sospesa e nebbia), `marea-scenari.py`
(bassa marea, 105 cm, marea che sale, dati vecchi, assenti o rovinati), `avvisi-campo.py`, `copertura.py`, `guasti.py` (risposte rovinate,
errori 500, servizio lento, memoria piena, due schede, altro fuso orario), `prestazioni.py` (misure; confronto con
`tests/collaudo/prestazioni-prima.json`). Su Linux: `bash tests/ui/tutte.sh`.

### 9.5 Provare le API dal computer (PowerShell) o dal browser
```powershell
Invoke-RestMethod https://veneziatpl.onrender.com/api/about
Invoke-RestMethod "https://veneziatpl.onrender.com/api/dates"
(Invoke-RestMethod "https://veneziatpl.onrender.com/api/vehicles?src=nav,aut").vehicles.Count
Invoke-RestMethod "https://veneziatpl.onrender.com/api/stop?id=nav:5013" | Select-Object -ExpandProperty departures | Select-Object -First 5 line, headsign, sched, exp
Invoke-RestMethod "https://veneziatpl.onrender.com/api/percorso?da=nav:5013~0&a=nav:5031~0&secs=36000&date=20261120"
```
Le stesse richieste GET si possono incollare nella barra del browser (es. `https://veneziatpl.onrender.com/api/dates`).

### 9.6 Prove sul telefono
- **Tasto indietro**: apri una fermata, poi una corsa: «indietro» torna alla fermata, di nuovo «indietro» chiude il pannello.
- **Pianificatore**: tocca «Percorso», poi «Dove vuoi andare?»: il pannello occupa tutto lo schermo e la tastiera non copre il campo.
- **Notifiche**: attiva un avviso; dopo un nuovo deploy riapri l'app: la campanella resta accesa e la notifica arriva.
- **Preferiti**: stella in basso a destra → «Salva una copia» scarica il file; «Ripristina» lo rilegge.

### 9.7 Interpretazione AI degli avvisi (facoltativa, in locale)
```powershell
node scripts/interpreta-avvisi.js --casi --senza-ai      # prepara i prompt senza usare la quota
node scripts/interpreta-avvisi.js --casi --confronta     # confronta i due modelli (serve .env.local con le credenziali Cloudflare)
```
Risultati in `tmp\ai-test\`.

---

## 10. Modifiche frequenti

| Voglio… | Dove | Come |
|---|---|---|
| aggiungere un'icona | `public/icons/sprite.svg` | nuovo `<symbol id="i-nome" viewBox="0 0 24 24">` con soli tracciati; nel codice `icon('nome')`; poi aumenta `VERSION` in `public/sw.js` |
| cambiare un colore o una misura | `public/css/app.css` | variabili in testa (`:root` e tema scuro `[data-theme="dark"]`); le coppie testo/sfondo devono restare leggibili (contrasto ≥ 4,5:1) |
| cambiare la dimensione generale dei testi | `app.css`, sezione v24 | regola `html{font-size:clamp(87.5%, …, 100%)}` |
| cambiare un testo dell'interfaccia | `public/index.html` (testi fissi) o il modulo in `public/js/` | cerca il testo con *Cerca nei file* dell'editor |
| aggiungere un passo alla guida | `public/js/guida.js` | aggiungi un oggetto a `GUIDA_MAPPA`/`GUIDA_PANNELLO` (o `NOVITA_EXTRA`) con `since` uguale alla nuova `GUIDA_VER` |
| cambiare i limiti del pianificatore | `percorso.js`, oggetto `C` | es. `HORIZON_S` (ore di ricerca), `TRANSFER_MAX_S` (cambio a piedi), `PREF` (pesi delle preferenze) |
| aggiungere un'opzione del pianificatore | `public/js/percorso.js` (`OPZ0`, `renderOpz`, `opzQs`) e `server.js` (`planParams`) e `percorso.js` (`normPref`) | |
| un nuovo livello che si chiude con «indietro» | `public/js/app.js` | aggiungilo a `levels()` e a `backOne()` |
| una nuova API | `server.js`, tabella `API` | `{ fn: u => … }`; parametri validati con `security.js`; per i POST aggiungi il percorso a `POSTS` |
| una nuova variabile d'ambiente | il modulo che la usa + questo README (6.1) + `.env.local.esempio` | |
| aggiornare la versione mostrata | `server.js` (`ABOUT_VERSION`), `public/sw.js` (`VERSION`), `public/js/guida.js` (`GUIDA_VER`) | |

Dopo ogni modifica: `npm test`; se hai toccato l'interfaccia, anche le prove 9.4.

---

## 11. Pubblicare e tornare indietro

1. Prove in locale: `npm test` (e 9.4 se cambia l'interfaccia).
2. Carica le modifiche su `main` (GitHub Desktop: *Commit to main* → *Push origin*; oppure `git add -A; git commit -m "messaggio"; git push`).
3. Render → servizio → **Manual Deploy → Deploy latest commit**. Dopo 1-2 minuti: *Events* deve dire «Deploy live».
4. Controllo: apri l'app, `https://veneziatpl.onrender.com/api/about` deve mostrare la versione nuova.

**Tornare alla versione precedente**: Render → *Events* → sul deploy precedente **Rollback** (immediato). Per annullare anche su GitHub:
GitHub Desktop → *History* → tasto destro sul commit → *Revert changes in commit*, poi *Push*.

**Aggiornare la copia sul computer** (cartella collegata a GitHub): GitHub Desktop → *Fetch origin* → *Pull origin*, oppure `git pull`.

---

## 12. Novità della v33 (e v34)

Pubblicata online dalla **v33.10** (21/11/2026). Le voci qui sotto erano state sviluppate in locale e sono ora tutte su `main`.
- **v34 (24/11/2026, audit funzionale)**:
  - *Avvisi nel viaggio* (`public/js/avvisi.js`): `forJourney` include gli avvisi generali rilevanti (`GEN_EFF`: water, no_service,
    reduced, detour, delays, stop_moved, restoring, oppure nebbia/visibilità/maltempo/bora/vento/bassa marea/acqua alta nel testo) segnati
    `generale` e messi dopo quelli specifici (in corso adesso e viaggio entro 3 ore, o con date che si sovrappongono); `fermateSospese`,
    `sospesaTxt`, `NOTA_INCERTA`. `percorso.js`: `sospHtml`, `detAvHtml` (nota `.pp-incerto`, anche con colmo ≥ 110 cm), `vgAvHtml`;
    `app.js`: `.pp-sosp` nel pannello della fermata. I percorsi NON cambiano per gli avvisi testuali (solo GTFS-RT soppresse/saltate).
  - *Controlli sul campo* (`public/js/viaggio.js`): `checkRide` (salita: 4 min dopo la partenza; discesa: 6 min dopo l'arrivo),
    `gpsWarn(s, fixes)` (almeno 2 letture ≤ 60 s, a ≥ 8 s, precisione ≤ 100 m, tutte concordi: salita entro max(80 m, precisione) con
    precisione ≤ 50 m dopo 90 s; discesa oltre 300 m + 150 m/min dall'arrivo), `gpsTarget` acceso anche in quelle finestre,
    `lastFix()` usato da `percorso.js: vgFrom` per «Ricalcola da qui». Riga `.vg-gw` con `role="alert"`.
  - *Marea* (`public/js/tide.js`): `staleMin()`; `peakIn` valuta anche gli istanti dei dati e la fine dell'intervallo. `percorso.js: tideHtml`
    aggiunge «Dati della marea non aggiornati».
  - *Preferiti* (`public/js/fav.js`): `KEY_OK`, `importData` tutto-o-niente con ripristino; `favs.js` messaggi.
  - `.github/workflows/dati.yml`: `curl --retry 4 --retry-all-errors`, indirizzo di riserva, `::warning::` e uscita 0 se Geofabrik non
    risponde; rete rifatta anche se l'ultima ha più di 8 giorni.
  - Prove: vedi `tests/collaudo/RAPPORTO.md` e §9 (`tests/ui/tutte.sh`).
- **v33.13 (22/11/2026)**: *passerelle legate alla rete pedonale*: `acqua-core.js: allinea` (cammino sulla rete tra le proiezioni dei capi
  con costo crescente con la distanza dal disegno; valido se scarto massimo ≤ 14 m e medio ≤ 6 m e lunghezza simile), poi `parallelo`
  (tratti diritti verso i pontili) e `perNodi` (tratti corti tra incroci); applicato da `genera-acqua.js` a ogni parte (campo `osm` =
  quota di lunghezza legata). `acqua.js: bagnato`: punto su passerella posata = «su passerella» anche con terreno asciutto (`secco`, senza
  costo); raggio 6 m. Prova d'interfaccia `tests/ui/passerelle.py` (`DATI_DIR` = copia del ramo `dati`).
- **v33.12 (22/11/2026, verifica e correzioni finali)**:
  - *Passerelle*: tracciati ricalcolati confrontati con le tavole PDF (render delle pagine) e con OpenStreetMap (API ufficiale
    `api.openstreetmap.org/api/0.6/map`: nomi delle vie lungo ogni tracciato e pontili vicini ai capi). Capi corretti in
    `data/acqua/passerelle-atlante.json` (campo `verifica`): T1.3A, T1.4A, T2.3A, T5.2B, T5.2C, T6.1A; file rigenerati con
    `genera-acqua.js --mattonelle` (rete del ramo `dati`, `public/acqua/{indice,passerelle,quote}.json`; il rilievo non cambia). Zattere
    (T6.2A/B, dalla tavola 6.2) verificate: coerenti con tavola e OSM. Overpass non era raggiungibile (server pieni): usata l'API principale.
  - *Grafo pedonale* (`public/js/pedoni.js`): `net.passerelle(list)` / `preparaPasserelle(box)` aggiungono ogni passerella come catena di
    archi (`e.v = 1`, `e.s = 4`, `e.p` = codice) agganciata alla rete ai capi (incrocio entro 6 m, altrimenti punto del tratto più vicino
    entro 30 m) e agli incroci lungo il tracciato; la ricerca li usa solo se `costo.ok(e)` (passerella posata al livello del calcolo,
    `camminata.js`). I pezzi di tratto ai capi pagano il costo dell'acqua in proporzione (prima erano gratis) e i metri veri lo tolgono
    (`veri`). `acqua.js`: `bagnato` conta tutto su passerella per gli archi `s & 4`; `indicePasserelle(list, raggio, garantiti)` con
    `byId`; oltre il livello garantito (`garantiti`, +120) i metri su passerella vanno anche in `oltre` (costo `OLTRE_PASS`, testo
    «da verificare sul posto»).
  - *Senza rete*: `public/js/orarioggi.js` salva in «tpl-fissi-1» (`/__orari/<impronta>`, metadati in `localStorage['tpl.orari']`) i file
    per giorno del CDN dei giorni che il server indica in `/api/fissi` (`src[].orari`: oggi e domani se usa la stessa versione,
    `live.hashFor`), verificati con l'impronta del nome; tiene ieri/oggi/domani, scarica domani solo dopo le 20 e non con «risparmio
    dati». Senza connessione `app.js: loadDepartures` calcola le partenze programmate (stessi campi di `/api/stop`, `live: false`) e il
    pannello dice «Senza rete · orari programmati». `fissi.js`: ultimo indice valido salvato (`tpl.fissi.indice`) usato senza rete;
    `app.js: staticiSenzaRete` carica fermate e linee salvate anche se il server non risponde.
  - *Pannello della corsa*: `util.js: etaPosizione` («Posizione aggiornata N secondi/minuti fa», «dato non recente» da 3 minuti, ora
    futura nascosta), aggiornato ogni secondo solo con il pannello aperto e visibile; mezzo senza ora: «Ora della posizione non trasmessa».
  - *Schede agganciate ai pulsanti*: `util.js: seguiScheda` (ResizeObserver + rotazione + `visualViewport`) e `altezzaUtile` in
    `favs.js`, `tide.js`, `avvisi.js`, `livelli.js`: niente altezza residua cambiando scheda Fermate/Percorsi, niente parti fuori schermo.
- **v33.11 (21/11/2026, audit finale)**: Informazioni: privacy allineata a ciò che fa davvero il server (conteggi giornalieri con impronta
  dell'IP a sale giornaliero, solo in memoria), fonte dell'**Atlante passerelle** (Comune di Venezia – Centro Maree, con Veritas) tra le
  fonti, sezione **«Novità delle versioni»** (storico sintetico da `guida.js: storico()`); novità «Anche senza connessione» nella guida;
  testo «zone potenzialmente allagabili» anche nella guida. Server: le segnalazioni di errore registrano la versione anche con due cifre
  (`v33.10`), un'intestazione `Origin` non valida dà 403 invece di un errore 500. Workflow: valori dell'evento passati come variabili
  (`dati.yml`), nuovo indirizzo Geofabrik, tempo massimo per `update-gtfs.yml`. Prova `memoria-giorni.test.js` indipendente dalla versione
  dei GTFS in archivio.
- **v33.10 (21/11/2026)**: **tavole dell'Atlante passerelle** (10 PDF del Centro Maree, `dati-passerelle/`, fuori da GitHub) analizzate:
  immagini di fondo georeferenziate registrandole sulle curve RAMSES (OpenCV, corrispondenza normalizzata), tracciati vettoriali (2019) o
  dai colori della mappa (San Marco 2023); **32 percorsi** con il tracciato della tavola (`data/acqua/passerelle-tavole.json`, controllati su
  lunghezza ufficiale e nettezza della georeferenziazione), gli altri ricalcati come prima; rami dei percorsi a «Y» (`l2`). **San Marco:
  schede 2023** applicate (20 percorsi con lunghezza/quota/descrizione nuove, T1.1 E aggiunto; T1.7 D non posizionabile). **Crediti della
  mappa** di nuovo per 5 s (poi in Informazioni), di nuovo visibili 5 s quando compaiono le quote misurate (fonte Insula). **Senza
  connessione**: avviso sulla mappa, marea e avvisi salvati (36/24 ore) mostrati come «dati salvati» con l'ora. Strumenti di analisi in
  `scripts/atlante/` (Python, solo sul computer). Dettagli in `PASSAGGIO_CONSEGNE.md`. Prove: `tests/passerelle-tavole.test.js`,
  `tests/ui/offline.py` (nuove).
- **v33.9 (21/11/2026)**: **donazioni tolte** (pulsante, cuore accanto alla «i», voce della privacy; vecchie impostazioni cancellate dal
  telefono); **Instagram @olocin_g** in alto nelle Informazioni (sotto la versione) e in «Il progetto», come profilo di chi ha sviluppato
  l'app (contatti e segnalazioni solo all'email della variabile di Render, in fondo alla pagina); **crediti della mappa sempre visibili**: per esteso all'apertura, poi in forma breve («© OpenStreetMap» e, con le quote
  misurate, «Fonte informativa: Insula spa») invece di sparire; «Percorso» resta sopra i crediti. Testi sul rilievo: condizioni d'uso del
  sito di Insula. Prove: `tests/ui/sistema.py` (crediti e contatti al posto della donazione), `modifica.py`.
- **v33.8 (21/11/2026)**: rilievo RAMSES **in tessere caricate a richiesta**, pubblicabili con la fonte Insula (l'archivio originale resta fuori da GitHub): i file `acqua/*.json` tornano
  quelli della stima; quote misurate in `acqua/rilievo/` (13 tessere, 25 kB compressi, `.gitignore`); `acqua.js: composta()`, `livelli.js:
  prepara()` (vista della mappa, zona del percorso); attribuzione «Fonte informativa: Insula spa» nei crediti della mappa, nel menu e in
  Informazioni (scheda con condizioni e avvertenze, visibile solo con il rilievo); testi «zone potenzialmente allagabili». Analisi dei diritti
  nell'appendice D. Prove: `tests/ramses.test.js`, `tests/ui/acqua.py` con e senza rilievo.
- **v33.7 (20/11/2026)**: **quote misurate** dell'acqua alta dal rilievo RAMSES del Comune di Venezia – Insula (curve di livello ogni 1 cm, quote
  sullo zero di Punta della Salute) nella città storica e alla Giudecca, stima di prima altrove (appendice D, «Acqua alta»). Nuovi
  `scripts/ramses-core.js` (lettura ZIP/SHP/DBF in streaming, coordinate, quota della curva più vicina) e `--ramses` in `genera-acqua.js`;
  `acqua-core.js: rilievo()` e codifica `mis`; `acqua.js: misurata()` e metri bagnati «stimati»; mappa con linea continua (misurata) o
  tratteggiata (stimata), testi del menu e del pianificatore, scheda «Quote delle calli» in Informazioni; dati dell'acqua anche **senza rete**
  (ultimo indice salvato). Licenza del rilievo non dichiarata: **solo locale**. Prove: `tests/ramses.test.js` (nuova), `tests/acqua.test.js`,
  `tests/ui/acqua.py` (quote misurate/stimate, senza rete).
- **v33.6 (20/11/2026)**: Informazioni: collegamento a Instagram dell'autore (@olocin_g) nella sezione «Il progetto», con il simbolo di
  Instagram nello stile delle icone dell'app (`i-instagram` in `sprite.svg`); pagina allineata alle funzioni attuali (memoria del dispositivo
  con percorsi recenti e salvati, sciopero letto, testo e schermo intero; installazione e «Schermo intero»; avvisi letti anche con Cloudflare
  Workers AI e archivio pubblico su GitHub; voce privacy per Instagram; data della pagina).
- **v33.5 (20/11/2026)**: (1) **Schermo intero** a scelta (Informazioni → «Schermo intero»), con la Fullscreen API (`public/js/schermo.js`):
  nasconde barra in alto e barra di navigazione o dei gesti dove il sistema lo permette (Android, iPad, computer); le barre si richiamano
  scorrendo dal bordo; «indietro» di Android esce dallo schermo intero e si rientra al tocco successivo; serve un tocco anche alla riapertura
  (regola dei browser). Su iPhone il sistema non lo permette: la scelta non compare e una nota lo spiega. Il manifest resta `standalone`
  (un `fullscreen` fisso varrebbe per tutti, anche sul computer, senza modo di spegnerlo). (2) **Ultimo rilevamento del mezzo** nel pannello
  di una corsa in tempo reale: «Posizione aggiornata alle hh:mm · N min fa» dall'ora trasmessa dal mezzo (`vehicle.timestamp` del feed
  ACTV), in arancio oltre 3 minuti; niente se il mezzo non la trasmette (campo `noTs` dal server, inviato solo in quel caso), in
  «Programmato» o con posizioni simulate. (3) **Modifica dei percorsi recenti e salvati** nel pianificatore, come nei Preferiti: «Modifica»
  per sezione; per riga cambia partenza/arrivo (scheda con la ricerca del pianificatore, inverti, nome per i salvati), sposta (salvati),
  elimina. «Salva modifiche» aggiorna la stessa voce (posizione e data restano), «Salva come nuovo» / «Aggiungi ai salvati» crea una voce
  nuova; un percorso uguale a un altro salvato è rifiutato. File: `live.js`, `server.js`, `public/js/app.js`, `public/js/percorso.js`,
  `public/js/fav.js`, `public/js/schermo.js` (nuovo), `public/index.html`, `public/css/app.css`, `public/sw.js`; prove in
  `tests/percorsi-modifica.test.js`, `tests/ui/modifica.py`, `tests/fakefeed.js` (mezzo 11 senza ora del rilevamento).
- **v33.4 (20/11/2026)**: correzioni dello sciopero. (1) Con la v33.3 online, la mattina del 20/11 gli aggiornamenti
  Telegram (11932, 11934 e la risposta 11936 «In linea 2 si aggiungono») sostituivano l'avviso dello sciopero: l'avviso diventava un «Avviso»
  qualsiasi, senza link ACTV, e scheda, pulsante e avvertenze sparivano. Ora gli aggiornamenti restano dentro l'avviso (scheda dello sciopero,
  elenco Avvisi, «Ultimo aggiornamento ACTV alle …» nelle avvertenze) e l'avviso si toglie solo per revoca o differimento espliciti; anche i
  messaggi del giorno stesso si collegano allo sciopero. (2) Il link al comunicato ACTV resta sempre il primo (scheda, elenco Avvisi).
  (3) Icone: nella v32.4 online il simbolo `i-strike` era finito **dopo** la chiusura `</svg>` di `public/icons/sprite.svg`: il file non era più
  XML valido e **tutte** le icone dell'app risultavano vuote. Simbolo rimesso dentro; nuova prova `tests/icone.test.js` (file valido, ogni
  icona usata esiste) e controllo in `tests/ui/run.py` (icone del pulsante e delle avvertenze con area > 0). File: `avvisi.js`,
  `public/js/avvisi.js`, `public/css/app.css`, `public/icons/sprite.svg`; prove in `tests/avvisi.test.js` (+ `tests/avvisi-2011.json`),
  `tests/icone.test.js`, `tests/ui/run.py`.
- **v33.3 (20/11/2026)**: gestione dello sciopero ad alta visibilità (§3.7): finestra da 8 ore prima alle 05:00 del giorno dopo, fasce
  garantite e link ufficiali dal comunicato, scheda all'accesso con memoria della chiusura, pulsante «Sciopero» sopra «Percorso», avvertenze in
  pannelli e pianificatore. File: `avvisi.js`, `public/index.html`, `public/css/app.css`, `public/js/app.js`, `public/js/avvisi.js`,
  `public/js/percorso.js`, `public/icons/sprite.svg` (`i-strike`); prove in `tests/avvisi.test.js`, `tests/ui/run.py`, `tests/ui/sistema.py`.
- **v33.2 (19/11/2026)**: proposta esatta in «I miei viaggi» e nei link condivisi, con riapertura sicura (dettaglio, oppure messaggio e
  alternative); testo condiviso nuovo; calendario tolto (`ics.js`, `/api/ics`, `tests/ics.test.js`, voce delle misure); posizione a fasi nel viaggio
  guidato e spiegazione di schermo spento / app chiusa; riquadro «Trovata alternativa più veloce»; «Arrivo entro» con più soluzioni e margine
  («al limite»). Dettagli nella §3.4.
- **Avvisi (v33.1)**, dai casi reali del ramo `archivio-avvisi` (ottobre-novembre 2026, prove in `tests/avvisi.test.js`, «casi reali»):
  - *settore nav/aut*: «i bus della linea 9» e «vaporetto 2» decidono il servizio; una linea che esiste solo nell'altro servizio non vi si attribuisce;
    in un avviso con un solo servizio nel titolo («servizio di navigazione…») la linea senza indizi dell'altro servizio non passa all'altro (anche
    se lo dice l'interpretazione AI: `avvisi-ai.js` la scarta);
  - *fermate toccate*: «San/Santa/Sant'» = «S.» dei GTFS (San Basilio, San Marco Giardinetti); escluse le fermate di direzione («in direzione
    P.le Roma», «per Lido»), quelle sostitutive («il vicino impianto di Zattere "A"») e i capilinea nel nome della linea («5E Noale – Mestre»);
  - *date*: giorno con il nome ma senza mese («di lunedì 19 e … di martedì 20 ottobre», «a lunedì 26»), elenchi con i nomi dei giorni e la stessa
    fascia oraria («mercoledì 4, giovedì 5 e venerdì 6, dalle 8.30 alle 18.30» = tre giorni separati), date prese solo dalle frasi che descrivono la
    modifica (non dai promemoria né dalle alternative, anche su Telegram);
  - *fusioni*: un messaggio con il link alla stessa pagina ACTV è lo stesso evento (il cantiere di Mestre FS chiuso da «viene ristabilito»);
    «ripristino ora solare» non è un ripristino di servizio;
  - *propagazione*: `ambito: 'fermate'` per le sospensioni e gli spostamenti di pontili/fermate: l'avviso compare su quelle fermate, sulle corse che
    ci passano e sulle soluzioni che le usano, non su tutte le fermate e i mezzi della linea (`public/js/avvisi.js`).
- **Pianificatore (v33.1)**: vedi §3.4, «Scelta delle soluzioni».
- **Correzioni del 19/11 (prima consegna)**: Crea su due giorni, sciopero nel giorno del titolo, doppioni Telegram (People Mover, sciopero,
  Madonna della Salute ripubblicata), fine «sino a fine servizi», ora di fine scritta rispettata, messaggi vuoti e notizie di cronaca esclusi.
- **Pulsanti dei filtri ridisegnati**: *Mezzi sulla mappa* (icona battello+bus) e *Livelli della mappa* (icona a strati) con menu compatti
  (`#mezzi`, `#livelli`, interruttori grandi, testo che va a capo); icone nuove in `sprite.svg`: `mezzi`, `layers`, `passerella`, `flood`.
- **Acqua alta sulla mappa**: allagamento stimato della città e percorsi su passerelle (vedi §3.1 e appendice D, «Acqua alta»).
- **Pianificatore**: tratti a piedi che tengono conto della marea all'ora del passaggio (§3.4).
- **Rete pedonale**: segno «ponte» (2) nelle mattonelle accanto a quello delle scale (1); le app vecchie lo ignorano. Diventa effettivo quando il
  workflow `dati.yml` rigenera le mattonelle; fino ad allora i ponti si riconoscono dalle scale.
- **Prova in locale con l'acqua alta**: solo su `localhost`, l'indirizzo `http://localhost:3000/?marea=110` simula quel livello in città (livelli e
  pianificatore), anche se la marea vera è bassa; sul sito pubblico il parametro non fa nulla.
- Prove: `tests/acqua.test.js`, `tests/ui/acqua.py`; `run.py` controlla i due menu. Guida: passo nuovo «Acqua alta sulla mappa» (`GUIDA_VER = 'v33'`).

### Novità della v32

- **Donazione volontaria** (v32–v33.8, **tolta nella v33.9**; Informazioni, in cima): testo non insistente, pulsante verso `https://paypal.me/olocing` (nuova scheda, `noopener`).
  Il cuore accanto alla «i» compare solo dal 3° giorno d'uso (contati sul telefono), apre la sezione e non PayPal direttamente, si nasconde per
  sempre («Non mostrare il cuore») e per 6 mesi dopo aver aperto PayPal. L'app non riceve dati del pagamento (informativa privacy aggiornata).
  Nessuna pubblicità: richiederebbe cookie, consenso e script di terzi, in contrasto con «Nessun tracciamento».
- **Avvisi, regole nuove** (dall'archivio reale del 16/11/2026):
  - linee e fermate di una frase di **alternativa** («sarà possibile accedere alla linea 2 e linea N…», «potranno utilizzare…», «in alternativa…»)
    non sono linee colpite, né per le regole né per l'interpretazione AI (People Mover chiuso ≠ vaporetti 2 e N);
  - frasi di **promemoria** di un altro avviso («Si ricorda che…») non danno date, linee né fermate (Madonna della Salute: 20–23 novembre, non 17–30);
  - «People Mover» non è la linea PM negli elenchi di reti («autobus, tram, navigazione e people mover») né nelle frasi di servizio regolare;
  - **stessa pagina ACTV con indirizzo allungato** (titolo modificato): Telegram e ACTV si uniscono comunque;
  - **giorni non consecutivi** («mercoledì 18 e 25 novembre, 9–17»): l'avviso vale solo in quei giorni (`giorni`), si legge «mer 18 nov e mer 25 nov,
    9:00–17:00» e nel pianificatore compare solo per viaggi in quei giorni; «sabato 21 e domenica 22» ora vale dal sabato (prima solo la domenica);
  - una proroga su Telegram che sostituisce la notizia ACTV ne eredita linee e fermate se non ne cita.
- **Banda**: aggiornando l'app il telefono ricontrolla i file con l'impronta (304 se invariati) invece di riscaricarli tutti (~250 KB per telefono
  a ogni versione).

### Novità della v31

Aggiornamento di consolidamento (analisi del sito vero del 15/11/2026, fonti: documentazione Render, Chromium, WebKit).
- **Protezioni**: «indietro» che non chiude l'app per sbaglio (3.3); barra dei messaggi di sistema (`public/js/sistema.js`) per notifiche da
  riattivare, nuova versione pronta, errori ripetuti; aggiornamento automatico dell'app installata quando va in secondo piano (controllo della
  versione al ritorno, al massimo ogni 30 minuti); errori imprevisti contati in forma anonima sul server.
- **Avvisi di arrivo e viaggio guidato**: riletti alla riapertura (difetto dalla v24), passaggio alla nuova istanza nei deploy, riattivazione delle
  notifiche perse (3.6). Ogni push mostra una notifica (v30.1).
- **Accessibilità**: «Dimensione del testo» nelle Informazioni (normale, grande, molto grande): ingrandisce l'interfaccia su ogni sistema, anche
  nell'app installata su iPhone dove le impostazioni del telefono non arrivano; lo zoom della pagina resta alla sola mappa (scelta di progetto).
  **v31.1**: ogni testo su una riga che non entra **scorre** (`public/js/scorri.js`) in tutta l'app (passaggi, fermate della corsa, titolo,
  campi e riepiloghi del pianificatore, avvisi nei pannelli, preferiti, «torna a…»), con sfumatura ai bordi; si ricalcola da solo quando cambiano
  contenuto, larghezza o dimensione del testo (anche senza ricaricare); fermo con «riduci movimento». Con il testo grande il foglio del dettaglio e
  di «In viaggio» è più alto e «In viaggio» si apre dall'inizio; la barra in basso resta su una riga.
- **Nomi corretti** (`nomi.js`): «Liberta'» → «Libertà», «Scorze'» → «Scorzè», «Nicolo'» → «Nicolò» (restano «Ca'», «Sant'», «dell'»); destinazioni
  senza parole ripetute («Tronchetto Tronchetto Fer» → «Tronchetto Fer»). Preferiti invariati: le chiavi delle zone riportano gli accenti all'apostrofo.
  I file fissi del CDN si rigenerano se il contenuto cambia (`genera-dati.js`); fino ad allora i telefoni li scaricano dal server.
- **Avvisi di servizio**: titoli tutti maiuscoli resi leggibili; testi senza emoji né indirizzi scritti per intero; proroga su Telegram con il link
  alla stessa pagina ACTV = un solo avviso (caso via Pio X). Linee e date si ricavano sempre dal testo originale.
- **Testi**: «ti avviso quando uscire/salire, cambiare e scendere» secondo il viaggio; «arriva 3 min prima/dopo» nelle soluzioni simili; nota delle
  soluzioni più corta; marea: «Prevista +90 cm lun 13:40: alcuni servizi di navigazione cambiano · piano ACTV»; Android: aiuto sulle app in sospensione.
- **Prove**: `tests/nomi.test.js`, `tests/memoria-telefono.test.js`, passaggio e riattivazione in `tests/push.test.js`, avvisi leggibili e via Pio X in
  `tests/avvisi.test.js`, `tests/ui/sistema.py`; passaggio provato anche con due server locali (vecchia e nuova istanza).

### Novità della v30

- **Viaggio guidato**, **I miei viaggi**, **condividi come testo** (calendario tolto nella v33.2), **avvisi e marea sulla soluzione** (sezione 3.4).
- **Carico sul server**: per un viaggio 2-6 avvisi (stesso meccanismo degli avvisi di arrivo, al massimo 8 per dispositivo); tempo reale solo della
  corsa che conta, ogni 30 s e solo con l'app davanti, senza tracciato (`/api/trip?lite=1`, circa un decimo dei dati); dispositivi senza Web Push:
  una sola lettura ogni 20 s per tutti gli avvisi (`/api/watch/poll?ids=…`). In secondo piano:
  nessun timer né richiesta dal telefono.
- **Avvisi**: «People Mover» è la linea **PM** automobilistica anche senza «linea PM» (non negli elenchi di reti, es. scioperi).
- Prove: `tests/viaggio.test.js` (orari di Venezia e cambio dell'ora, fasi, avvisi da attivare, testo, avvisi per data, memoria manomessa),
  `tests/push.test.js` (testi esci/cambio/scendi), `tests/avvisi.test.js` (People Mover), `tests/ui/viaggio.py` (telefono, schermo piccolo, computer, due temi).

### Novità della v29

- **Notifiche su iPhone**: il mittente delle notifiche (VAPID) ora è un indirizzo valido preso da sé (indirizzo pubblico del servizio);
  prima Apple le rifiutava (403). Nel log compare anche il motivo di un eventuale rifiuto.
- **Pianificatore più chiaro**: mezzi (Navigazione, Automobilistico) in cima alle opzioni, consigliata in evidenza, niente tempo fisso per
  salire, «coincidenza a rischio», giorno e ora con selettori dell'app, attesa sempre visibile (sezione 3.4).
- Prove: `tests/ui/run.py` (mezzi nel modulo, selettori dentro lo schermo, icone visibili, Esc), `tests/push.test.js` (mittente valido),
  `tests/percorso.test.js` (coincidenza a rischio).

### Novità della v28

- **Memoria del server sotto controllo**: solo le corse di ieri, oggi e domani; lettura a pezzi; protezione della memoria (sezione E).
  Misure sui file veri: orari bus ~360 → ~85 MB, navigazione ~70 → ~50 MB; avvio da ~40 s a pochi secondi.
- **«Programmato» e percorsi in qualsiasi data attuale e futura** coperta dai GTFS pubblicati da ACTV, con i file per giorno dal CDN.
- **Archivio GTFS pulito sempre**: restano solo le versioni usate da oggi in avanti (sezione A).
- **Pianificatore più furbo** (sezione 3.4, parametri in tabella): sale alla fermata più comoda della stessa corsa e fa i cambi con meno strada a piedi
  (sulle 2.520 ricerche di prova: da 10 e 52 casi sbagliati a 0); «arrivo entro» trova l'ultima partenza utile (partenze in media 17 minuti più
  tardi in metà delle ricerche, anticipo mediano 5 minuti); il costo conta sempre anche la durata; opzioni ridotte a tre scelte.
- **App**: nuovi tentativi limitati (attese crescenti, al massimo ~5 minuti) quando gli orari di un'altra data sono in caricamento o il server
  è occupato, poi un messaggio chiaro; il calendario di «Programmato» parte da oggi.
- Prove: `tests/memoria-giorni.test.js` (stessi risultati del file intero, CDN = ZIP, file alterati rifiutati, CDN spento, pulizia, memoria),
  `tests/percorso-v28.test.js` (fermata più comoda, ultima partenza utile con mezzi ogni 2 minuti, orari al minuto, preferenze).

### Novità della v27

- **MOSE nella marea** (`mose.js`, `/api/mose`): un semaforo generale sempre visibile con il titolo («MOSE attivo: 1 barriera sollevata su 4»,
  «2 barriere sollevate su 4», «tutte le barriere sollevate»: singolare e plurale concordati); «Barriere» apre e chiude i quattro semafori specifici
  (Treporti, San Nicolò, Malamocco, Chioggia) con un riepilogo («2 sollevate, 1 in movimento, 1 in recesso»): verde in recesso, giallo con
  sollevamento programmato, giallo lampeggiante in movimento, rosso sollevata (senza lampeggio con «riduci movimento»);
  orario del sollevamento programmato (se pubblicato) e soglia di 110 cm nel grafico; anello colorato sul pulsante della marea. Fonte citata
  con collegamento. La pagina dell'Autorità si legge solo a finestra aperta o con marea prevista oltre 90 cm.
- **Grafico della marea**: niente cursore sotto; si trascina sul grafico (dito o mouse) o si usano le frecce (±5 min), Pagina su/giù (±1 h), Inizio/Fine.
- **Pianificatore**: preferenze come le app di trasporto (Migliore, Meno cambi, Meno a piedi; tolti «Più veloce» e il tetto ai cambi); un cambio
  vale 8 minuti nella Migliore e 20 in Meno cambi; con «Arrivo» niente proposte che arrivano oltre 20 minuti prima (o 15 oltre la più vicina);
  inquadratura nella zona libera anche quando è piccola e di nuovo quando il foglio cambia altezza; × per togliere partenza o arrivo.
- **Pianificatore a livelli** (modulo → lista → dettaglio): scelti partenza e arrivo il modulo si riduce a una riga di riepilogo (punti, orario,
  opzioni) con «Modifica» per riaprirlo e «Riduci» per richiuderlo; toccando una soluzione il pannello si abbassa ancora (sul telefono foglio
  basso, con un pulsante per alzarlo); «Tutte le soluzioni», «Modifica» e il tasto indietro risalgono un livello alla volta. Tutto il percorso
  (mezzi, tratti a piedi, partenza e arrivo) resta nella parte libera della mappa: verificato su telefono, telefono piccolo, orizzontale e desktop.
- **Interfaccia**: colonna unica dei pulsanti a destra (preferiti e informazioni compresi) che scorre col dito e con la rotella quando lo spazio
  manca (tastiera, Programmato, schermi bassi); niente pulsanti +/− dello zoom; solo la mappa si ingrandisce (pizzico, doppio tocco e Ctrl
  bloccati sul resto; la dimensione del testo del sistema vale ancora); × per cancellare il testo nei campi; tolti «ora / Ns fa» accanto
  all'orologio e l'ora nel titolo del pannello fermata.
- **Temi**: i controlli nativi (calendario, orologio, menu, barre di scorrimento) seguono il tema del sito e non quello del sistema (icone di
  data e ora invisibili in chiaro con il telefono in scuro); «Opzioni» attivo leggibile anche sotto il puntatore; numerini rossi leggibili in scuro;
  etichetta «Ritardi» più scura in chiaro; simboli centrati sulla riga di testo.
- Prove: `tests/mose.test.js`, nuovi casi del pianificatore; in `tests/ui/run.py` colonna che scorre, zoom, × nei campi, MOSE (generale e barriere apribili), grafico con la tastiera, livelli del pianificatore.

### Novità della v26

Analisi misurata sul servizio pubblicato: il **flusso dei mezzi** è la voce principale di banda (~17 kB/min compressi per app aperta), di cui
un terzo è il tratto di linea dei mezzi (`path`); il **pianificatore** è la voce principale di CPU (~50 ms per calcolo nuovo, molto di più su Render).
- **Flusso**: `path` solo a zoom ≥ 14 e mai con «risparmio dati» (`&p=0`, −34 % di byte); `path` legato al rilevamento GPS, non più tolto e
  rimesso a ogni lettura del feed (un messaggio e un ridisegno in meno a ciclo); riconnessioni con attesa crescente (5 → 60 s).
- **Sicurezza e carico** (`security.js`): classi `plan` (90/min) e `sse` (30 aperture/min); blocco progressivo 1 → 5 → 15 → 60 minuti dopo 3
  sforamenti in 10 minuti o 3 token sbagliati, **solo** sulle richieste costose (avvisi di arrivo, flusso e file dell'app restano sempre serviti);
  massimo 24 richieste contemporanee per IP (avvisi di arrivo esclusi); budget di CPU del pianificatore (503 + Retry-After, l'app riprova da sola).
- **Misure aggregate** (`metriche.js`, `/api/metriche` con DIAG_TOKEN): solo in memoria, azzerate al riavvio.
- **Marea persistente**: workflow `archivio-marea.yml` → ramo `archivio-marea` (`marea/AAAA-MM-GG.jsonl`, 30 giorni, senza doppioni, valori
  mancanti segnati); all'avvio il server recupera le ultime 6 ore (`marea-archivio.js`): grafico e tendenza subito disponibili dopo un deploy.
- **Pagina nascosta**: fermi anche orologio, «tra N min», finestra marea aperta e riproduzione del Programmato; «riduci movimento»: i mezzi
  saltano alla nuova posizione invece di scorrere (meno CPU).
- **Interfaccia**: pannello e linguetta come un pezzo solo (bordo a filo, angolo arrotondato all'esterno, curva concava, ombra solo verso la
  mappa); ricerca vuota senza preferiti; con la tastiera aperta Percorso e crediti non salgono più sopra la tastiera e i risultati scorrono
  nell'area visibile; inquadratura del percorso con tutti i tratti (anche a piedi), che si ricentra solo quando cambi soluzione o punti.
- **Criteri permanenti** per ogni aggiornamento: [CRITERI.md](CRITERI.md).
- Prove: `tests/marea-archivio.test.js`, nuovi casi in `security.test.js` e `flusso.test.js`; in `tests/ui/run.py` linguetta, ricerca, tastiera,
  flusso a zoom basso, pagina nascosta e ripresa.

### Novità della v25

- **Dati fissi sul telefono**: fermate, linee e tracciati non si riscaricano più a ogni apertura (prima ~36 KB ogni volta solo per le fermate):
  restano salvati e si aggiornano solo con una nuova versione dei GTFS, scaricati dal **CDN jsDelivr** (ramo `dati`) invece che dal server.
  Il server pubblica solo le impronte (`/api/fissi`, poche centinaia di byte, di solito «non cambiato»). Riserve: raw.githubusercontent.com,
  poi il server (`/api/fisso`), poi i vecchi indirizzi. `/api/stops` e `/api/routes` ora rispondono «non cambiato» (ETag) a chi li ha già.
- **Percorsi a piedi lungo le strade**, calcolati sul telefono sulla rete pedonale di OpenStreetMap (mattonelle dal CDN, caricate solo dove
  servono): distanze vere verso le fermate vicine e per «tutto a piedi», fino a 30 minuti a passo svelto; tratti a piedi disegnati lungo calli e
  ponti, con la lunghezza, a pallini con un alone (colori diversi per mappa chiara e scura: la mappa disegna su canvas, quindi i colori
  sono in `percorso.js`, `draw()`, e si ridisegna al cambio di tema); scheda «A piedi» da toccare per vederlo sulla mappa. Il server non fa nessun calcolo in più.
- Workflow **`dati.yml`** e ramo **`dati`**; `fissi.js`, `scripts/genera-dati.js`, `scripts/pedoni-core.js`; `public/js/fissi.js`, `pedoni.js`, `camminata.js`.
- Sicurezza: la CSP ammette jsDelivr e raw.githubusercontent.com **solo per scaricare dati** (`connect-src`), mai script; ogni file è controllato
  con l'impronta SHA-256 data dal server prima dell'uso. Informativa privacy aggiornata (jsDelivr e GitHub come fonti dei file).
- Novità nella guida; service worker `v25`.
- **Da fare su Render dopo il deploy**: nulla (nessuna variabile nuova obbligatoria).

### Novità della v24

- **Centrale ACTV tolta** (era spenta con `ACTV_CENTRALE=0`): via `centrale*.js`, `/api/centrale` e le relative prove; il comportamento resta quello
  con la centrale spenta. Meno memoria e meno codice.
- **Tasto/gesto «indietro»** del sistema su tutti i livelli (`nav.js`).
- **Pannello**: comandi nella **linguetta** esterna, nome su una riga con scorrimento; verificati gli scorrimenti delle righe (continuo per le
  fermate successive, avanti e indietro per mezzo e stato).
- **Scala** proporzionata allo schermo (testi da 14 a 16 px di base, misure omogenee).
- **Mezzi «?»** nascosti di norma, pulsante per mostrarli in grigio.
- **Preferiti**: pannello dedicato (stella), percorsi con nome, riordino, copia di sicurezza e ripristino.
- **Persistenza**: gli avvisi di arrivo sopravvivono ai riavvii del server; memoria del browser «persistente».
- **Pianificatore**: «Programmato» al posto di «Pianificato»; date e orari della data scelta con lo stesso motore della modalità Programmato;
  mezzi *battelli / autobus e tram* (via il pulsante tram); cambi «al massimo 2»; controlli compatti; *Adesso · Partenza · Arrivo* con giorno e ora;
  a tutto schermo sul telefono mentre si scrive (tastiera); solo i mezzi del percorso sulla mappa; nuovo tentativo automatico mentre si caricano
  gli orari di un'altra data.
- Pulsante **«Percorso»** che scende quando spariscono i crediti della mappa.
- `SECURITY.md`; tolti `data/alilaguna.zip` e il riferimento ad adm-zip nei crediti.

---

## A. GTFS statici: perché non si sovrascrivono più

Problema risolto: scaricare e sovrascrivere il GTFS può mettere in uso un file **non ancora valido oggi** (o scaduto), e allora corse, fermate e codici non combaciano col feed in tempo reale.

**Archivio**: `data/gtfs/<nav|aut>/<inizio validità>_<hash>.zip`. Ogni versione con contenuto nuovo si *aggiunge* (mai sovrascritta). Le versioni si riconoscono dal contenuto (hash), quindi lo stesso file scaricato due volte non si duplica.

**Scelta della versione** (`gtfsstore.choose`, funzione pura e testata), per ogni servizio, in quest'ordine:
1. solo versioni che hanno **servizi attivi oggi** (data di Venezia, `calendar.txt` + `calendar_dates.txt` con aggiunte e rimozioni);
2. fra queste, quella che **combacia col feed realtime**: si confrontano i codici di corse/linee di un campione del feed con quelli di ogni versione; sotto il 50 % di corrispondenza la versione passa in coda;
3. a parità, quella con inizio di validità più recente già in vigore, poi la più recente aggiunta;
4. se **nessuna** è valida oggi: si usa la più vicina e il sistema lo segnala (`approx`, visibile in `/api/gtfs` e nei log).
Una versione **futura** resta in archivio e si attiva da sola alla sua data (il server rivaluta ogni 10 minuti, scarica ogni 3 ore).

**Pulizia (sempre, dalla v28)** (`gtfsstore.prune`): restano **solo** le versioni che servono, cioè quella che `choose` sceglie per almeno
una data da oggi in avanti e quella in uso adesso. Si eliminano le scadute, quelle ancora «valide» ma superate da una più recente e i file vecchi
(`data/actv_*.zip` compresi, se nessuna data li usa più). La pulizia avviene a ogni versione nuova, al cambio di giorno e all'avvio (server) e
nel workflow «Aggiorna GTFS ACTV» (repository). Se nessuna versione è valida si tiene la più vicina: non si cancella mai tutto.
**Corse in memoria (dalla v28)**: solo quelle di ieri, oggi e domani (fermate, linee e tracciati tutti); si rileggono da sole al cambio di
giorno senza perdere il tracciamento dei mezzi. Le versioni ACTV più lunghe (65.000 corse, 134 MB di orari) occupano così ~85 MB invece di ~360.
**Download**: ETag, 3 tentativi, scrittura atomica (file temporaneo + rinomina), controllo che sia davvero un ZIP con i file necessari. Un download fallito non tocca nulla.

---

## B. Eccezioni e contromisure del codice (elenco dettagliato)

### B.1 Distanze dalle fermate (`tracker.js`, `geo.js`)
Distanze in metri con approssimazione piana (111 000 m/° lat, 78 000 m/° lon a 45° N): precisa a ~0,3 % su scala urbana.
- **Zona di fermata**: da 40 m prima a 55 m dopo il palo (`ARR_BACK_M`, `PASS_M`). Oltre → "transitato".
- **Capolinea di partenza**: il mezzo sosta fino a 300 m prima / 250 m dopo il pallino (`TERM_BACK_M`, `TERM_M`).
- **Sosta lunga** (pensilina, fila): chi ha già sostato in fermata resta "in fermata" fino a **140 m** dopo il palo (`DWELL_FWD_M`) finché non c'è una prova di partenza.
- **Fuori tracciato**: oltre 120 m dalla linea (`OFFROUTE_M`) la proiezione sul percorso si ignora (deviazione).
- **Posizione lungo il tracciato**, non in linea d'aria: due fermate vicine in linea d'aria ma lontane sul percorso (calli, canali) non si confondono. Aggancio del GPS al tracciato entro 45 m (`SNAP_MAX_M`).
- **Fermi/in marcia**: sotto 1,2 m/s = fermo, sopra 2,5 m/s = in marcia; al capolinea la marcia deve durare 6 s per contare come partenza (manovre escluse).
- **Fermate equivalenti** (`stopgroups.js`): pali a ≤ 2 m con nomi compatibili sono la stessa fermata (stesse fermate duplicate nel GTFS). Griglia spaziale, niente confronto a coppie.
- **Zone** (`public/js/zones.js`): pali con lo stesso nome entro 300 m formano una zona con lettere (A, B…; "pontili" per i battelli).

### B.2 Gestione del feed realtime (`live.js`)
- **Coordinate fuori area** (fuori da lat 44,6–46,2 / lon 11,3–13,6, o 0,0): mezzo scartato ("fantasma").
- **Rilevamento vecchio**: > 3 min → disegnato ma segnalato "dato non aggiornato" (marker attenuato); > 20 min → non disegnato.
- **Timestamp nel futuro** oltre 1 min: orologio del feed sballato, si usa l'ora di arrivo.
- **Ritardi** oltre 4 ore: dato incoerente, ignorato. **Previsione stantia** (passata da > 4 min senza aggiornarsi): scartata.
- **Duplicati**: un mezzo che compare due volte vale per il rilevamento più recente. Una corsa assegnata a due mezzi diversi: si segue il più coerente col percorso; l'altro è segnalato come "duplicato" e non ruba la corsa.
- **Corsa di un altro giorno**: aggiornamenti con `start_date` diverso da oggi (servizio ancora aperto dopo mezzanotte compreso) sono saltati. Entità `is_deleted` saltate.
- **Collegamento universale degli ID** (`ids.js`): i codici del feed possono avere prefissi diversi dal GTFS (es. `…_792_…` vs `…_793_…`): si cerca per **suffisso unico**. Controllo di **coerenza** (stessa linea e orario di partenza entro 10 minuti, `START_TOL_S`) per non agganciare una corsa sbagliata; una **valvola di sicurezza** disattiva il collegamento per suffisso se troppe corse risultano incoerenti. Anche le fermate del feed si risolvono per suffisso.
- **Dimensione risposta** massima 20 MB; timeout; errori mai propagati al pubblico.
- **Fallback da orario** (`sim`): solo dopo 3 errori consecutivi o 3 minuti senza dati validi; i mezzi sono marcati `sim` e il pannello di stato lo dice ("posizioni da orario"). Appena il feed torna, si passa ai dati veri.
- **Feed fermo** (nessun dato nuovo da minuti): `stale` → avviso nella barra di stato.
- **Corse con più mezzi** (rinforzi in colonna): fino a 3 per corsa (`CO_MAX`), ciascuno col proprio stato e proprio passaggio; la corsa resta in elenco finché non è passato l'ultimo.
- **Nomi dei mezzi** (`util.js: vehName`): autobus `BUS n`, tram `TRAM n`, battelli `M/B` (1–99), `M/S` (100–300), `N/T` (navi traghetto riconosciute dal nome), altrimenti `M/N`.

### B.3 Etichette «in arrivo / in partenza / in fermata / tra N min» (`tracker.js`, `util.js: etaText`)
Macchina a stati monotona (la fermata corrente non torna mai indietro, salvo reset dopo 15 min di silenzio):
- `scheduled` lontano → `enroute` → **`approaching` "In arrivo"** (entro 150 m, oppure entro 350 m e < 75 s) → **`at` "In fermata"** (fermo nella zona) → **`departing` "In partenza"** (in marcia, o negli ultimi 30 s prima della partenza prevista) → **`departed` "Partito"**.
- Altrimenti "tra N min" (si aggiorna ogni secondo nel browser; sotto 45 s diventa "In arrivo").
- **Etichetta sempre neutra**: nel pannello fermata il testo sotto l'orario non prende più il colore di ritardo/anticipo (come nel pannello del mezzo). Il colore resta solo sull'orario.

### B.4 Mezzo ancora fermo in fermata (richiesta k)
Il feed toglie la fermata appena il mezzo arriva e indicherebbe già la successiva; il mezzo, però, è ancora lì.
- **Fermata trattenuta**: se il mezzo è stato visto fermo in una fermata, né il feed né l'orologio possono farla "avanzare" finché non c'è una prova di partenza (GPS oltre la zona, marcia sostenuta).
- **Senza GPS** la fermata si considera lasciata solo 20 s dopo la partenza prevista (orario + ritardo del feed, `HOLD_S`).
- Risultato: la fermata resta "In fermata" nel suo pannello, e la successiva non è segnata come "in arrivo" finché il mezzo non è davvero partito.

### B.5 Partenze appena avvenute (richiesta l)
- Nel pannello di una fermata restano per **2 minuti** (`DONE_MS`) le corse appena partite, con l'**orario reale di partenza** (rilevato da GPS/feed e registrato dal tracker), stessa formattazione delle altre ma **tutta in grigio**, etichetta "Partito", orario programmato barrato se c'è scostamento.
- Si registrano solo partenze di corse **seguite dall'inizio** (flag `known`): una corsa vista per la prima volta a metà percorso non genera false righe "partito".
- Le righe grigie si possono aprire come le altre.

### B.5b Un passaggio, una riga (`live.js: chooseTU, dedupePassages`)
Caso reale (Guglie, 4.1, 3/11): le corse delle 13:49 «in ritardo di 140 min» e delle 14:29 «+101» erano il battello della 16:09 (M/S 225): ACTV pubblica previsioni anche per corse che nessun mezzo fa e vi trascina il ritardo fino al primo mezzo che passa. Contromisure, valide anche per i mezzi senza GPS (non tutte le corse sono tracciate: il confronto è con il passaggio, non con il mezzo):
- la previsione di una corsa che cita un mezzo che il GPS mostra su **un'altra** corsa non vale per questa;
- corsa con la sola previsione del feed (nessun mezzo) e almeno 10 min di ritardo, la cui previsione cade sul passaggio di una corsa successiva della stessa linea con le stesse fermate fino al capolinea (±3 min dal suo tempo se ha dati propri; da 3 min prima a 20 min dopo l'orario se è solo programmata) e il cui ritardo «copre» la distanza tra i due orari: è un doppione, la previsione si scarta. La corsa successiva resta (mezzo o previsione propria); se non ha dati prende quel tempo quando differisce dall'orario di oltre un minuto, altrimenti resta «Da orario». Due mezzi localizzati non si toccano mai;
- oltre 40 min di ritardo senza una corsa su cui cadere: la previsione resta (non c'è una fonte indipendente per smentirla: il confronto con la centrale ACTV è stato tolto nella v24).

### B.6 Orari e calendario (`schedule.js`, `calendar.js`)
- Data/ora **di Venezia** (Europe/Rome) per ogni confronto, indipendente dal fuso del server.
- Corse oltre la mezzanotte (orari 24:xx del giorno di servizio precedente) gestite per entrambi i giorni.
- Data fuori dal periodo coperto dai calendari: si usa solo il giorno della settimana e il pannello lo segnala ("approssimato").
- Ritardo mostrato in **minuti interi** e orario previsto ricavato da quello: sempre coerenti fra loro.

---

## C. Sicurezza (`security.js`, `server.js`)
- **Intestazioni**: Content-Security-Policy rigida (`script-src 'self'`: **nessuno script in linea**; stili in linea ammessi solo per gli attributi generati dalla mappa), HSTS (con HTTPS), `nosniff`, `X-Frame-Options: DENY` + `frame-ancestors 'none'`, Referrer-Policy, Permissions-Policy (solo geolocalizzazione), COOP/CORP `same-origin`.
- **Dipendenze ridotte al minimo** (v22.6): niente più `adm-zip` (8 vulnerabilità segnalate da Dependabot). I GTFS si leggono con `zip.js`, un lettore ZIP interno basato su zlib di Node: solo lettura in memoria (nessuna estrazione su disco), metodi stored/deflate, niente cifratura né ZIP64, tetto per file (256 MB) imposto a zlib senza credere alla dimensione dichiarata («zip bomb»), controllo di dimensione e CRC-32, al massimo 2000 voci; download dei GTFS al massimo 120 MB. Restano solo `leaflet` e `protobufjs`.
- **Dati salvati nel browser** (v22.6): preferiti, percorsi salvati e avvisi di arrivo letti dalla memoria del browser vengono ricostruiti campo per campo (tipi, intervalli e lunghezze) e passano sempre da `esc()` prima di entrare nella pagina: un valore alterato non può diventare HTML.
- **Risposte dati** (`/api`): CSP `default-src 'none'; frame-ancestors 'none'`, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CORP `same-origin` (OWASP REST Security); le pagine tengono la CSP completa.
- **Token**: l'intestazione `Authorization: Bearer …` si legge senza espressioni regolari e con lunghezza limitata (nessun rischio di tempi esplosivi su intestazioni costruite ad arte).
- **HTTPS** forzato con `FORCE_HTTPS=1`; **TRUST_PROXY** per l'IP reale (l'intestazione `X-Forwarded-For` è ignorata se non c'è proxy fidato, altrimenti chiunque potrebbe falsificarla).
- **Limiti di frequenza** per IP e classe: API 1200/min, pesanti 300/min, statici 900/min, amministrazione 6/min (risposta 429 con `Retry-After`). Tabella con tetto di memoria.
- **SSE** (`/api/stream`): max 10 connessioni per IP e 400 totali.
- **Endpoint sensibili** con token `Bearer` (≥ 16 caratteri, confronto a tempo costante): `/api/audit`, `/api/gtfs`, debug marea (`DIAG_TOKEN`); ricarica GTFS solo `POST` con `ADMIN_TOKEN`. Senza token impostato: disattivati.
- **Validazione dei parametri** (id, orari, date, liste) con regole rigide; routing con `hasOwn` (nessun accesso a proprietà ereditate); errori interni mascherati ("errore interno"), dettagli solo nei log.
- **Risposta pubblica dei mezzi** limitata a campi in whitelist.
- **Timeout** anti-slowloris, chiusura ordinata (SIGTERM), file statici in memoria con ETag, niente elenco di cartelle, niente file fuori da `public/`.
- **Interfaccia**: tutto il testo che arriva da fuori passa da `esc()` prima di `innerHTML`; colori delle linee accettati solo come `#RRGGBB`; link esterni con `rel="noopener noreferrer"`; Leaflet servito dal proprio server (nessuno script da CDN esterne, quindi niente rischio di script compromessi); service worker che non intercetta mai `/api`.
- **CDN per i dati (v25)**: `connect-src` ammette `https://cdn.jsdelivr.net` e `https://raw.githubusercontent.com` solo per scaricare JSON
  (fermate, linee, tracciati, rete pedonale). `script-src` resta `'self'`: nessun codice arriva dal CDN. Gli indirizzi usano il numero di commit
  (immutabili) e il telefono controlla l'impronta SHA-256 data dal server prima di usare un file: un file alterato si scarta e si riscarica dal server.
  Le richieste al CDN partono senza cookie né pagina di provenienza (`credentials: 'omit'`, `referrerPolicy: 'no-referrer'`). Il contenuto
  passa comunque da `esc()` prima di entrare nella pagina, come ogni altro dato.
- **Accessibilità**: bersagli di tocco ≥ 44 px, contrasti WCAG AA, tastiera (Invio/Spazio sulle righe, Esc chiude), movimento ridotto rispettato, nessuna informazione solo a colori.

---

---

## D. Dati sul telefono e CDN (ramo `dati`)

**Perché.** Il piano gratuito di Render ha un tetto di banda in uscita. Le parti dei dati che cambiano di rado (fermate, linee, tracciati,
rete pedonale) non devono passare ogni volta dal server: le scarica il telefono **una volta** dal CDN jsDelivr, che le legge dal ramo `dati`
di GitHub, e le tiene salvate.

**Chi produce i file.** Il workflow `dati.yml` con `scripts/genera-dati.js`:
- `fissi/<nav|aut>/<versione>/{stops,routes,shapes}.json` per **ogni** GTFS in archivio (`versione` = prime 12 cifre dell'md5 dello ZIP),
  calcolati con `fissi.js`, lo **stesso** codice del server: i byte coincidono e quindi anche le impronte;
- `pedoni/m/<impronta>.json`: mattonelle di circa 1,1 × 1,1 km della rete pedonale OSM (stesse strade di `pedonale-core.js`; scale × 1,3),
  solo nella zona servita (entro ~3 km da una fermata). Oggi circa 1.600 mattonelle, 8 MB in tutto (3,7 MB compressi); quella più grande in
  centro storico ~90 kB. Il nome è l'impronta: una mattonella che non cambia resta lo stesso file e i telefoni non la riscaricano;
- `pedoni/i/<versione>.json` (indice delle mattonelle) e `pedoni/ultimo.json`;
- `indice.json`, scritto **dopo** il commit dei file, con il suo numero: gli indirizzi del CDN usano quel commit (`…/gh/utente/repo@<commit>/…`),
  quindi sono immutabili e restano in cache per sempre.

**Chi decide cosa è valido.** Il server legge `indice.json` da GitHub ogni 30 minuti e in `/api/fissi` pubblica, per la versione dei GTFS
**che sta usando**, l'impronta SHA-256 di ogni file e se quella versione è già sul CDN. Il telefono (`public/js/fissi.js`):
1. usa il file salvato se l'impronta coincide;
2. altrimenti lo scarica dal CDN (jsDelivr, poi raw.githubusercontent.com) e lo accetta solo se l'impronta coincide;
3. altrimenti dal server (`/api/fisso`), poi i vecchi indirizzi (`/api/stops`…). Il resto dell'app riceve gli stessi dati di prima.

**Allineamento.** Una versione dei GTFS scaricata dal server ma non ancora elaborata dal workflow non è «sul CDN» e si serve dal server finché
il workflow non la pubblica (parte da solo dopo «Aggiorna GTFS ACTV»). Quando cambia la versione in uso, l'app ricarica l'indice e scarica
solo i file nuovi; quelli vecchi si cancellano dal telefono.

**Percorsi a piedi** (`public/js/pedoni.js`, `camminata.js`). Le mattonelle si caricano quando la ricerca ci arriva (di solito 1-6 per un
percorso in centro storico, già salvate dalla seconda volta). Ogni punto si aggancia ai tratti di strada più vicini (entro 200 m; più di uno,
così un parcheggio o la strada del terminal non isolano il punto); poi Dijkstra (verso le fermate vicine, fermandosi alle 14 più vicine) o A*
(tra due punti), fino a 3 km. Se la rete non risponde entro 4 secondi si usa la linea d'aria e la rete servirà la volta dopo.

**Se il CDN non va.** Nulla si rompe: dati fissi dal server, percorsi a piedi in linea d'aria. Per spegnerlo apposta: `DATI_CDN=0`.
**Rifare subito i file**: GitHub → *Actions* → «Dati per i telefoni (CDN)» → *Run workflow* (`pedoni = 1` per la rete pedonale).
Licenze: rete pedonale © OpenStreetMap contributors, ODbL (i file derivati restano ODbL, vedi `LEGGIMI.md` nel ramo `dati`).

---

### Acqua alta (v33)

**Fonti.** Passerelle: tabella ufficiale «Atlante dei percorsi in quota su passerelle» (Comune di Venezia, Centro Maree / Veritas, `tot_pass.pdf` e
tavole per sestiere): 72 percorsi con quota di posa e lunghezza (ricontrollati il 21/11/2026 sul PDF: tutte le 74 righe tranne le due di
lunghezza 0, codici, metri e quote identici). Curva del suolo allagato: studio Comune/Insula (1,84 % a +90 … 54,39 % a +140) e
Centro Maree. **Quote misurate (v33.7)**: rilievo RAMSES delle pavimentazioni (Comune di Venezia – Insula S.p.A.), curve di livello ogni 1 cm,
pagine del Comune [Quote altimetriche del suolo cittadino](https://www.comune.venezia.it/it/content/quote-altimetriche-venezia)
(Centro Maree: progetto del Comune attuato da Insula nel 2011, «precisione centimetrica», quote su ZMPS, consultazione sul portale) e
[Curve di livello](https://www.comune.venezia.it/it/content/curve-livello) → `https://maps.ramses.it/media/download/curve-livello-shp.zip`
(332.908.824 byte; GML 550 MB, DXF 352 MB, TAB 155 MB sullo stesso server; `maps.insula.it` non risponde). Senza il rilievo le quote sono una
stima indicativa e l'app lo dice.

**Il rilievo RAMSES (verificato il 20/11/2026 sull'archivio).** 426.184 polilinee (419.834 chiuse), 45,5 milioni di vertici, 2.290 km di curve;
campi `LIVELLO_PS` (cm sullo **Zero Mareografico di Punta della Salute**, lo stesso riferimento della marea) e `LIVELLO_GE` (Genova): differenza
costante di 23 cm in tutte le curve. Quote 43–351 cm. Coordinate EPSG:3004 (Monte Mario / Italy zone 2). File del 21/06/2011; data dei rilievi
non dichiarata (il progetto è iniziato nel 2005). Copertura: città storica e Giudecca; **mancano** Tronchetto, Santa Marta e area portuale,
parte di Sant'Elena, San Giorgio, Sacca Fisola ovest, isole. Controlli: davanti alla Basilica 66 cm (Centro Maree: 63–70), Piazza 82 (80),
Rialto 104 (104), piazzale della stazione 134 (135) entro 40 m; lunghezza di calli allagate a +90/+100/+110/+120 cm: 1,1/5,1/16,9/36,0 %
(curva ufficiale della **superficie**: 1,8/5,2/14,0/28,8 %). Due implementazioni indipendenti (Python/SciPy e `ramses-core.js`) danno la stessa quota
nel 95 % dei punti della rete, ±1 cm nel 98 %. Diritti: vedi «Licenza e pubblicazione» qui sotto.

**Come si usa il rilievo** (`node scripts/genera-acqua.js public --ramses dati-ramses\curve-livello-shp.zip [--mattonelle …]`, ~15 s, ~250 MB di
memoria, solo sul computer): le curve si disegnano su una griglia di 0,5 m (dove più curve cadono nello stesso pixel resta la più bassa); la quota
di un punto della rete pedonale (ogni metro, ponti esclusi) è quella della curva più vicina entro 8 m: con curve ogni centimetro l'errore
dell'interpolazione è al più 1 cm. Le coordinate WGS84 si portano in EPSG:3004 con «Monte Mario to WGS 84 (4)» (Helmert a 7 parametri,
accuratezza ~4 m; il confronto con la rete di OpenStreetMap indica uno scarto di 1–2 m) e Gauss-Krüger: entro 1 mm da PROJ. Per ogni cella di
~10 m (`griglia_rilievo`) la **mediana** dei punti misurati, arrotondata a 2 cm (il minimo o il 10° percentile segnavano bagnate intere celle per un
avvallamento: 23 % di calli a +110 cm invece di 17 %); cella misurata se lo è almeno metà dei suoi punti (20.234 celle).

**File (v33.8).** `acqua/{indice,quote,passerelle}.json` sono **sempre** quelli della stima, con o senza `--ramses` (pubblicabili). Con `--ramses`
in più `acqua/rilievo/indice.json` (fonte, attribuzione, condizioni, `pubblicabile: false`, griglia delle tessere) e 13 tessere `<riga>_<colonna>.json`
di 120×120 celle (~1,2 km): 52,8 kB in tutto, 24,7 kB compressi, la più grande 11,4 kB (5,9 kB compressi). Sul telefono `acqua.js: composta()`
mette le tessere sopra la stima (quota misurata dove la tessera ha la cella, altrimenti stima); `livelli.js: prepara(riquadro)` scarica solo le
tessere della vista (o della zona del percorso, dal pianificatore, al più 2,5 s di attesa), verificate con l'impronta e salvate in «tpl-fissi-1».
Misure (Chromium, 21/11): a San Marco 2 tessere, da tutta la città 10; ~14 kB di memoria per tessera; 200.000 letture di quota in 22 ms.
Senza la cartella (404) tutto come prima; l'indice del rilievo resta salvato per l'uso senza rete, le tessere già viste anche.

**Cosa NON dice il rilievo** (scritto nell'app): una quota sotto la marea vuol dire acqua *possibile*: l'acqua entra dai tombini e dalle rive e
arriva quasi ovunque attraverso la rete dei gatoli, quindi non si toglie l'acqua dalle zone basse «chiuse» (un filtro di connessione in
superficie sarebbe sbagliato a Venezia); difese locali e rialzi successivi al rilievo non sono considerati (Piazza San Marco si allaga ancora da
circa +80 cm, 2026); subsidenza e lavori dal rilievo a oggi possono spostare le quote di qualche cm; i punti più bassi di una cella si bagnano
qualche cm prima della mediana; gradini, soglie e chiusini (elementi di discontinuità di RAMSES) non sono nell'archivio delle curve.

**Licenza e pubblicazione (21/11/2026; non è una consulenza legale).** Le condizioni d'uso del sito di Insula (smu.insula.it) consentono
l'uso, la riproduzione e l'elaborazione, anche parziale, dei contenuti pubblicati, indicando la fonte «Fonte informativa: Insula spa»; la
titolarità resta di Insula; vietano la vendita e la cessione a terzi dei dati e la commercializzazione degli elaborati; nessuna garanzia.
L'app è gratuita, senza pubblicità, senza donazioni (tolte nella v33.9) e senza compensi per l'autore. Quindi:
- le **tessere derivate** (`public/acqua/rilievo/`, mediana ogni ~10 m, 2 cm) si pubblicano con la fonte indicata sulla mappa (crediti sempre
  visibili quando ci sono quote misurate), nel menu Livelli e in Informazioni;
- l'**archivio originale** `curve-livello-shp.zip` non si ridistribuisce (`dati-ramses/` in `.gitignore`): si scarica dal sito di Insula.

Per l'online `genera-acqua.js` senza `--ramses`
produce gli stessi dati di prima (provato: griglia, quote e passerelle identiche; cambia solo il testo della nota).

**Come si fanno i file** (`node scripts/genera-acqua.js public`, oppure `--mattonelle <cartella>`; metodo in `scripts/acqua-core.js`):
1. ogni percorso si ricalca sulla rete pedonale tra i capi cercati per nome su OpenStreetMap, scegliendo la coppia di punti con la lunghezza più
   vicina a quella ufficiale. Aggancio al punto più vicino di un tratto (non solo agli incroci); se il percorso trovato è più lungo di quello
   ufficiale si accorcia alla lunghezza ufficiale. Oggi «tracciato» 72 su 72 (capi rivisti a mano sulle tavole); «indicativo» resta per i casi dubbi;
2. quote: punti certi = quota di posa delle passerelle (−3 cm) e pochi punti noti del Comune (Basilica, Piazza, Rialto, stazione); media pesata sulla
   distanza con una quota di fondo; nella città storica calibrazione sulla curva ufficiale (stesso ordine, lunghezze allagate come la curva);
   Murano, Burano-Mazzorbo, San Michele solo stima; fuori zona (Lido, Pellestrina, terraferma) nessun dato. Ponti esclusi: sempre asciutti;
3. uscita: `acqua/quote.json` (celle di ~20 m in caratteri, ~29 kB, 11 kB compressi), `acqua/passerelle.json` (~13 kB, 4 kB compressi), con `--ramses` anche `acqua/rilievo/` (tessere, sopra),
   `acqua/indice.json` (impronte SHA-256).

**Pianificatore** (`percorso.js`, `camminata.js`, `pedoni.js`, `acqua.js`), con la marea in città da +80 cm all'ora del tratto:
- i percorsi a piedi evitano i tratti allagati senza passerella se c'è un'altra strada (1 m bagnato pesa 8 m) e usano le passerelle posate;
- le distanze verso le fermate vicine mandate al server contano 1 m bagnato come 3 m (`EQUIV` in `pedoni.js`): le fermate raggiungibili solo
  con l'acqua scendono in classifica e i minuti a piedi tengono conto del passo più lento. I cambi a piedi tra due fermate li calcola il server
  e **non** considerano l'acqua (solo l'avviso sulla scheda);
- ogni scheda delle soluzioni dice «A piedi all'asciutto (stima)», «su passerella …» o «acqua possibile per circa N m, fino a ~X cm»; il dettaglio
  ha il riquadro della marea con il riepilogo e la nota su ogni tratto a piedi; sulla mappa in blu le parti con l'acqua, in arancio le passerelle.

**Sul telefono** (`livelli.js`): i file si scaricano solo quando un livello si accende (a mano o con la marea da +80 cm), si controllano con
l'impronta e restano in «tpl-fissi-1» (`/__acqua/<impronta>`, e dalla v33.7 anche l'ultimo indice valido in `/__acqua/indice`: **senza rete**
i livelli usano i file già salvati; serve però la marea, che arriva dalla rete o è già caricata nella pagina); il service worker non li intercetta.
Sulla mappa (v33.7) linea continua dove la quota è misurata, tratteggiata dove è stimata, con «Fonte informativa: Insula spa» nei crediti
quando ci sono quote misurate; nel pianificatore «(quote del rilievo)» o «(stima)»; nei testi «zone potenzialmente allagabili». In locale arrivano dal server come file
statici; **quando si pubblicherà** andranno sul ramo `dati` (passo da aggiungere a `dati.yml` dopo la rete pedonale) e il server li elencherà
in `/api/fissi`, così Render non li serve.

## E. Orari per giorno e memoria del server (v28)

**Il problema (14/11/2026).** ACTV ha pubblicato versioni che coprono fino al 15/01/2027: 65.272 corse e 134 MB di orari, il doppio di prima.
Leggerle per intero superava i 512 MB di Render: riavvii a ogni richiesta di «Programmato» su un'altra data, e dal 15/11 anche senza richieste.

**La soluzione, valida per ogni versione futura.**
1. *Corse dei soli giorni utili* (`gtfs.js`): la memoria dipende da quante corse ci sono in un giorno, non da quanto è lungo il file.
   Lettura a pezzi dello ZIP (`zip.js: stream`, `csv.js: eachRowStream`): il file decompresso non sta mai tutto in memoria.
2. *File per giorno sul CDN* (`orari.js`, workflow «dati»): per ogni data da domani alla fine dell'ultimo periodo coperto, la versione scelta
   (stessa regola del server) e il giorno prima e dopo. `orari/<src>/<versione>.json` (indice con l'impronta md5 completa dello ZIP e, per ogni
   giorno, il nome del file) e `orari/<src>/g/<impronta>.json` (corse del giorno; giorni uguali = un file solo). Oggi ~28 MB in tutto,
   30-80 KB compressi per giorno. Si rigenerano **a ogni versione nuova di ACTV** (dopo «Aggiorna GTFS ACTV») e **ogni notte** (via i giorni passati).
3. *Il server per un'altra data* scarica i tre giorni dal CDN (~1 s) e li usa SOLO se versione, impronta md5 dell'indice e impronta di ogni file
   coincidono; altrimenti legge dallo ZIP i soli tre giorni (sempre esatto). I test verificano che le due strade diano partenze e posizioni identiche.
4. *Protezione della memoria* (`memoria.js`): sopra 400 MB si liberano le cache e si rinvia il lavoro pesante (503 + `Retry-After`), sopra 450 MB
   anche i percorsi; lo stato è in `/api/metriche` (`protezione_memoria`). L'app riprova da sola con attese crescenti, al massimo ~5 minuti.
5. *Archivio pulito sempre* (sezione A).

**Telefono.** Gli orari di un'altra data arrivano ancora dal server (che ora li prende dal CDN): così partenze, mezzi sulla mappa e dettaglio
corsa restano calcolati da un solo codice, senza differenze tra telefono e server.

### Quante persone usano l'app (misure per giorno)
- `/api/metriche/giorni` (riservato, `DIAG_TOKEN`): per oggi e per gli ultimi 60 giorni (ora di Venezia) le **persone diverse stimate** e le
  **operazioni** riuscite (aperture dell'app, fermate e zone consultate, viaggi pianificati, corse aperte, avvisi di arrivo, calendario, marea, avvisi ACTV, MOSE, errori).
- Le persone si contano con un'impronta dell'IP mescolata a un sale casuale che cambia ogni giorno e resta solo in memoria: niente IP salvati,
  niente cookie, nessun collegamento tra giorni diversi. È una stima (più persone sullo stesso wifi contano una). Costo: un contatore per richiesta,
  al massimo ~3 MB di memoria al giorno, nessuna banda in più per gli utenti.
- I numeri vivono nella memoria del server e si perdono a ogni riavvio o deploy: per lo storico, ogni sera dal proprio computer
  `set DIAG_TOKEN=…` e `node scripts/metriche-giorno.js`, che aggiunge una riga per giorno a `metriche-giorni.csv` (apribile con Excel).
- Su Windows basta `metriche.bat` (doppio clic): menu per aggiornare il CSV, vedere i numeri nel browser senza salvarli o cambiare il token
  (cifrato con l'account di Windows in `%LOCALAPPDATA%\TPL-Venezia`, fuori dal progetto). Per l'esecuzione automatica: `metriche.bat csv`.
  CSV, token e pagine temporanee sono esclusi da GitHub (`.gitignore`).

