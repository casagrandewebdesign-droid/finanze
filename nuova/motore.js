/**
 * FINANZE — motore su Supabase (sostituisce il motore Apps Script)
 * ----------------------------------------------------------------
 * Gira nel browser, dentro l'app, e risponde alle stesse azioni del vecchio motore
 * con gli stessi dati: l'interfaccia della vecchia app funziona senza modifiche.
 *   MOTORE.collega(client, userId)          dopo il login
 *   MOTORE.chiama(azione, params, body)     al posto della chiamata ad Apps Script
 * Sicurezza: ogni lettura e scrittura passa dalla RLS di Supabase (solo le righe dell'utente).
 * Le azioni che devono leggere siti esterni (prezzi, ISIN, esposizione, grafico dei prezzi)
 * passano dalla funzione Supabase "mercati" (vedi supabase/functions/mercati).
 */
(function () {
  'use strict';
  let db = null, uid = null, cache = {}, ambito = 'personale';   // ambito: 'personale' | 'cointestato'
  const M = {};

  M.collega = (client, userId) => { db = client; uid = userId; cache = {}; };
  M.svuota = () => { cache = {}; };
  /** Statistiche dei conti personali o del cointestato (conti fuori dal patrimonio). Patrimonio e investimenti restano personali. */
  M.ambito = a => { const n = a === 'cointestato' ? 'cointestato' : 'personale'; if (n !== ambito) { ambito = n; cache = {}; } return ambito; };

  /* ============ utilità ============ */
  const round2 = n => Math.round(n * 100) / 100;
  const round6 = n => Math.round(n * 1e6) / 1e6;
  const num = v => {
    if (typeof v === 'number') return v;
    if (v === '' || v === null || v === undefined) return 0;
    let s = String(v).replace(/[€%\s]/g, '');
    if (s.indexOf(',') > -1) s = s.replace(/\./g, '').replace(',', '.');
    const n = parseFloat(s); return isNaN(n) ? 0 : n;
  };
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => { d = d instanceof Date ? d : toDate(d); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const ym = d => ymd(d).slice(0, 7);
  function toDate(v) {
    if (v instanceof Date) return v;
    if (!v) return new Date();
    const s = String(v); let m;
    if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) return new Date(+m[1], +m[2] - 1, +m[3], 12);
    if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) return new Date(+(m[3].length === 2 ? '20' + m[3] : m[3]), +m[2] - 1, +m[1], 12);
    const d = new Date(s); return isNaN(d) ? new Date() : d;
  }
  function errore(msg, server = true) { const e = new Error(msg); e.server = server; return e; }
  async function q(p) {
    const { data, error } = await p;
    if (error) {
      const rete = /fetch|network|load failed|connessione/i.test(error.message || '');
      throw errore(error.message || String(error), !rete);
    }
    return data;
  }
  /** Tutte le righe di una tabella (Supabase ne restituisce al massimo 1000 per volta) */
  async function tutte(tab, sel = '*', ordina) {
    const out = [];
    for (let da = 0; ; da += 1000) {
      let r = db.from(tab).select(sel).range(da, da + 999);
      if (ordina) r = r.order(ordina);
      const pezzo = await q(r);
      out.push(...pezzo);
      if (pezzo.length < 1000) return out;
    }
  }
  const memo = (k, f) => cache[k] || (cache[k] = f().catch(e => { delete cache[k]; throw e; }));

  /* ============ dati di base ============ */
  const TIPO = { uscita: 'uscite', entrata: 'entrate', trasferimento: 'mov' };
  const base = () => memo('base', async () => {
    const [conti, cat, reg] = await Promise.all([
      q(db.from('conti').select('*').order('creato')),
      q(db.from('categorie').select('*').order('tipo').order('ordine').order('nome')),
      q(db.from('regole').select('*')),
    ]);
    const by = (l, k) => Object.fromEntries(l.map(x => [x[k], x]));
    return { conti, cat, reg, catId: by(cat, 'id'), catNome: by(cat, 'nome'), contoId: by(conti, 'id'), contoNome: by(conti, 'nome') };
  });

  const ETICHETTA = { app: 'App', banca: 'Banca', carta: 'Carta', import: 'Import', asset: 'Asset', sms: 'SMS' };
  function movJson(r, b) {
    const c = b.catId[r.categoria_id], co = b.contoId[r.conto_id];
    const n = r.fonte === 'asset' ? Number(String(r.fonte_id || '').replace(/\D/g, '')) || 0 : 0;
    // Asset: la vecchia colonna Fonte; carta: "Apple Pay · <carta>"; banca e app: l'etichetta
    let fonte = r.fonte === 'asset' ? (r.note || 'Asset') : r.fonte === 'carta' && r.note ? r.note : (ETICHETTA[r.fonte] || r.fonte);
    if (r.da_verificare) fonte += ' · DA VERIFICARE';
    return {
      id: r.id, data: r.data, importo: round2(r.segno === 'uscita' ? -Number(r.importo) : Number(r.importo)),
      tipo: c ? TIPO[c.tipo] : '', categoria: c ? c.nome : '', conto: co ? co.nome : '',
      descrizione: r.descrizione || '', fonte,
      // come nel vecchio motore: a parità di data, le righe più in alto di Asset sono le più recenti
      creato: r.fonte === 'asset' ? 1e9 - n : (Date.parse(r.creato) || 0),
      senzaData: !!r.senza_data,
    };
  }
  const movsAll = () => memo('movs', async () => {
    const b = await base();
    const rows = await tutte('movimenti', 'id,data,importo,segno,categoria_id,conto_id,descrizione,fonte,fonte_id,da_verificare,note,creato,senza_data', 'data');
    return rows.map(r => movJson(r, b));
  });
  const tipoOf = mv => mv.tipo || (mv.importo >= 0 ? 'entrate' : 'uscite');
  const ordinaMov = (a, b) => (a.data < b.data ? 1 : a.data > b.data ? -1 : b.creato - a.creato);

  /* ============ letture ============ */
  async function config() {
    const b = await base();
    return {
      categorie: b.cat.filter(c => c.attiva).map(c => ({ tipo: TIPO[c.tipo], nome: c.nome, budget: num(c.budget) })),
      conti: b.conti.filter(c => c.attivo).map(c => ({ nome: c.nome, tipo: c.tipo === 'cointestato' ? 'cointestato' : 'liquidità' })),
    };
  }

  /** Movimenti dell'ambito scelto: personale = conti nel patrimonio (e senza conto), cointestato = conti fuori dal patrimonio */
  async function movsAmbito() {
    const [b, movs] = await Promise.all([base(), movsAll()]);
    const fuori = new Set(b.conti.filter(c => !c.nel_patrimonio).map(c => c.nome));
    return movs.filter(mv => (ambito === 'cointestato') === fuori.has(mv.conto));
  }
  async function movimenti(mese) {
    const m = mese || ym(new Date());
    return (await movsAmbito()).filter(mv => mv.data.slice(0, 7) === m).sort(ordinaMov);
  }

  // ---- investimenti e ordini ----
  const invDati = () => memo('inv', async () => {
    const [inv, acq] = await Promise.all([tutte('investimenti', '*', 'nome'), tutte('acquisti', '*', 'data')]);
    return { inv, acq };
  });
  function parseClasse(s) {
    s = String(s || '').trim().toLowerCase();
    if (!s) return null;
    if (/^az/.test(s)) return { az: 100, ob: 0, lq: 0 };
    if (/^ob/.test(s)) return { az: 0, ob: 100, lq: 0 };
    if (/^(li|mo)/.test(s)) return { az: 0, ob: 0, lq: 100 };
    const m = s.match(/(\d+(?:[.,]\d+)?)\D+(\d+(?:[.,]\d+)?)\D+(\d+(?:[.,]\d+)?)/);
    if (m) { const a = num(m[1]), o = num(m[2]), l = num(m[3]), t = a + o + l; if (t) return { az: a / t * 100, ob: o / t * 100, lq: l / t * 100 }; }
    return null;
  }
  function fmtClasse(c) {
    if (!c) return '';
    if (typeof c !== 'object') return String(c);
    if (c.az >= 99.99) return 'Azioni';
    if (c.ob >= 99.99) return 'Obbligazioni';
    if (c.lq >= 99.99) return 'Monetario';
    return 'Misto ' + [c.az, c.ob, c.lq].map(x => String(Math.round(x * 100) / 100).replace('.', ',')).join('/');
  }
  const acqJson = (a, nome) => ({
    id: a.id, data: a.data, investimento: nome, tipo: a.tipo === 'vendita' || num(a.quote) < 0 ? 'vendita' : 'acquisto',
    importo: num(a.importo), prezzo: num(a.prezzo), quote: num(a.quote), commissioni: num(a.commissioni), note: a.note || '',
  });
  const ordinaAcq = (a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : (a.tipo === 'acquisto' ? -1 : 1));

  function xirr(flows) {
    if (flows.length < 2) return null;
    flows = flows.slice().sort((a, b) => a.d - b.d);
    const t0 = flows[0].d.getTime(), yrs = f => (f.d.getTime() - t0) / 31557600000;
    if (yrs(flows[flows.length - 1]) < 30 / 365) return null;
    const npv = r => flows.reduce((s, f) => s + f.v / Math.pow(1 + r, yrs(f)), 0);
    let lo = -0.99, hi = 10, flo = npv(lo);
    if (flo * npv(hi) > 0) return null;
    for (let i = 0; i < 200; i++) {
      const mid = (lo + hi) / 2, fm = npv(mid);
      if (Math.abs(fm) < 1e-7) return mid;
      if (flo * fm < 0) hi = mid; else { lo = mid; flo = fm; }
    }
    return (lo + hi) / 2;
  }
  /** Costo medio: le vendite tolgono dal versato il costo medio delle quote vendute */
  function riepilogo(lista, valore) {
    let quote = 0, costo = 0, realizzato = 0, nA = 0, nV = 0;
    const flows = [];
    lista.forEach(a => {
      if (a.tipo === 'vendita' || a.quote < 0) {
        const qv = Math.abs(a.quote), medio = quote ? costo / quote : 0, inc = Math.abs(a.importo);
        costo -= medio * qv; quote -= qv; realizzato += inc - medio * qv; nV++;
        flows.push({ d: toDate(a.data), v: inc });
      } else { quote += a.quote; costo += a.importo; nA++; flows.push({ d: toDate(a.data), v: -a.importo }); }
    });
    if (quote < 1e-6) { quote = 0; costo = 0; }
    if (valore > 0) flows.push({ d: new Date(), v: valore });
    const x = xirr(flows);
    return {
      n: lista.length, acquistiN: nA, venditeN: nV, quote, versato: round2(costo),
      prezzoMedio: quote ? costo / quote : null, realizzato: nV ? round2(realizzato) : null,
      primo: lista.length ? lista[0].data : '', ultimo: lista.length ? lista[lista.length - 1].data : '',
      annualizzato: x === null ? null : round2(x * 100), acquisti: lista.slice(-120).reverse(),
    };
  }
  /** Le colonne del vecchio foglio Investimenti (l'app le legge da "campi") */
  function campiDi(r) {
    const v = x => (x === null || x === undefined ? '' : (typeof x === 'string' && /^-?\d+(\.\d+)?$/.test(x) ? Number(x) : x));
    return Object.assign({
      'Nome': r.nome, 'Codice (ISIN/ticker)': r.codice || '', 'Quote': v(r.quote), 'Prezzo': v(r.prezzo), 'Valore': v(r.valore_manuale),
      'Versato': v(r.versato), 'Aggiornato': r.aggiornato ? ymd(new Date(r.aggiornato)) : '', 'Classe': r.classe || '',
      'Fonte prezzo': r.fonte_prezzo || '', 'Data prezzo': r.data_prezzo || '', 'Gruppo': r.gruppo || '',
    }, r.campi || {});
  }
  function invJson(r, acq) {
    const q0 = num(r.quote), pr = num(r.prezzo), versato = num(r.versato);
    const valore = q0 && pr ? q0 * pr : num(r.valore_manuale);
    const o = {
      nome: r.nome, codice: r.codice || '', quote: q0, prezzo: pr, valore: round2(valore), versato,
      rendimento: versato ? round2((valore - versato) / versato * 100) : null,
      aggiornato: r.aggiornato ? ymd(new Date(r.aggiornato)) : '',
      classe: parseClasse(r.classe), fontePrezzo: r.fonte_prezzo || '', dataPrezzo: r.data_prezzo || '',
      gruppo: r.gruppo || '', campi: campiDi(r),
    };
    const lista = acq.filter(a => a.investimento_id === r.id).map(a => acqJson(a, r.nome)).sort(ordinaAcq);
    if (lista.length) {
      const q = lista.reduce((s, a) => s + a.quote, 0);
      if (o.prezzo) o.valore = round2(q * o.prezzo);
      o.pac = riepilogo(lista, o.valore);
      o.quote = q; o.versato = o.pac.versato;
      o.rendimento = o.versato ? round2((o.valore - o.versato) / o.versato * 100) : null;
    }
    return o;
  }
  async function investimenti() {
    const { inv, acq } = await invDati();
    return inv.filter(r => r.attivo !== false).map(r => invJson(r, acq));
  }

  async function dashboard(mese) {
    const m = mese || ym(new Date());
    return memo('d_' + ambito + '_' + m, async () => {
      const [y, mm] = m.split('-').map(Number);
      const prev = ym(new Date(y, mm - 2, 15));
      const [b, movs, invs, mieiMovs] = await Promise.all([base(), movsAll(), investimenti(), movsAmbito()]);
      // saldo dei conti: saldo iniziale + movimenti dalla data del saldo iniziale in poi
      // conti dell'ambito: personali (nel patrimonio) oppure il cointestato; il cointestato non ha investimenti
      const coint = ambito === 'cointestato';
      const conti = b.conti.filter(c => c.attivo && (coint ? !c.nel_patrimonio : c.nel_patrimonio)).map(c => {
        const da = c.data_saldo_iniziale || '0000-00-00';
        const delta = movs.filter(mv => mv.conto === c.nome && !mv.senzaData && mv.data >= da).reduce((s, mv) => s + mv.importo, 0);
        return { nome: c.nome, tipo: 'liquidità', saldo: round2(num(c.saldo_iniziale) + delta), saldoImpostato: !!c.data_saldo_iniziale };
      });
      const liquidita = round2(conti.reduce((s, c) => s + c.saldo, 0));
      const invAmbito = coint ? [] : invs;
      const totInv = round2(invAmbito.reduce((s, i) => s + i.valore, 0));
      // entrate, uscite e categorie del mese: solo l'ambito scelto (personale o cointestato)
      const delMese = mieiMovs.filter(mv => mv.data.slice(0, 7) === m);
      const somma = (l, t) => l.filter(mv => tipoOf(mv) === t).reduce((s, mv) => s + mv.importo, 0);
      const entrate = somma(delMese, 'entrate'), uscite = -somma(delMese, 'uscite'), investito = -somma(delMese, 'mov');
      const uscitePrec = -somma(mieiMovs.filter(mv => mv.data.slice(0, 7) === prev), 'uscite');
      const spesoPer = {};
      delMese.filter(mv => tipoOf(mv) === 'uscite').forEach(mv => (spesoPer[mv.categoria] = (spesoPer[mv.categoria] || 0) - mv.importo));
      const budget = b.cat.filter(c => c.tipo === 'uscita' && ((!coint && num(c.budget) > 0) || spesoPer[c.nome])).map(c => {
        const bu = coint ? 0 : num(c.budget), sp = round2(spesoPer[c.nome] || 0);   // il budget vale solo per i conti personali
        return { categoria: c.nome, budget: bu, speso: sp, residuo: round2(bu - sp), uso: bu ? sp / bu : null };
      }).sort((a, z) => (z.uso || 0) - (a.uso || 0));
      const budgetTot = budget.reduce((s, x) => s + x.budget, 0);
      const spesoInBudget = budget.filter(x => x.budget > 0).reduce((s, x) => s + x.speso, 0);
      const oggi = new Date(), fine = new Date(y, mm, 0).getDate();
      const giorniRimasti = m === ym(oggi) ? fine - oggi.getDate() + 1 : 0;
      return {
        mese: m, patrimonio: round2(liquidita + totInv), liquidita, investimentiTotale: totInv, conti, investimenti: invAmbito,
        entrate: round2(entrate), uscite: round2(uscite), investito: round2(investito), saldo: round2(entrate - uscite),
        uscitePrec: round2(uscitePrec), tassoRisparmio: entrate ? round2((entrate - uscite) / entrate * 100) : null,
        budget, budgetTotale: round2(budgetTot), budgetResiduo: round2(budgetTot - spesoInBudget),
        alGiorno: giorniRimasti ? round2(Math.max(0, budgetTot - spesoInBudget) / giorniRimasti) : null,
        ultimi: mieiMovs.slice().sort(ordinaMov).slice(0, 30),   // ultimi 30 movimenti, di qualsiasi mese
        ambito, _v2: true,
      };
    });
  }

  /** Crescita del patrimonio: Storico NW + flussi mensili dai movimenti. Salva anche la foto del mese. */
  /** Saldo del cointestato a fine mese, ricostruito dai movimenti partendo dal saldo noto (saldo_iniziale alla sua data) */
  async function storicoCointestato() {
    const [live, b, movs] = await Promise.all([dashboard(), base(), movsAmbito()]);
    const conti = b.conti.filter(c => c.attivo && !c.nel_patrimonio);
    const mesi = [];
    const primo = movs.reduce((m, mv) => (mv.data < m ? mv.data : m), live.mese + '-01').slice(0, 7);
    for (let [y, mm] = primo.split('-').map(Number); ; mm++) {
      if (mm > 12) { y++; mm = 1; }
      const k = y + '-' + pad(mm); mesi.push(k); if (k >= live.mese) break;
    }
    const saldoA = (fine) => conti.reduce((tot, c) => {
      const D = c.data_saldo_iniziale || '0000-00-00';
      let v = num(c.saldo_iniziale);
      movs.forEach(mv => { if (mv.conto !== c.nome) return;
        // saldo_iniziale = saldo all'inizio del giorno D (come nella Home): i movimenti da D in poi si sommano, quelli prima si tolgono
        if (mv.data >= D && mv.data <= fine) v += mv.importo; else if (mv.data > fine && mv.data < D) v -= mv.importo; });
      return tot + v;
    }, 0);
    const flussi = {};
    movs.forEach(mv => { const k = mv.data.slice(0, 7), t = tipoOf(mv), f = flussi[k] || (flussi[k] = { entrate: 0, uscite: 0, investito: 0 });
      if (t === 'entrate') f.entrate += mv.importo; else if (t === 'uscite') f.uscite -= mv.importo; else if (t === 'mov') f.investito -= mv.importo; });
    const punti = mesi.map(k => {
      const [y, mm] = k.split('-').map(Number), fine = ymd(new Date(y, mm, 0));
      const f = flussi[k] || { entrate: 0, uscite: 0, investito: 0 };
      return { mese: k, valore: k === live.mese ? live.patrimonio : round2(saldoA(fine)), nota: '',
        entrate: round2(f.entrate), uscite: round2(f.uscite), investito: round2(f.investito) };
    });
    return { punti, attuale: live.patrimonio, liquidita: live.liquidita, investimenti: 0 };
  }
  async function storico() {
    if (ambito === 'cointestato') return storicoCointestato();
    const [righe, live, movs, b] = await Promise.all([
      q(db.from('storico_nw').select('data,totale,note').order('data')), dashboard(), movsAll(), base()]);
    const punti = righe.map(r => ({ mese: r.data.slice(0, 7), valore: round2(num(r.totale)), nota: r.note || '' }));
    const cur = punti.find(x => x.mese === live.mese);
    // il mese corrente usa il valore calcolato adesso, e lo salva: così lo storico cresce da solo
    if (!cur || Math.abs(cur.valore - live.patrimonio) >= 0.01) {
      db.from('storico_nw').upsert({ data: live.mese + '-01', totale: live.patrimonio, liquidita: live.liquidita,
        investimenti: live.investimentiTotale }, { onConflict: 'user_id,data' }).then(() => {}, () => {});
    }
    if (cur) cur.valore = live.patrimonio; else punti.push({ mese: live.mese, valore: live.patrimonio, nota: '' });
    punti.sort((a, z) => (a.mese < z.mese ? -1 : 1));
    const fuori = new Set(b.conti.filter(c => !c.nel_patrimonio).map(c => c.nome));
    const flussi = {};
    movs.forEach(mv => {
      if (fuori.has(mv.conto)) return;
      const k = mv.data.slice(0, 7), t = tipoOf(mv), f = flussi[k] || (flussi[k] = { entrate: 0, uscite: 0, investito: 0 });
      if (t === 'entrate') f.entrate += mv.importo; else if (t === 'uscite') f.uscite -= mv.importo; else if (t === 'mov') f.investito -= mv.importo;
    });
    punti.forEach(p => { const f = flussi[p.mese]; if (f) { p.entrate = round2(f.entrate); p.uscite = round2(f.uscite); p.investito = round2(f.investito); } });
    return { punti, attuale: live.patrimonio, liquidita: live.liquidita, investimenti: live.investimentiTotale };
  }

  /* ============ scritture: movimenti ============ */
  function fonteDb(s) {
    s = String(s || '').toLowerCase();
    if (/^sms/.test(s)) return 'sms';
    if (/banca/.test(s)) return 'banca';
    if (/carta|wallet|apple pay/.test(s)) return 'carta';
    return 'app';
  }
  async function addMovimento(d) {
    let imp = Math.abs(num(d.importo));
    if (!imp) throw errore('Importo mancante');
    const b = await base();
    const c = d.categoria ? b.catNome[d.categoria] : null;
    const tipo = d.tipo || (c ? TIPO[c.tipo] : '');
    const segno = d.segno === 'entrata' || d.segno === 'uscita' ? d.segno : (tipo === 'entrate' ? 'entrata' : 'uscita');
    const conto = b.contoNome[d.conto] || b.conti.find(x => x.attivo && x.nel_patrimonio) || null;
    const fonte = fonteDb(d.fonte);
    const rec = {
      data: d.data ? ymd(toDate(d.data)) : ymd(new Date()), importo: round2(imp), segno, categoria_id: c ? c.id : null,
      conto_id: conto ? conto.id : null, descrizione: d.descrizione || '', fonte,
      fonte_id: d.cid ? String(d.cid).slice(0, 60) : null, da_verificare: /VERIFICARE/i.test(d.fonte || ''),
    };
    let r;
    const { data, error } = await db.from('movimenti').insert(rec).select().single();
    if (error) {
      // stessa richiesta già arrivata (coda offline): rispondi con il movimento salvato, senza doppioni
      if (error.code === '23505' && rec.fonte_id) r = (await q(db.from('movimenti').select('*').eq('fonte', fonte).eq('fonte_id', rec.fonte_id)))[0];
      else throw errore(error.message, !/fetch|network|load failed/i.test(error.message));
    } else r = data;
    M.svuota();
    const mov = movJson(r, b);
    if (d._mese) mov.init = await init(d._mese);
    return mov;
  }
  async function updateMovimento(d) {
    const b = await base();
    const r = (await q(db.from('movimenti').select('*').eq('id', d.id)))[0];
    if (!r) throw errore('Movimento non trovato');
    const patch = {};
    let cat = b.catId[r.categoria_id];
    if (d.categoria !== undefined && d.categoria !== '') { cat = b.catNome[d.categoria]; if (cat) patch.categoria_id = cat.id; }
    if (d.importo !== undefined && d.importo !== '') {
      const t = cat ? TIPO[cat.tipo] : '';
      patch.importo = round2(Math.abs(num(d.importo)));
      if (t === 'uscite' || t === 'mov') patch.segno = 'uscita';
      if (t === 'entrate') patch.segno = 'entrata';
    }
    if (d.descrizione !== undefined) patch.descrizione = d.descrizione;
    if (d.data) { patch.data = ymd(toDate(d.data)); patch.senza_data = false; }
    if (d.conferma) patch.da_verificare = false;
    if (Object.keys(patch).length) await q(db.from('movimenti').update(patch).eq('id', d.id));
    M.svuota();
    return { id: d.id };
  }
  async function deleteMovimento(d) {
    await q(db.from('movimenti').delete().eq('id', d.id));
    M.svuota();
    return { id: d.id };
  }

  /* ============ scritture: investimenti ============ */
  async function invRiga(nome) {
    const r = (await q(db.from('investimenti').select('*').eq('nome', nome)))[0];
    if (!r) throw errore('Investimento non trovato: ' + nome);
    return r;
  }
  const COLONNE = { 'Codice (ISIN/ticker)': 'codice', 'Quote': 'quote', 'Prezzo': 'prezzo', 'Valore': 'valore_manuale', 'Versato': 'versato',
    'Classe': 'classe', 'Fonte prezzo': 'fonte_prezzo', 'Data prezzo': 'data_prezzo', 'Gruppo': 'gruppo' };

  async function updateInvestimento(d) {
    const r = await invRiga(d.nome);
    const patch = {}, campi = Object.assign({}, r.campi || {});
    if (d.classe !== undefined) patch.classe = fmtClasse(d.classe) || null;
    if (d.codice !== undefined) patch.codice = String(d.codice).trim().toUpperCase() || null;
    if (d.gruppo !== undefined) patch.gruppo = d.gruppo || '';
    if (d.campi && typeof d.campi === 'object') Object.keys(d.campi).forEach(k => {
      if (k === 'Nome') return;
      if (COLONNE[k]) patch[COLONNE[k]] = d.campi[k] === '' ? null : d.campi[k];
      else campi[k] = d.campi[k];
    });
    if (d.campi) patch.campi = campi;
    const usa = k => d[k] !== undefined && d[k] !== '';
    if (['quote', 'prezzo', 'valore', 'versato'].some(usa)) {
      if (usa('quote')) patch.quote = num(d.quote);
      if (usa('prezzo')) { patch.prezzo = num(d.prezzo); patch.data_prezzo = ymd(new Date()); patch.fonte_prezzo = 'manuale'; }
      if (usa('versato')) patch.versato = num(d.versato);
      const qq = usa('quote') ? num(d.quote) : num(r.quote), p = usa('prezzo') ? num(d.prezzo) : num(r.prezzo);
      patch.valore_manuale = qq && p ? round2(qq * p) : num(d.valore !== undefined ? d.valore : r.valore_manuale);
      patch.aggiornato = new Date().toISOString();
    }
    if (Object.keys(patch).length) await q(db.from('investimenti').update(patch).eq('id', r.id));
    M.svuota();
    await fotografa(d.nome).catch(e => console.warn(e));
    return { nome: d.nome };
  }

  async function addInvestimento(d) {
    const nome = String(d.nome || '').trim();
    if (!nome) throw errore('Nome mancante');
    const gia = await q(db.from('investimenti').select('id').eq('nome', nome));
    if (gia.length) throw errore('Esiste già un investimento con questo nome');
    const codice = String(d.codice || '').trim().toUpperCase() || null;
    await q(db.from('investimenti').insert({
      nome, codice, quote: num(d.quote) || null, prezzo: num(d.prezzo) || null, valore_manuale: num(d.valore) || null,
      versato: num(d.versato) || null, aggiornato: new Date().toISOString(), classe: d.classe ? fmtClasse(d.classe) : null, gruppo: d.gruppo || '',
    }));
    M.svuota();
    let prezzo = null;
    if (codice) { try { prezzo = (await aggiornaPrezzi({ nome }))[0]; } catch (e) { } }
    return { nome, prezzo };
  }

  async function deleteInvestimento(d) {
    const r = await invRiga(d.nome);
    const acq = await q(db.from('acquisti').select('id').eq('investimento_id', r.id).limit(1));
    if (acq.length) throw errore('Ha degli acquisti registrati: eliminali prima');
    await q(db.from('investimenti').delete().eq('id', r.id));
    M.svuota();
    return { nome: d.nome };
  }

  /** Ricalcola quote e versato dell'investimento dagli ordini registrati */
  async function ricalcola(r) {
    const lista = (await q(db.from('acquisti').select('*').eq('investimento_id', r.id))).map(a => acqJson(a, r.nome)).sort(ordinaAcq);
    const s = riepilogo(lista, 0), p = num(r.prezzo);
    const patch = { quote: round6(s.quote), versato: s.versato, aggiornato: new Date().toISOString() };
    if (p) patch.valore_manuale = round2(s.quote * p);
    await q(db.from('investimenti').update(patch).eq('id', r.id));
    M.svuota();
    await fotografa(r.nome).catch(e => console.warn(e));
  }

  /** Acquisto semplice (form "nuovo titolo"): se il titolo ha già quote, salva prima la posizione di partenza */
  async function addAcquisto(d) {
    const r = await invRiga(d.nome);
    const importo = Math.abs(num(d.importo));
    if (!importo) throw errore('Importo mancante');
    let prezzo = num(d.prezzo), quote = num(d.quote);
    if (!quote && prezzo) quote = importo / prezzo;
    if (!prezzo && quote) prezzo = importo / quote;
    if (!quote) throw errore('Serve il prezzo o il numero di quote');
    const esistenti = await q(db.from('acquisti').select('id').eq('investimento_id', r.id).limit(1));
    const q0 = num(r.quote);
    if (!esistenti.length && q0 > 0) {
      const v0 = num(r.versato) || q0 * num(r.prezzo);
      await q(db.from('acquisti').insert({ investimento_id: r.id, data: ymd(r.aggiornato ? new Date(r.aggiornato) : new Date()), importo: round2(v0),
        prezzo: v0 / q0, quote: q0, tipo: 'acquisto', note: 'Posizione iniziale' + (num(r.versato) ? '' : ' (versato stimato: correggilo)') }));
    }
    const data = ymd(toDate(d.data || new Date()));
    const ins = await q(db.from('acquisti').insert({ investimento_id: r.id, data, importo: round2(importo), prezzo, quote: round6(quote),
      tipo: 'acquisto', note: d.note || null }).select('id').single());
    if (!r.data_prezzo || data >= r.data_prezzo) {
      await q(db.from('investimenti').update({ prezzo, data_prezzo: data, fonte_prezzo: 'acquisto' }).eq('id', r.id));
      r.prezzo = prezzo;
    }
    await ricalcola(r);
    return { id: ins.id };
  }

  function calcolaOrdine(d) {
    const vendita = String(d.tipo || '').toLowerCase().indexOf('vend') === 0;
    const prezzo = num(d.prezzo), comm = Math.abs(num(d.commissioni));
    let quote = Math.abs(num(d.quote)), importo = Math.abs(num(d.importo));
    if (!quote && importo && prezzo) quote = vendita ? (importo + comm) / prezzo : (importo - comm) / prezzo;
    if (!importo && quote && prezzo) importo = vendita ? quote * prezzo - comm : quote * prezzo + comm;
    if (!quote) throw errore('Servono le quote, oppure il prezzo e l\'importo');
    if (!importo) throw errore('Servono il prezzo o l\'importo');
    const p = prezzo || (vendita ? (importo + comm) / quote : (importo - comm) / quote);
    return { vendita, prezzo: p, comm, quote: round6(quote), importo: round2(importo) };
  }
  async function addOrdine(d) {
    const r = await invRiga(d.nome);
    const o = calcolaOrdine(d);
    if (o.vendita) {
      const tutti = await q(db.from('acquisti').select('quote').eq('investimento_id', r.id));
      const posseduto = tutti.reduce((s, a) => s + num(a.quote), 0);
      if (o.quote > posseduto + 1e-6) throw errore('Vendi più quote di quelle registrate (' + round6(posseduto) + ')');
    }
    const ins = await q(db.from('acquisti').insert({
      investimento_id: r.id, data: ymd(toDate(d.data || new Date())), importo: o.vendita ? -o.importo : o.importo, prezzo: o.prezzo,
      quote: o.vendita ? -o.quote : o.quote, commissioni: o.comm || 0, note: d.note || null, tipo: o.vendita ? 'vendita' : 'acquisto',
    }).select('id').single());
    await ricalcola(r);
    return { id: ins.id };
  }
  async function updateOrdine(d) {
    const a = (await q(db.from('acquisti').select('*').eq('id', d.id)))[0];
    if (!a) throw errore('Ordine non trovato');
    const v = acqJson(a, '');
    const toccati = d.quote !== undefined || d.prezzo !== undefined || d.commissioni !== undefined;
    const unito = {
      tipo: d.tipo !== undefined ? d.tipo : v.tipo, data: d.data || v.data,
      prezzo: d.prezzo !== undefined ? d.prezzo : v.prezzo, quote: d.quote !== undefined ? d.quote : Math.abs(v.quote),
      commissioni: d.commissioni !== undefined ? d.commissioni : v.commissioni,
      importo: d.importo !== undefined ? d.importo : (toccati ? '' : Math.abs(v.importo)),
    };
    const o = calcolaOrdine(unito);
    const patch = { data: ymd(toDate(unito.data)), importo: o.vendita ? -o.importo : o.importo, prezzo: o.prezzo,
      quote: o.vendita ? -o.quote : o.quote, commissioni: o.comm || 0, tipo: o.vendita ? 'vendita' : 'acquisto' };
    if (d.note !== undefined) patch.note = d.note;
    await q(db.from('acquisti').update(patch).eq('id', d.id));
    const r = (await q(db.from('investimenti').select('*').eq('id', a.investimento_id)))[0];
    await ricalcola(r);
    return { id: d.id };
  }
  async function deleteAcquisto(d) {
    const a = (await q(db.from('acquisti').select('*').eq('id', d.id)))[0];
    if (!a) throw errore('Acquisto non trovato');
    await q(db.from('acquisti').delete().eq('id', d.id));
    const r = (await q(db.from('investimenti').select('*').eq('id', a.investimento_id)))[0];
    await ricalcola(r);
    return { id: d.id };
  }

  /** Foto del giorno nello storico investimenti (per chi non ha un prezzo: solo quando il valore cambia) */
  async function fotografa(nome) {
    const oggi = ymd(new Date());
    let invs = await q(db.from('investimenti').select('*'));
    if (nome) invs = invs.filter(i => i.nome === nome);
    for (const i of invs) {
      const qq = num(i.quote), p = num(i.prezzo);
      const v = qq && p ? round2(qq * p) : num(i.valore_manuale);
      if (!v) continue;
      if (!p) {
        const prec = (await q(db.from('storico_investimenti').select('data,valore').eq('investimento_id', i.id).lt('data', oggi)
          .order('data', { ascending: false }).limit(1)))[0];
        const oggiC = await q(db.from('storico_investimenti').select('data').eq('investimento_id', i.id).eq('data', oggi));
        if (!oggiC.length && prec && Math.abs(num(prec.valore) - v) < 0.005) continue;
      }
      await q(db.from('storico_investimenti').upsert({ investimento_id: i.id, data: oggi, prezzo: p || null, quote: qq || null, valore: v },
        { onConflict: 'investimento_id,data' }));
    }
  }

  /* ============ siti esterni: funzione Supabase "mercati" ============ */
  async function mercati(azione, dati) {
    const { data, error } = await db.functions.invoke('mercati', { body: Object.assign({ azione }, dati || {}) });
    if (error) {
      let msg = error.message;
      try { const j = await error.context.json(); if (j && j.errore) msg = j.errore; } catch (e) { }
      throw errore(msg);
    }
    if (data && data.errore) throw errore(data.errore);
    return data;
  }
  async function aggiornaPrezzi(d) {
    const esiti = await mercati('prezzi', { nome: d && d.nome || null });
    M.svuota();
    await fotografa(d && d.nome || null).catch(e => console.warn(e));
    return esiti;
  }
  const infoTitolo = d => mercati('infoTitolo', { codice: d.codice });
  async function aggiornaEsposizione(d) { const r = await mercati('esposizione', { nome: d && d.nome || null, forza: true }); M.svuota(); return r; }

  async function storicoInvestimento(d) {
    const r = await invRiga(d.nome);
    const periodo = d.periodo || '1a';
    const giorni = { '1m': 31, '6m': 183, '1a': 366, '5a': 1827, 'max': 99999 }[periodo] || 366;
    const da = ymd(new Date(Date.now() - giorni * 864e5));
    const tutti = (await q(db.from('storico_investimenti').select('data,valore,prezzo').eq('investimento_id', r.id).order('data')))
      .map(x => ({ d: x.data, v: num(x.valore), p: num(x.prezzo) || null }));
    const cambi = tutti.filter((x, k) => x.p || !k || tutti[k - 1].p || Math.abs(x.v - tutti[k - 1].v) >= 0.005);
    const valori = cambi.filter(x => x.d >= da);
    const prima = cambi.filter(x => x.d < da).pop();
    if (prima && !prima.p && (!valori.length || valori[0].d > da)) valori.unshift({ d: da, v: prima.v, p: null });
    let prezzi = [], fonte = '', err = '';
    if (r.codice) {
      try { const s = await mercati('storicoPrezzi', { codice: r.codice, fontePrezzo: r.fonte_prezzo || '', periodo }); prezzi = s.prezzi || []; fonte = s.fonte || ''; }
      catch (e) { err = e.message; }
    }
    return { nome: d.nome, periodo, prezzi, valori, fonte, errore: err };
  }

  /* ============ finanziamenti ============ */
  function finMese(d, n, giorno) {
    const y = d.getFullYear(), mo = d.getMonth() + n, ultimo = new Date(y, mo + 1, 0).getDate();
    return new Date(y, mo, Math.min(giorno, ultimo));
  }
  const giornoDa = s => { if (!s) return null; const [y, m, g] = s.split('-').map(Number); return new Date(y, m - 1, g); };
  async function finanziamenti() {
    if (ambito === 'cointestato') return { lista: [], residuoTotale: 0, rataMensileTotale: 0 };   // i finanziamenti sono personali
    const righe = await q(db.from('finanziamenti').select('*').order('nome'));
    const oggi = new Date(); oggi.setHours(23, 59, 59, 0);
    const lista = righe.map(f => {
      const durata = Math.round(num(f.durata_mesi)), rata = num(f.rata), spese = num(f.spese_incasso);
      const importo = num(f.importo_finanziato), tan = num(f.tan), attivo = f.attivo !== false;
      const scad = giornoDa(f.data_scadenza), att = giornoDa(f.data_attivazione);
      const giorno = Math.round(num(f.giorno_addebito)) || (scad ? scad.getDate() : 1);
      let prima = null;
      if (scad && durata) prima = finMese(scad, -(durata - 1), giorno);
      else if (att && durata) prima = finMese(att, 1, giorno);
      const scadenze = [];
      for (let k = 0; prima && k < durata; k++) scadenze.push(finMese(prima, k, giorno));
      const pagate = attivo ? scadenze.filter(x => x <= oggi).length : durata;
      const mancanti = Math.max(0, durata - pagate), prossima = scadenze[pagate] || null;
      const i = tan > 1 ? tan / 1200 : tan / 12;
      let residuo;
      if (rata && i > 0) residuo = rata * (1 - Math.pow(1 + i, -mancanti)) / i;
      else if (rata) residuo = rata * mancanti;
      else residuo = importo * mancanti / (durata || 1);
      return {
        nome: f.nome, tipo: f.tipo || '', note: f.note || '', attivo: attivo && mancanti > 0, importo, durata, rata, spese,
        rataTotale: rata + spese, tan: i * 1200, pagate, mancanti, residuo: round2(residuo),
        daPagare: round2((rata + spese) * mancanti), prossima: prossima ? ymd(prossima) : '',
        fine: scadenze.length ? ymd(scadenze[scadenze.length - 1]) : (scad ? ymd(scad) : ''), inizio: prima ? ymd(prima) : '',
      };
    });
    const attivi = lista.filter(f => f.attivo);
    return { lista, residuoTotale: round2(attivi.reduce((s, f) => s + f.residuo, 0)), rataMensileTotale: round2(attivi.reduce((s, f) => s + f.rataTotale, 0)) };
  }

  /* ============ impostazioni condivise ============ */
  // impostazioni del cointestato (es. il suo obiettivo) separate da quelle personali: stanno in dati.cointestato
  async function tutteImpostazioni() {
    const r = (await q(db.from('impostazioni').select('dati')))[0];
    return (r && r.dati) || {};
  }
  async function impostazioni() {
    const t = await tutteImpostazioni();
    if (ambito === 'cointestato') return t.cointestato || {};
    const s = Object.assign({}, t); delete s.cointestato; return s;
  }
  async function salvaImpostazioni(d) {
    const t = await tutteImpostazioni();
    const s = ambito === 'cointestato' ? (t.cointestato = t.cointestato || {}) : t;
    Object.keys(d || {}).forEach(k => { if (k === 'cointestato') return; if (d[k] === null) delete s[k]; else s[k] = d[k]; });
    await q(db.from('impostazioni').upsert({ user_id: uid, dati: t }, { onConflict: 'user_id' }));
    return impostazioni();
  }

  /* ============ collegamenti automatici (Comandi di iPhone, Gmail) ============ */
  async function collegamenti() {
    const [chiavi, gmail] = await Promise.all([q(db.rpc('info_chiavi_api')), q(db.rpc('info_gmail'))]);
    return { chiavi: chiavi || [], gmail: gmail || null };
  }
  const nomeChiave = (d) => { const n = String((d && d.nome) || '').trim(); if (!n) throw new Error('Scrivi di chi è la chiave'); return n.slice(0, 40); };
  const nuovaChiave = async (d) => ({ chiave: await q(db.rpc('nuova_chiave_api', { p_nome: nomeChiave(d) })) });
  const eliminaChiave = async (d) => { await q(db.rpc('elimina_chiave_api', { p_nome: nomeChiave(d) })); return { ok: true }; };
  async function automatici(azione) {
    const { data, error } = await db.functions.invoke('automatici', { body: { azione } });
    if (error) { let msg = error.message; try { const j = await error.context.json(); if (j && j.errore) msg = j.errore; } catch (e) { } throw errore(msg); }
    if (data && data.ok === false) throw errore(data.errore || 'Errore');
    if (azione === 'leggiGmail') M.svuota();
    return data;
  }

  async function init(mese) {
    const [c, d, m] = await Promise.all([config(), dashboard(mese), movimenti(mese)]);
    return { config: c, dashboard: d, movimenti: m };
  }

  /* ============ elenco delle azioni (stessi nomi del vecchio motore) ============ */
  const AZIONI = {
    config: () => config(),
    dashboard: (p) => dashboard(p.mese),
    movimenti: (p) => movimenti(p.mese),
    storico: () => storico(),
    init: (p) => init(p.mese),
    addMovimento: (p, d) => addMovimento(d),
    updateMovimento: (p, d) => updateMovimento(d),
    confermaMovimento: (p, d) => updateMovimento(Object.assign({}, d, { conferma: true })),
    deleteMovimento: (p, d) => deleteMovimento(d),
    updateInvestimento: (p, d) => updateInvestimento(d),
    addInvestimento: (p, d) => addInvestimento(d),
    deleteInvestimento: (p, d) => deleteInvestimento(d),
    addAcquisto: (p, d) => addAcquisto(d),
    deleteAcquisto: (p, d) => deleteAcquisto(d),
    addOrdine: (p, d) => addOrdine(d),
    updateOrdine: (p, d) => updateOrdine(d),
    aggiornaPrezzi: (p, d) => aggiornaPrezzi(d),
    aggiornaEsposizione: (p, d) => aggiornaEsposizione(d),
    infoTitolo: (p, d) => infoTitolo(d),
    storicoInvestimento: (p, d) => storicoInvestimento(d),
    finanziamenti: () => finanziamenti(),
    impostazioni: () => impostazioni(),
    salvaImpostazioni: (p, d) => salvaImpostazioni(d),
    collegamenti: () => collegamenti(),
    nuovaChiave: (p, b) => nuovaChiave({ ...p, ...b }),
    eliminaChiave: (p, b) => eliminaChiave({ ...p, ...b }),
    collegaGmail: () => automatici('collegaGmail'),
    leggiGmail: () => automatici('leggiGmail'),
  };
  M.chiama = async (azione, params, body) => {
    if (!db || !uid) throw errore('Non hai fatto l\'accesso', false);
    const f = AZIONI[azione];
    if (!f) throw errore('Azione sconosciuta: ' + azione);
    const p = params || {}, d = body && typeof body === 'object' ? body : p;
    return f(p, d);
  };
  M._interni = { riepilogo, xirr, parseClasse, fmtClasse, calcolaOrdine, movJson };   // per i test
  window.MOTORE = M;
})();
