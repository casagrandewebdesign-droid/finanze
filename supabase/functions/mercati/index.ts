/**
 * FINANZE — funzione "mercati": tutto ciò che deve leggere siti esterni (il browser non può, per CORS).
 * Porta in Deno le funzioni di Prezzi.gs, Isin.gs, Esposizione.gs e Storico.gs del vecchio motore.
 *
 * Azioni (body JSON { azione, ... }):
 *   prezzi        { nome? }          aggiorna i prezzi degli investimenti con ISIN/ticker → [{nome, ok, prezzo, …}]
 *   infoTitolo    { codice }         nome, tipo, ticker e borsa di un ISIN o ticker
 *   esposizione   { nome?, forza? }  ripartizione per paesi e settori (FT → justETF → finanzen.net)
 *   storicoPrezzi { codice, fontePrezzo?, periodo }   prezzi storici da Yahoo
 *
 * Sicurezza: dall'app arriva il login dell'utente e si legge/scrive solo con i suoi permessi (RLS).
 * Dal timer (pg_cron) arriva l'header x-cron-segreto uguale alla tabella cron_segreto: allora usa la service role e aggiorna tutti i titoli.
 */
import { createClient, SupabaseClient } from 'jsr:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-segreto',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const risposta = (dati: unknown, stato = 200) =>
  new Response(JSON.stringify(dati), { status: stato, headers: { ...CORS, 'Content-Type': 'application/json' } });

const UA = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  'Accept-Language': 'it-IT,it;q=0.9,en;q=0.8',
};
async function scarica(url: string): Promise<string> {
  const r = await fetch(url, { headers: UA, redirect: 'follow' });
  if (r.status !== 200) throw new Error(url.split('/')[2] + ' ' + r.status);
  return await r.text();
}
const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
const round2 = (n: number) => Math.round(n * 100) / 100;

/* ============ prezzi ============ */
type Prezzo = { prezzo: number; valuta: string; data: Date; fonte: string };
async function yahooChart(sym: string): Promise<Prezzo> {
  const j = JSON.parse(await scarica('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym) + '?range=5d&interval=1d'));
  const m = j.chart?.result?.[0]?.meta;
  if (!m || !m.regularMarketPrice) throw new Error('Yahoo: nessun prezzo per ' + sym);
  let p = m.regularMarketPrice, val = m.currency || '';
  if (val === 'GBp') { p = p / 100; val = 'GBP'; }
  return { prezzo: p, valuta: val, data: m.regularMarketTime ? new Date(m.regularMarketTime * 1000) : new Date(), fonte: 'Yahoo ' + sym };
}
const PREF = ['.MI', '.DE', '.F', '.AS', '.PA', '.SG', '.MU'];
async function yahooIsin(isin: string): Promise<Prezzo> {
  const j = JSON.parse(await scarica('https://query2.finance.yahoo.com/v1/finance/search?q=' + isin + '&quotesCount=10&newsCount=0'));
  const simboli: string[] = (j.quotes || []).map((x: any) => x.symbol).filter(Boolean);
  if (!simboli.length) throw new Error('Yahoo: ISIN non trovato');
  const rank = (s: string) => { const k = PREF.findIndex(x => s.endsWith(x)); return k < 0 ? 50 : k; };
  simboli.sort((a, b) => rank(a) - rank(b));
  let primo: Prezzo | null = null;
  for (const s of simboli.slice(0, 4)) {
    try { const r = await yahooChart(s); if (r.valuta === 'EUR') return r; primo = primo || r; } catch (_) { /* prova il prossimo */ }
  }
  if (primo) return primo;
  throw new Error('Yahoo: prezzo non disponibile');
}
async function ftFondo(isin: string): Promise<Prezzo> {
  for (const val of ['EUR', 'USD']) {
    let html: string;
    try { html = await scarica('https://markets.ft.com/data/funds/tearsheet/summary?s=' + isin + ':' + val); } catch (_) { continue; }
    const m = html.match(/mod-ui-data-list__value">\s*([\d,]+(?:\.\d+)?)\s*</);
    if (!m) continue;
    const dm = html.match(/as of ([A-Z][a-z]{2} \d{1,2} \d{4})/);
    return { prezzo: parseFloat(m[1].replace(/,/g, '')), valuta: val, data: dm ? new Date(dm[1]) : new Date(), fonte: 'FT' };
  }
  throw new Error('FT: fondo non trovato');
}
async function prezzoDa(codice: string): Promise<Prezzo> {
  const c = String(codice || '').trim().toUpperCase();
  if (!c) throw new Error('Codice mancante');
  const fonti = ISIN_RE.test(c) ? [() => yahooIsin(c), () => ftFondo(c)] : [() => yahooChart(c)];
  const errori: string[] = [];
  for (const f of fonti) {
    try { const r = await f(); if (r && r.prezzo > 0) return r; } catch (e) { errori.push(String((e as Error).message || e)); }
  }
  throw new Error(errori.join(' · ') || 'nessuna fonte');
}

async function aggiornaPrezzi(db: SupabaseClient, nome: string | null) {
  let r = db.from('investimenti').select('*').not('codice', 'is', null);
  if (nome) r = r.eq('nome', nome);
  const { data: righe, error } = await r;
  if (error) throw new Error(error.message);
  const esiti: any[] = [];
  for (const inv of righe || []) {
    if (!String(inv.codice || '').trim()) continue;
    try {
      const p = await prezzoDa(inv.codice);
      const prima = Number(inv.prezzo) || 0;
      // un salto di oltre il 40% è quasi sempre un dato sbagliato
      if (prima && Math.abs(p.prezzo / prima - 1) > 0.4) throw new Error('prezzo sospetto ' + p.prezzo + ' (prima ' + prima + '), non salvato');
      const q = Number(inv.quote) || 0;
      const patch: Record<string, unknown> = {
        prezzo: p.prezzo, data_prezzo: ymd(p.data), aggiornato: new Date().toISOString(),
        fonte_prezzo: p.fonte + (p.valuta && p.valuta !== 'EUR' ? ' · in ' + p.valuta : ''),
      };
      if (q) patch.valore_manuale = round2(q * p.prezzo);
      await db.from('investimenti').update(patch).eq('id', inv.id);
      esiti.push({ nome: inv.nome, ok: true, prezzo: p.prezzo, valuta: p.valuta, data: ymd(p.data), fonte: p.fonte });
    } catch (e) {
      const msg = String((e as Error).message || e).slice(0, 120);
      await db.from('investimenti').update({ fonte_prezzo: '⚠ ' + msg }).eq('id', inv.id);
      esiti.push({ nome: inv.nome, ok: false, errore: msg });
    }
  }
  return esiti;
}

/** Foto del giorno nello storico (usata dal timer, che non passa dall'app) */
async function fotografa(db: SupabaseClient) {
  const oggi = ymd(new Date());
  const { data: invs } = await db.from('investimenti').select('*');
  for (const i of invs || []) {
    const q = Number(i.quote) || 0, p = Number(i.prezzo) || 0;
    if (!q || !p) continue;
    await db.from('storico_investimenti').upsert({ user_id: i.user_id, investimento_id: i.id, data: oggi, prezzo: p, quote: q, valore: round2(q * p) },
      { onConflict: 'investimento_id,data' });
  }
}

/* ============ nome del titolo ============ */
const tipoYahoo = (t: string) => ({ ETF: 'ETF', EQUITY: 'Azione', MUTUALFUND: 'Fondo', BOND: 'Obbligazione', MONEYMARKET: 'Monetario' } as any)[String(t || '').toUpperCase()] || '';
async function infoYahoo(c: string) {
  const j = JSON.parse(await scarica('https://query2.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(c) + '&quotesCount=10&newsCount=0'));
  const q = (j.quotes || []).filter((x: any) => x.symbol && (x.longname || x.shortname));
  if (!q.length) return null;
  const rank = (x: any) => { if (x.symbol.toUpperCase() === c) return -1; const i = PREF.findIndex(p => x.symbol.endsWith(p)); return i < 0 ? 50 : i; };
  q.sort((a: any, b: any) => rank(a) - rank(b));
  const x = q[0];
  return { nome: x.longname || x.shortname, tipo: tipoYahoo(x.quoteType), ticker: x.symbol, borsa: x.exchDisp || x.exchange || '', fonte: 'Yahoo' };
}
async function infoFT(isin: string) {
  const j = JSON.parse(await scarica('https://markets.ft.com/data/searchapi/searchsecurities?query=' + isin));
  const s = ((j.data && j.data.security) || []).find((x: any) => x.name);
  if (!s) return null;
  const ac = String(s.assetClass || '');
  return { nome: s.name, tipo: /etf/i.test(ac) ? 'ETF' : /fund/i.test(ac) ? 'Fondo' : /equit/i.test(ac) ? 'Azione' : '', ticker: s.symbol || '', borsa: '', fonte: 'FT' };
}
async function infoFigi(isin: string) {
  const r = await fetch('https://api.openfigi.com/v3/mapping', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([{ idType: 'ID_ISIN', idValue: isin }]),
  });
  if (r.status !== 200) throw new Error('OpenFIGI ' + r.status);
  const d = ((await r.json())[0] || {}).data || [];
  if (!d.length) return null;
  const x = d.find((y: any) => /^(IM|GY|NA|FP|LN)$/.test(y.exchCode)) || d[0];
  const st = String(x.securityType2 || x.securityType || '') + ' ' + String(x.marketSector || '');
  return {
    nome: x.name, tipo: /etp|etf/i.test(st) ? 'ETF' : /fund/i.test(st) ? 'Fondo' : /corp|govt|bond|mtge/i.test(st) ? 'Obbligazione' : /equity|common/i.test(st) ? 'Azione' : '',
    ticker: x.ticker || '', borsa: x.exchCode || '', fonte: 'OpenFIGI',
  };
}
function pulisciNome(n: string) {
  n = String(n).replace(/\s+/g, ' ').trim();
  if (n !== n.toUpperCase() || n.length < 6) return n;
  const sigle = /^(ETF|UCITS|MSCI|S&P|FTSE|USD|EUR|GBP|CHF|JPY|ACC|DIST|EM|ESG|SRI|USA|UK|EU|II|III|IV|SPA|SA|AG|NV|PLC|INC|AM|DWS|SPDR|BTP|BOT|CCT|BTF)$/;
  return n.split(' ').map(w => sigle.test(w.replace(/[(),.]/g, '')) ? w : w.charAt(0) + w.slice(1).toLowerCase()).join(' ');
}
async function infoTitolo(codice: string) {
  const c = String(codice || '').trim().toUpperCase();
  if (!c) throw new Error('Codice mancante');
  const fonti = ISIN_RE.test(c) ? [infoYahoo, infoFT, infoFigi] : [infoYahoo];
  const errori: string[] = [];
  for (const f of fonti) {
    try { const r: any = await f(c); if (r && r.nome) { r.nome = pulisciNome(r.nome); r.codice = c; return r; } }
    catch (e) { errori.push(String((e as Error).message || e)); }
  }
  throw new Error('Nome non trovato' + (errori.length ? ' (' + errori.join(' · ') + ')' : ''));
}

/* ============ esposizione per paesi e settori ============ */
const NOMI: Record<string, string> = {
  'united states': 'USA', 'stati uniti': 'USA', 'usa': 'USA', 'us': 'USA', 'united states of america': 'USA',
  'united kingdom': 'Regno Unito', 'uk': 'Regno Unito', 'great britain': 'Regno Unito', 'japan': 'Giappone', 'canada': 'Canada',
  'france': 'Francia', 'germany': 'Germania', 'switzerland': 'Svizzera', 'netherlands': 'Paesi Bassi', 'italy': 'Italia',
  'spain': 'Spagna', 'china': 'Cina', 'india': 'India', 'taiwan': 'Taiwan', 'australia': 'Australia', 'sweden': 'Svezia',
  'denmark': 'Danimarca', 'ireland': 'Irlanda', 'korea': 'Corea del Sud', 'south korea': 'Corea del Sud', 'hong kong': 'Hong Kong',
  'brazil': 'Brasile', 'belgium': 'Belgio', 'finland': 'Finlandia', 'norway': 'Norvegia', 'austria': 'Austria', 'portugal': 'Portogallo',
  'supranational': 'Sovranazionali', 'supranationals': 'Sovranazionali', 'supranationale': 'Sovranazionali', 'sovranazionali': 'Sovranazionali',
  'poland': 'Polonia', 'polen': 'Polonia', 'hungary': 'Ungheria', 'lithuania': 'Lituania', 'latvia': 'Lettonia', 'bulgaria': 'Bulgaria', 'greece': 'Grecia',
  'slovenia': 'Slovenia', 'slovakia': 'Slovacchia', 'estonia': 'Estonia', 'croatia': 'Croazia', 'romania': 'Romania', 'czech republic': 'Repubblica Ceca',
  'deutschland': 'Germania', 'italien': 'Italia', 'spanien': 'Spagna', 'frankreich': 'Francia', 'vereinigte staaten': 'USA', 'großbritannien': 'Regno Unito',
  'niederlande': 'Paesi Bassi', 'belgien': 'Belgio', 'österreich': 'Austria', 'schweiz': 'Svizzera',
  'singapore': 'Singapore', 'mexico': 'Messico', 'luxembourg': 'Lussemburgo', 'israel': 'Israele', 'south africa': 'Sudafrica',
  'technology': 'Tecnologia', 'informatica': 'Tecnologia', 'it': 'Tecnologia', 'information technology': 'Tecnologia', 'tecnologia': 'Tecnologia', 'tecnologia dell\'informazione': 'Tecnologia', 'it/tecnologia': 'Tecnologia',
  'financial services': 'Finanza', 'financials': 'Finanza', 'finance': 'Finanza', 'servizi finanziari': 'Finanza', 'finanza': 'Finanza', 'finanziari': 'Finanza',
  'healthcare': 'Salute', 'health care': 'Salute', 'sanità': 'Salute', 'salute': 'Salute', 'assistenza sanitaria': 'Salute',
  'industrials': 'Industria', 'industria': 'Industria', 'industriali': 'Industria', 'beni industriali': 'Industria',
  'consumer cyclical': 'Beni voluttuari', 'beni di consumo voluttuari': 'Beni voluttuari', 'beni di consumo discrezionali': 'Beni voluttuari', 'consumer discretionary': 'Beni voluttuari', 'beni voluttuari': 'Beni voluttuari', 'beni di consumo ciclici': 'Beni voluttuari', 'consumi discrezionali': 'Beni voluttuari',
  'consumer defensive': 'Beni di consumo', 'consumer staples': 'Beni di consumo', 'beni di consumo': 'Beni di consumo', 'beni di prima necessità': 'Beni di consumo', 'beni di consumo non ciclici': 'Beni di consumo',
  'communication services': 'Comunicazioni', 'telecomunicazione': 'Comunicazioni', 'servizi di telecomunicazione': 'Comunicazioni', 'telecommunications': 'Comunicazioni', 'telecommunication services': 'Comunicazioni', 'telecomunicazioni': 'Comunicazioni', 'servizi di comunicazione': 'Comunicazioni', 'comunicazioni': 'Comunicazioni',
  'energy': 'Energia', 'energia': 'Energia', 'basic materials': 'Materiali', 'materials': 'Materiali', 'materiali': 'Materiali', 'materie prime': 'Materiali',
  'utilities': 'Utility', 'servizi di pubblica utilità': 'Utility', 'servizi pubblici': 'Utility', 'utility': 'Utility',
  'real estate': 'Immobiliare', 'immobiliare': 'Immobiliare', 'immobili': 'Immobiliare',
  'other': 'Altri', 'others': 'Altri', 'sonstige': 'Altri', 'andere': 'Altri', 'cash': 'Liquidità', 'liquidità': 'Liquidità', 'altro': 'Altri', 'altri': 'Altri', 'non classificato': 'Altri', 'not classified': 'Altri',
};
const espNome = (t: string) => NOMI[String(t).toLowerCase().replace(/\s+/g, ' ').trim()] || String(t).trim();
const testo = (h: string) => String(h).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, '\'')
  .replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
type Tab = Record<string, number>;
function righeTabella(blocco: string): Tab {
  const righe = blocco.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
  const o: Tab = {};
  righe.forEach(r => {
    const celle = (r.match(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi) || []).map(testo);
    if (celle.length < 2) return;
    const nome = celle[0];
    if (!nome || /total|totale|^fund$|^name$|^nome$/i.test(nome) || /\d+[.,]?\d*\s*%/.test(nome)) return;
    const c = celle.slice(1).find(x => /-?\d+(?:[.,]\d+)?\s*%/.test(x));
    if (!c) return;
    let n = c.match(/-?\d+(?:[.,]\d+)?/)![0];
    n = /,\d{1,2}$/.test(n) ? n.replace(/\./g, '').replace(',', '.') : n.replace(/,/g, '');
    const v = parseFloat(n);
    if (!(v > 0) || v > 100) return;
    const k = espNome(nome);
    o[k] = (o[k] || 0) + v;
  });
  return o;
}
function leggiTabelle(html: string): { Paesi?: Tab; Settori?: Tab } {
  const out: { Paesi?: Tab; Settori?: Tab } = {};
  const re = /<(h[1-6]|caption|th)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  const tit: { pos: number; fine: number; t: string }[] = []; let m;
  while ((m = re.exec(html))) tit.push({ pos: m.index, fine: re.lastIndex, t: testo(m[2]) });
  tit.forEach((h, k) => {
    let tipo: 'Paesi' | 'Settori' | null = null;
    if (/countr|region|paes|geograf|nazion|länder|laender/i.test(h.t)) tipo = 'Paesi';
    else if (/sector|settor|branche/i.test(h.t)) tipo = 'Settori';
    if (!tipo || out[tipo] || h.t.length > 60) return;
    let end = html.length;
    for (let j = k + 1; j < tit.length; j++) if (/^<h/i.test(html.slice(tit[j].pos, tit[j].pos + 2))) { end = tit[j].pos; break; }
    const o = righeTabella(html.slice(h.fine, Math.min(end, h.fine + 40000)));
    const tot = Object.values(o).reduce((s, x) => s + x, 0);
    if (Object.keys(o).length && tot > 20 && tot < 101) out[tipo] = o;
  });
  return out;
}
const fmtEsp = (o: Tab) => Object.keys(o).sort((a, b) => (Number(a === 'Altri') - Number(b === 'Altri')) || o[b] - o[a])
  .map(k => k + ' ' + String(Math.round(o[k] * 10) / 10).replace('.', ',')).join(', ');

async function espFT(isin: string) {
  const pagine: string[] = [];
  try {
    const j = JSON.parse(await scarica('https://markets.ft.com/data/searchapi/searchsecurities?query=' + isin));
    ((j.data && j.data.security) || []).slice(0, 3).forEach((s: any) => {
      if (!s.symbol) return;
      pagine.push('https://markets.ft.com/data/' + (/etf/i.test(s.assetClass || '') ? 'etfs' : 'funds') + '/tearsheet/holdings?s=' + encodeURIComponent(s.symbol));
    });
  } catch (_) { /* nessun simbolo */ }
  ['EUR', 'USD', 'GBP'].forEach(v => pagine.push('https://markets.ft.com/data/funds/tearsheet/holdings?s=' + isin + ':' + v));
  const out: { Paesi?: Tab; Settori?: Tab } = {};
  for (const u of pagine) {
    for (const pag of [u, u.replace('/holdings?', '/summary?')]) {
      if (out.Paesi && out.Settori) break;
      let html; try { html = await scarica(pag); } catch (_) { continue; }
      const t = leggiTabelle(html);
      if (t.Paesi && !out.Paesi) out.Paesi = t.Paesi;
      if (t.Settori && !out.Settori) out.Settori = t.Settori;
    }
    if (out.Paesi || out.Settori) return { ...out, fonte: 'FT' };
  }
  return null;
}
async function espJustEtf(isin: string) {
  let html; try { html = await scarica('https://www.justetf.com/it/etf-profile.html?isin=' + isin); } catch (_) { return null; }
  const t = leggiTabelle(html);
  return t.Paesi || t.Settori ? { ...t, fonte: 'justETF' } : null;
}
async function espFinanzen(isin: string) {
  let u: { tipo: string; slug: string } | null = null;
  try {
    const r = await fetch('https://www.finanzen.net/suchergebnis.asp?_search=' + isin, { headers: UA, redirect: 'manual' });
    const re = new RegExp('(?:https://www\\.finanzen\\.net)?/(fonds|etf)/([a-z0-9-]*' + isin.toLowerCase() + ')', 'i');
    const loc = r.headers.get('location') || '';
    let m = loc.match(re) || (await r.text()).match(re);
    if (!m && r.status >= 300 && r.status < 400 && loc) m = (await scarica(loc.startsWith('http') ? loc : 'https://www.finanzen.net' + loc)).match(re);
    if (m) u = { tipo: m[1].toLowerCase(), slug: m[2] };
  } catch (_) { return null; }
  if (!u) return null;
  const out: { Paesi?: Tab; Settori?: Tab } = {};
  for (const [k, pag] of [['Paesi', 'laender'], ['Settori', 'branchen']] as const) {
    let html; try { html = await scarica('https://www.finanzen.net/' + u.tipo + '/' + pag + '/' + u.slug); } catch (_) { continue; }
    let o = leggiTabelle(html)[k];
    if (!o) for (const t of (html.match(/<table\b[\s\S]*?<\/table>/gi) || [])) {
      const x = righeTabella(t), tot = Object.values(x).reduce((s, y) => s + y, 0);
      if (Object.keys(x).length > 1 && tot > 80 && tot < 101) { o = x; break; }
    }
    if (o) out[k] = o;
  }
  return out.Paesi || out.Settori ? { ...out, fonte: 'finanzen.net' } : null;
}
async function esposizioneDa(isin: string) {
  const r: { Paesi: Tab | null; Settori: Tab | null; fonte?: string } = { Paesi: null, Settori: null };
  const usate: string[] = [];
  for (const f of [espFT, espJustEtf, espFinanzen]) {
    if (r.Paesi && r.Settori) break;
    const x: any = await f(isin); if (!x) continue;
    let usata = false;
    if (!r.Paesi && x.Paesi) { r.Paesi = x.Paesi; usata = true; }
    if (!r.Settori && x.Settori) { r.Settori = x.Settori; usata = true; }
    if (usata) usate.push(x.fonte);
  }
  if (!r.Paesi && !r.Settori) return null;
  r.fonte = usate.join(' + ');
  return r;
}
async function aggiornaEsposizione(db: SupabaseClient, nome: string | null, forza: boolean) {
  let r = db.from('investimenti').select('*').not('codice', 'is', null);
  if (nome) r = r.eq('nome', nome);
  const { data: righe, error } = await r;
  if (error) throw new Error(error.message);
  const esiti: any[] = [], soglia = Date.now() - 30 * 864e5, oggi = ymd(new Date());
  for (const inv of righe || []) {
    const cod = String(inv.codice || '').trim().toUpperCase();
    if (!ISIN_RE.test(cod)) continue;
    const campi = { ...(inv.campi || {}) };
    const dt = (String(campi['Esposizione fonte'] || '').match(/(\d{4}-\d{2}-\d{2})/) || [])[1];
    if (!forza && dt && new Date(dt).getTime() > soglia) continue;
    try {
      const e = await esposizioneDa(cod);
      if (!e) throw new Error('nessun dato trovato');
      if (e.Paesi) campi['Paesi auto'] = fmtEsp(e.Paesi);
      if (e.Settori) campi['Settori auto'] = fmtEsp(e.Settori);
      campi['Esposizione fonte'] = e.fonte + ' ' + oggi;
      esiti.push({ nome: inv.nome, ok: true, paesi: e.Paesi ? fmtEsp(e.Paesi) : '', settori: e.Settori ? fmtEsp(e.Settori) : '', fonte: e.fonte });
    } catch (err) {
      const msg = String((err as Error).message || err).slice(0, 100);
      campi['Esposizione fonte'] = '⚠ ' + msg + ' ' + oggi;
      esiti.push({ nome: inv.nome, ok: false, errore: msg });
    }
    await db.from('investimenti').update({ campi }).eq('id', inv.id);
  }
  return esiti;
}

/* ============ prezzi storici ============ */
async function storicoPrezzi(codice: string, fontePrezzo: string, periodo: string) {
  const per = ({ '1m': ['1mo', '1d'], '6m': ['6mo', '1d'], '1a': ['1y', '1d'], '5a': ['5y', '1wk'], 'max': ['max', '1mo'] } as any)[periodo || '1a'] || ['1y', '1d'];
  const cod = String(codice || '').trim().toUpperCase();
  let sym = (String(fontePrezzo || '').match(/^Yahoo (\S+)/) || [])[1];
  if (!sym) sym = ISIN_RE.test(cod) ? (await yahooIsin(cod)).fonte.replace('Yahoo ', '') : cod;
  const j = JSON.parse(await scarica('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym) + '?range=' + per[0] + '&interval=' + per[1]));
  const r = j.chart.result[0], t: number[] = r.timestamp || [], cl: (number | null)[] = (r.indicators.quote[0] || {}).close || [];
  const k = r.meta.currency === 'GBp' ? 0.01 : 1;
  const prezzi = t.map((s, n) => ({ d: ymd(new Date(s * 1000)), p: cl[n] == null ? null : Math.round((cl[n] as number) * k * 10000) / 10000 }))
    .filter(x => x.p != null);
  return { prezzi, fonte: 'Yahoo ' + sym };
}

/* ============ ingresso ============ */
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const url = Deno.env.get('SUPABASE_URL')!;
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    // il timer (pg_cron) manda il codice salvato nella tabella cron_segreto, leggibile solo con la service role
    const h = req.headers.get('x-cron-segreto');
    let daTimer = false;
    if (h) { const { data } = await admin.from('cron_segreto').select('valore').limit(1); daTimer = !!data?.[0] && data[0].valore === h; }
    // dall'app: client con il login dell'utente (vale la RLS); dal timer: service role
    const db = daTimer
      ? admin
      : createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') || '' } } });
    if (!daTimer) {
      const { data: { user } } = await db.auth.getUser();
      if (!user) return risposta({ errore: 'Accesso richiesto' }, 401);
    }
    switch (body.azione) {
      case 'prezzi': {
        const esiti = await aggiornaPrezzi(db, body.nome || null);
        if (daTimer) await fotografa(db);
        return risposta(esiti);
      }
      case 'infoTitolo': return risposta(await infoTitolo(body.codice));
      case 'esposizione': return risposta(await aggiornaEsposizione(db, body.nome || null, body.forza !== false));
      case 'storicoPrezzi': return risposta(await storicoPrezzi(body.codice, body.fontePrezzo, body.periodo));
      default: return risposta({ errore: 'Azione sconosciuta: ' + body.azione }, 400);
    }
  } catch (e) {
    return risposta({ errore: String((e as Error).message || e) }, 500);
  }
});
