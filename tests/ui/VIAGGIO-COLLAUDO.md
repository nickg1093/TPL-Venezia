# Collaudo In viaggio v34.3

## Riproduzione

- `npm ci && npm test` (unità e regressioni esistenti).
- `AVVISI_ARCHIVIO=0 DATI_CDN=0 MAREA_ARCHIVIO=0 TRUST_PROXY=1 PORT=3111 node -r ./tests/fakefeed.js server.js`
- `pip install playwright && python -m playwright install chromium`
- `python tests/ui/viaggio-affidabile.py http://localhost:3111 /tmp/viaggio-ui`
- Ripetere con `TESTO=1.3` per schermo piccolo, tema scuro e testo ingrandito.

Gli screenshot e i log vengono prodotti da GitHub Actions. Le posizioni e l'orologio sono simulati: non è una prova sul campo.

## Checklist su telefono reale (non verificato sul campo)

1. Avviare Mestre FS → Piazzale Roma con tratto finale a piedi; confrontare discesa, Arrivo, orario del pianificatore e conto alla rovescia.
2. Restare alla fermata quando passa il mezzo: scegliere «Sto ancora aspettando» se in ritardo, poi «Ho perso il mezzo»; verificare origine GPS, destinazione e opzioni. Ripetere negando GPS, con GPS spento e in luogo chiuso.
3. Salire davvero sul mezzo, confermare «Sì, sono a bordo», toccare «Ricalcola da qui»: verificare che la ricerca parta dalla fermata di discesa, senza proporre partenze precedenti.
4. Scendere regolarmente e iniziare l'ultimo tratto a piedi; verificare che un aggiornamento della corsa non riporti il viaggiatore a bordo. Ripetere rimanendo a bordo oltre la fermata; verificare il suggerimento e la prossima fermata utile quando disponibile.
5. Con notifiche attive e poi negate, spegnere lo schermo per alcuni minuti e riaprire; controllare aggiornamenti, conservazione delle scelte e notifiche realmente ricevute.
6. Provare cambio a piedi con coincidenza, percorso dopo mezzanotte, rete disattivata/riattivata, lettore di schermo TalkBack/VoiceOver, zoom, pulsanti e tema scuro. Annotare data, modello, OS, condizioni e risultato senza acquisire coordinate personali nei log.

Non dichiarare superata una prova sul campo prima di averla eseguita.
