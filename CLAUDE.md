# Finanze — mappa per Claude (leggi questo prima di esplorare)

App personale di Federico: PWA su GitHub Pages + database Supabase. (Il vecchio motore Apps Script e i fogli Google sono stati dismessi il 1/12/2026.)
Rispondi in italiano. Le istruzioni manuali vanno date in chat, pronte da copiare.

## Dove sta cosa
| Cosa | Dove |
|---|---|
| App (HTML+CSS+JS in un file) | `nuova/index.html` (~140 KB) — NON leggerlo intero: usa `grep -n "/\* ====="` e leggi solo la sezione che serve |
| Motore (logica dati, gira nel browser) | `nuova/motore.js` — `api(azione, params, body)` → `MOTORE.chiama(...)` |
| Collegamento a Supabase | `nuova/config.js` (URL + chiave publishable, pubblici) |
| Service worker | `nuova/sw.js` (cache `finanze2-*`; `__BUILD__` lo scrive il deploy) |
| Mappa del mondo | `world.json` 113 KB alla radice — non leggerlo mai (l'app lo carica da `../world.json`) |
| Icone | `icon-180.png`, `icon-512.png` alla radice |
| Radice `/finanze/` | `index.html` = rimando a `nuova/`; `sw.js` = disinstalla il service worker della vecchia app |
| Database | `supabase/migrations/*.sql` (già applicate, in ordine) |
| Funzioni Supabase | `supabase/functions/mercati`, `supabase/functions/automatici` |
| Deploy app | `.github/workflows/app.yml` |

Sezioni di `nuova/index.html` (cerca il titolo): Stato & config · API · Caricamento · Render · Spese per categoria · Confronti spese · Ripartizione · Paesi · Obiettivo · Da dove viene la crescita · Form nuovo movimento · Patrimonio · Finanziamenti · Navigazione · Modalità demo · Avvio · Blocco Face ID · Movimenti automatici · Accesso (Supabase).
Viste: `v-home`, `v-mov`, `v-pat`, `v-inv`, `v-cfr`, `v-set`. Memoria locale con prefisso `fin2_`.
Ambito 👤/👥 (pulsante `ambBtn`, `S.amb`, `MOTORE.ambito()`): tutte le schede mostrano i conti personali o il cointestato (conti con `nel_patrimonio=false`): saldo, storico mese per mese (ricostruito dal saldo noto `saldo_iniziale` alla `data_saldo_iniziale`), Confronti, obiettivo (in `impostazioni.dati.cointestato`). Il cointestato non ha investimenti né finanziamenti; il budget vale solo per i personali; lo Storico NW si salva solo per i personali. Memoria locale separata (`KA(chiave)`, `mov_c_…`, `dash_c`).

## Deploy
- App: push su `main` → GitHub Pages (https://casagrandewebdesign-droid.github.io/finanze/nuova/), versione scritta in automatico. Non toccare `VERSIONE` né il nome della cache.
- Database: nuove migrazioni in `supabase/migrations/NNNN_nome.sql` e applicale col connettore Supabase (`apply_migration`).
- Funzioni: si pubblicano col connettore Supabase (`deploy_edge_function`, `verify_jwt=false`: controllano da sole l'accesso). Tieni il file nel repo uguale a quello pubblicato.

## Motore (`nuova/motore.js`)
- Stesse azioni e stessi dati del vecchio motore Apps Script, così l'interfaccia è invariata: config, dashboard, movimenti, storico, init, add/update/conferma/deleteMovimento, update/add/deleteInvestimento, addAcquisto, add/updateOrdine, deleteAcquisto, aggiornaPrezzi, aggiornaEsposizione, infoTitolo, storicoInvestimento, finanziamenti, impostazioni, salvaImpostazioni, collegamenti, nuovaChiave, eliminaChiave, collegaGmail, leggiGmail.
- Nuova azione = funzione in motore.js + riga in `AZIONI`. Dopo una scrittura chiama `M.svuota()` (cache in memoria).
- Movimenti: nel db importo positivo + `segno`; all'app arrivano con il segno (uscite negative) e `tipo` = uscite/entrate/mov dalla categoria (uscita/entrata/trasferimento).
- Test: apri l'app nel browser (accesso fatto) e usa `api(...)` dalla console.

## Funzioni Supabase
- `mercati`: prezzi (Yahoo/FT), infoTitolo (Yahoo/FT/OpenFIGI), esposizione (FT/justETF/finanzen.net), storicoPrezzi. Dall'app con il login (RLS).
- `automatici`: Comandi iPhone con header `x-chiave` (una chiave per persona, con nome — es. Federico, Miriana — creata in app → Impostazioni, salvata come sha256 in `chiavi_api`): `{tipo:'carta'|'sms'|'banca', …}`; per `carta` il campo `conto` (nome, es. "Cointestato", o cifre finali) sceglie il conto, altrimenti il personale; il nome della chiave finisce nella nota. Gmail con OAuth (secret `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, progetto Google Cloud "Finanze" sulla Gmail della banca, redirect = URL della funzione): refresh token in `gmail_collegamento`; ogni email letta in `email_banca`; email di altri conti → conto con le stesse cifre finali (`conti.numero_finale`), altrimenti saltate.
- Timer (pg_cron, header `x-cron-segreto` = tabella `cron_segreto`, service role): prezzi ogni 2 ore 8-22, esposizione la domenica, Gmail ogni 15 minuti.

## Database (progetto Supabase "finanze")
- id `khijypdsglantnhgfrty` (Francoforte), https://khijypdsglantnhgfrty.supabase.co. Un solo utente (Federico), RLS "solo le mie righe" su tutte le tabelle.
- Tabelle: conti, categorie (budget), regole (applicate da trigger a ogni nuovo movimento; senza regola e fonte ≠ app → da verificare), movimenti, investimenti (`campi` jsonb = colonne libere del vecchio foglio), acquisti (ordini, `tipo` acquisto/vendita), storico_investimenti, storico_nw (il mese corrente si salva da solo quando l'app lo legge), finanziamenti, impostazioni, email_banca, chiavi_api, gmail_collegamento, cron_segreto.
- Conto **Cointestato** (Fideuram, `numero_finale` 081, fuori dal patrimonio): storico 11/2025 → 11/2026 importato dall'export Excel della banca (fonte `import`, `fonte_id` = `coint-<md5>`, categorie della banca ricondotte alle proprie, nuova categoria "Casa e utenze"). Le email del conto 081 arrivano lì da sole.
- Storico importato il 1/12/2026: 1.336 movimenti da Asset (fonte `asset`, `fonte_id` = `asset-<riga>`, nota = vecchia colonna Fonte; `senza_data` = giorno non indicato, data = 1° del mese), 85 mesi di Storico NW, investimenti/ordini/finanziamenti dal vecchio foglio Database.

## Riferimenti
- Sito: https://casagrandewebdesign-droid.github.io/finanze/nuova/ (privacy: `nuova/privacy.html`, usata dalla schermata di consenso Google)
- Repo gemello: `casagrandewebdesign-droid/bollette` (app Bollette, ancora con Apps Script)
