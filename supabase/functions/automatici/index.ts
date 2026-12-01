/**
 * FINANZE — funzione "automatici": i movimenti che arrivano da soli.
 *
 * 1) Comandi di iPhone (spese col Wallet, SMS, testo di un'email della banca)
 *    POST con header  x-chiave: fin_…  (la chiave si genera in app → Impostazioni)
 *    body { tipo: 'carta', importo, descrizione, carta?, conto?, data?, id? }   conto = nome ("Cointestato") o cifre finali ("081"); se manca, il conto personale
 *         { tipo: 'sms',   testo }
 *         { tipo: 'banca', testo, id? }
 *
 * 2) Email Fideuram lette da Gmail (API Gmail con OAuth, niente inoltri)
 *    POST { azione: 'collegaGmail' }  con il login dell'app → indirizzo della pagina di consenso Google
 *    GET  ?code=…&state=…             ritorno da Google: salva il refresh token
 *    POST { azione: 'leggiGmail' }    con il login dell'app (pulsante) o dal timer (header x-cron-segreto)
 *
 * Regole come in Banca.gs: domiciliazioni, bonifici (anche istantanei), prelievi cardless.
 * L'email di un altro conto va al conto con le stesse cifre finali (es. il cointestato), altrimenti si salta.
 * Niente doppioni: l'id dell'email (o del Comando) finisce in movimenti.fonte_id.
 */
import { createClient, SupabaseClient } from 'jsr:@supabase/supabase-js@2';

const URL_SB = Deno.env.get('SUPABASE_URL')!;
const FUNZIONE = URL_SB + '/functions/v1/automatici';
const APP = 'https://casagrandewebdesign-droid.github.io/finanze/nuova/';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-chiave, x-cron-segreto',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } });
const admin = createClient(URL_SB, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

/* ============ utilità ============ */
function num(v: unknown): number {
  if (typeof v === 'number') return v;
  let s = String(v ?? '').replace(/[^\d,.\-]/g, '');
  if (!s) return 0;
  if (s.indexOf(',') > -1) s = s.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(s); return isNaN(n) ? 0 : n;
}
const pad = (n: number) => String(n).padStart(2, '0');
function oggiRoma(d = new Date()): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return p; // YYYY-MM-DD
}
function dataIso(s: unknown): string | null {
  const t = String(s ?? '').trim(); let m;
  if ((m = t.match(/^(\d{4})-(\d{2})-(\d{2})/))) return m[1] + '-' + m[2] + '-' + m[3];
  if ((m = t.match(/^(\d{1,2})[./](\d{1,2})[./](\d{2,4})/))) return (m[3].length === 2 ? '20' + m[3] : m[3]) + '-' + pad(+m[2]) + '-' + pad(+m[1]);
  const d = new Date(t); return isNaN(d.getTime()) ? null : oggiRoma(d);
}
async function sha256(s: string) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

/* ============ lettura dei testi della banca (da Banca.gs) ============ */
const DATA_ = '(\\d{1,2})[./](\\d{1,2})[./](\\d{4})';
const EURO_ = '([0-9.]+,[0-9]{2}) ?(?:€|euro)';
const isoDa = (m: RegExpMatchArray, i: number) => m[i + 2] + '-' + m[i + 1].padStart(2, '0') + '-' + m[i].padStart(2, '0');
const pulisci = (s: string) => String(s).replace(/\s+(S\.?\s?a\.?\s?r\.?\s?l\.?|S\.?\s?p\.?\s?A\.?|S\.?\s?r\.?\s?l\.?|S\.?C\.?A\.?|et Cie|Ltd|GmbH|B\.?V\.?|SE)\b.*$/i, '').trim();
type Banca = { importo: number; descrizione: string; data: string; conto: string };
function leggiBanca(testo: string): Banca | null {
  const t = String(testo).replace(/\s+/g, ' ');
  const conto = (t.match(/(?:sul|dal) conto\s+([^\s.,;]+)/i) || [])[1] || '';
  let m;
  if ((m = t.match(new RegExp('addebito diretto\\/?(?:domiciliazione)? di ' + EURO_ + ' da parte di (.+?) (?:è|e\') stato addebitato in data ' + DATA_, 'i')))) {
    return { importo: num(m[1]), descrizione: pulisci(m[2]) || m[2].trim(), data: isoDa(m, 3), conto };
  }
  if ((m = t.match(new RegExp('in data ' + DATA_ + '.*?(?:autorizzato|inserito) un (bonifico[a-z ]*?) di ' + EURO_ + ' dal conto \\S+ (?:a|in) favore dell\'IBAN:? (\\S+?)[.,]?(?: |$)', 'i')))) {
    const add = t.match(new RegExp('data di addebito il ' + DATA_, 'i'));
    const tipo = m[4].trim().toLowerCase();
    return { importo: num(m[5]), descrizione: (tipo.indexOf('istantaneo') > -1 ? 'Bonifico istantaneo' : 'Bonifico') + ' a ' + m[6],
      data: add ? isoDa(add, 1) : isoDa(m, 1), conto };
  }
  if ((m = t.match(new RegExp('in data ' + DATA_ + '.*?eseguito un prelievo[a-z ]*? di ' + EURO_ + '(?: (?:sulla|presso) .*? di (.+?)\\.(?: |$))?', 'i')))) {
    return { importo: num(m[4]), descrizione: 'Prelievo' + (m[5] ? ' ' + m[5].trim() : ''), data: isoDa(m, 1), conto };
  }
  return null;
}
/** SMS della banca (da fromSms_ del vecchio motore) */
function leggiSms(testo: string) {
  const t = String(testo);
  const amt = t.match(/(?:eur|€)\s*([0-9.]+,[0-9]{2}|[0-9]+(?:\.[0-9]{2})?)/i) || t.match(/([0-9.]+,[0-9]{2}|[0-9]+\.[0-9]{2})\s*(?:eur|€)/i);
  if (!amt) throw new Error('Importo non trovato nel testo');
  const merch = t.match(/(?:presso|c\/o|da|at|esercente:?)\s+([A-Za-z0-9 .&'\-*]{2,40}?)(?:\s+(?:il|del|in data|con|carta|alle)\b|[.,;]|$)/i);
  return {
    importo: num(amt[1]), entrata: /accredit|ricevut|stipendio|rimborso/i.test(t),
    descrizione: merch ? merch[1].trim() : t.slice(0, 60), data: dataIso((t.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})/) || [])[1]) || oggiRoma(),
  };
}

/* ============ scrittura del movimento ============ */
async function contoPer(db: SupabaseClient, uid: string, contoTesto: string) {
  const { data: conti } = await db.from('conti').select('id,nome,numero_finale,tipo,nel_patrimonio,attivo').eq('user_id', uid);
  const l = conti || [];
  // conto scelto per nome (es. "Cointestato") dal Comando
  const perNome = l.find(x => x.nome.toLowerCase() === String(contoTesto || '').trim().toLowerCase());
  if (perNome) return { conto: perNome };
  const cifre = String(contoTesto || '').replace(/\D/g, '');
  if (String(contoTesto || '').trim() && !cifre) return { saltato: 'conto sconosciuto (' + contoTesto + ')' };
  if (cifre) {
    const c = l.find(x => x.numero_finale && cifre.endsWith(String(x.numero_finale).replace(/\D/g, '')));
    return c ? { conto: c } : { saltato: 'altro conto (' + contoTesto + ')' };
  }
  return { conto: l.find(x => x.attivo && x.nel_patrimonio && x.tipo === 'corrente') || l.find(x => x.attivo) || null };
}
async function inserisci(db: SupabaseClient, uid: string, m: {
  data: string; importo: number; segno: 'uscita' | 'entrata'; descrizione: string; fonte: string; fonte_id: string | null; conto_id: string | null; note?: string | null;
}) {
  if (!m.importo) throw new Error('Importo mancante');
  const rec = { user_id: uid, data: m.data, importo: Math.round(Math.abs(m.importo) * 100) / 100, segno: m.segno, descrizione: m.descrizione || '',
    fonte: m.fonte, fonte_id: m.fonte_id, conto_id: m.conto_id, note: m.note || null };
  const { data, error } = await db.from('movimenti').insert(rec).select('id,categoria_id,da_verificare').single();
  if (error) {
    if (error.code === '23505') return { giaRegistrato: true };
    throw new Error(error.message);
  }
  return { id: data.id, categorizzato: !!data.categoria_id, daVerificare: data.da_verificare };
}

/* ============ 1) Comandi di iPhone ============ */
async function daComando(uid: string, chi: string, b: any) {
  const tipo = String(b.tipo || 'carta').toLowerCase();
  if (tipo === 'carta') {
    const cc: any = await contoPer(admin, uid, String(b.conto || ''));
    if (cc.saltato) throw new Error('Conto non trovato: ' + b.conto);
    const conto = cc.conto;
    const imp = num(b.importo);
    return await inserisci(admin, uid, {
      data: dataIso(b.data) || oggiRoma(), importo: imp, segno: imp < 0 || /rimborso|accredito/i.test(String(b.tipoTransazione || '')) ? 'entrata' : 'uscita',
      descrizione: String(b.descrizione || b.esercente || '').trim(), fonte: 'carta', fonte_id: b.id ? 'carta-' + String(b.id).slice(0, 80) : null,
      conto_id: conto?.id || null, note: 'Apple Pay' + (b.carta ? ' · ' + String(b.carta).trim() : '') + (chi ? ' · ' + chi : ''),
    });
  }
  if (tipo === 'sms') {
    const s = leggiSms(b.testo || '');
    const { conto } = await contoPer(admin, uid, '') as any;
    return await inserisci(admin, uid, { data: s.data, importo: s.importo, segno: s.entrata ? 'entrata' : 'uscita', descrizione: s.descrizione,
      fonte: 'sms', fonte_id: b.id ? 'sms-' + String(b.id).slice(0, 80) : null, conto_id: conto?.id || null });
  }
  if (tipo === 'banca') {
    const a = leggiBanca(b.testo || '');
    if (!a || !a.importo) return { saltato: 'testo non riconosciuto' };
    const c: any = await contoPer(admin, uid, a.conto);
    if (c.saltato) return { saltato: c.saltato };
    return await inserisci(admin, uid, { data: a.data, importo: a.importo, segno: 'uscita', descrizione: a.descrizione,
      fonte: 'banca', fonte_id: b.id ? String(b.id).slice(0, 80) : null, conto_id: c.conto?.id || null });
  }
  throw new Error('Tipo sconosciuto: ' + tipo);
}

/* ============ 2) Gmail ============ */
const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const CLIENT_ID = () => { const v = Deno.env.get('GOOGLE_CLIENT_ID'); if (!v) throw new Error('Manca GOOGLE_CLIENT_ID nei secret della funzione'); return v; };
const CLIENT_SECRET = () => { const v = Deno.env.get('GOOGLE_CLIENT_SECRET'); if (!v) throw new Error('Manca GOOGLE_CLIENT_SECRET nei secret della funzione'); return v; };

async function collegaGmail(uid: string) {
  const stato = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  const { error } = await admin.from('gmail_collegamento').upsert({ user_id: uid, stato_oauth: stato }, { onConflict: 'user_id' });
  if (error) throw new Error(error.message);
  const p = new URLSearchParams({ client_id: CLIENT_ID(), redirect_uri: FUNZIONE, response_type: 'code', scope: SCOPE,
    access_type: 'offline', prompt: 'consent', state: stato, login_hint: 'mentos4254@gmail.com' });
  return { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + p };
}
async function ritornoGoogle(u: URL) {
  const pagina = (msg: string, ok: boolean) => new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gmail</title>
<body style="font:17px -apple-system,sans-serif;padding:40px 24px;text-align:center"><h2>${ok ? '✓ Gmail collegato' : 'Collegamento non riuscito'}</h2><p>${msg}</p>
<p><a href="${APP}">Torna all'app</a></p></body>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (u.searchParams.get('error')) return pagina('Google ha risposto: ' + u.searchParams.get('error'), false);
  const code = u.searchParams.get('code'), stato = u.searchParams.get('state');
  if (!code || !stato) return pagina('Mancano i dati del ritorno da Google.', false);
  const { data: righe } = await admin.from('gmail_collegamento').select('user_id').eq('stato_oauth', stato);
  if (!righe || !righe.length) return pagina('Collegamento scaduto: riprova dall\'app.', false);
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: CLIENT_ID(), client_secret: CLIENT_SECRET(), redirect_uri: FUNZIONE, grant_type: 'authorization_code' }) });
  const t = await r.json();
  if (!t.refresh_token) return pagina('Google non ha dato il permesso permanente (' + (t.error_description || t.error || 'nessun refresh token') + ').', false);
  const prof = await (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { Authorization: 'Bearer ' + t.access_token } })).json();
  await admin.from('gmail_collegamento').update({ refresh_token: t.refresh_token, email: prof.emailAddress || null, stato_oauth: null,
    dal: new Date().toISOString(), ultimo_esito: 'collegato' }).eq('user_id', righe[0].user_id);
  return pagina('Da ora le email di Fideuram su ' + (prof.emailAddress || 'Gmail') + ' diventano movimenti ogni 15 minuti.', true);
}

const b64 = (s: string) => { try { return new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))); } catch (_) { return ''; } };
function testoDi(payload: any): string {
  let plain = '', html = '';
  const giro = (p: any) => {
    if (!p) return;
    if (p.mimeType === 'text/plain' && p.body?.data) plain += b64(p.body.data) + '\n';
    else if (p.mimeType === 'text/html' && p.body?.data) html += b64(p.body.data) + '\n';
    (p.parts || []).forEach(giro);
  };
  giro(payload);
  if (plain.trim()) return plain;
  return html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&euro;/g, '€').replace(/&egrave;/g, 'è').replace(/&agrave;/g, 'à').replace(/&#39;|&apos;/g, '\'').replace(/&amp;/g, '&');
}

async function leggiGmailDi(c: any) {
  const esiti: any[] = [];
  const tok = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ refresh_token: c.refresh_token, client_id: CLIENT_ID(), client_secret: CLIENT_SECRET(), grant_type: 'refresh_token' }) })).json();
  if (!tok.access_token) throw new Error('Gmail: accesso scaduto, ricollega dall\'app (' + (tok.error || '') + ')');
  const H = { Authorization: 'Bearer ' + tok.access_token };
  const lista = await (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=50&q=' + encodeURIComponent(c.ricerca), { headers: H })).json();
  if (lista.error) throw new Error('Gmail: ' + lista.error.message);
  const ids: string[] = (lista.messages || []).map((m: any) => m.id);
  if (!ids.length) return esiti;
  const { data: viste } = await admin.from('email_banca').select('gmail_id').in('gmail_id', ids);
  const gia = new Set((viste || []).map(v => v.gmail_id));
  const dal = c.dal ? new Date(c.dal).getTime() : 0;
  for (const id of ids) {
    if (gia.has(id)) continue;
    const m = await (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/' + id + '?format=full', { headers: H })).json();
    if (m.error) { esiti.push({ id, errore: m.error.message }); continue; }
    const ricevuta = Number(m.internalDate) || 0;
    const oggetto = ((m.payload?.headers || []).find((h: any) => /^subject$/i.test(h.name)) || {}).value || '';
    let esito: string, movimento_id: string | null = null;
    if (ricevuta && ricevuta < dal) esito = 'saltato: precedente al collegamento';
    else {
      const a = leggiBanca(testoDi(m.payload));
      if (!a || !a.importo) esito = 'saltato: email non riconosciuta';
      else {
        const cc: any = await contoPer(admin, c.user_id, a.conto);
        if (cc.saltato) esito = 'saltato: ' + cc.saltato;
        else {
          try {
            const r: any = await inserisci(admin, c.user_id, { data: a.data, importo: a.importo, segno: 'uscita', descrizione: a.descrizione,
              fonte: 'banca', fonte_id: id, conto_id: cc.conto?.id || null });
            esito = r.giaRegistrato ? 'già registrato' : 'registrato'; movimento_id = r.id || null;
          } catch (e) { esito = 'errore: ' + (e as Error).message; }
        }
      }
    }
    await admin.from('email_banca').upsert({ gmail_id: id, user_id: c.user_id, ricevuta: ricevuta ? new Date(ricevuta).toISOString() : null,
      oggetto: String(oggetto).slice(0, 200), esito, movimento_id }, { onConflict: 'gmail_id' });
    esiti.push({ id, oggetto, esito });
  }
  return esiti;
}
async function leggiGmail(uid: string | null) {
  let q = admin.from('gmail_collegamento').select('*').not('refresh_token', 'is', null);
  if (uid) q = q.eq('user_id', uid);
  const { data: righe } = await q;
  const tutti: any[] = [];
  for (const c of righe || []) {
    try {
      const e = await leggiGmailDi(c);
      const n = e.filter(x => x.esito === 'registrato').length;
      await admin.from('gmail_collegamento').update({ ultima_lettura: new Date().toISOString(), ultimo_esito: e.length ? n + ' registrati su ' + e.length + ' email nuove' : 'nessuna email nuova' }).eq('user_id', c.user_id);
      tutti.push(...e);
    } catch (err) {
      await admin.from('gmail_collegamento').update({ ultima_lettura: new Date().toISOString(), ultimo_esito: '⚠ ' + (err as Error).message }).eq('user_id', c.user_id);
      tutti.push({ errore: (err as Error).message });
    }
  }
  return tutti;
}

/* ============ ingresso ============ */
async function utenteDaLogin(req: Request): Promise<string | null> {
  const auth = req.headers.get('Authorization') || '';
  if (!auth) return null;
  const db = createClient(URL_SB, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } });
  const { data: { user } } = await db.auth.getUser();
  return user?.id || null;
}
async function utenteDaChiave(chiave: string): Promise<{ uid: string; nome: string } | null> {
  if (!chiave || !chiave.startsWith('fin_')) return null;
  const { data } = await admin.from('chiavi_api').select('user_id,nome').eq('impronta', await sha256(chiave)).limit(1);
  return data?.[0] ? { uid: data[0].user_id, nome: data[0].nome || '' } : null;
}
async function daTimer(req: Request) {
  const h = req.headers.get('x-cron-segreto');
  if (!h) return false;
  const { data } = await admin.from('cron_segreto').select('valore').limit(1);
  return !!data?.[0] && data[0].valore === h;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const u = new URL(req.url);
  try {
    if (req.method === 'GET') {
      if (u.searchParams.has('code') || u.searchParams.has('error')) return await ritornoGoogle(u);
      return json({ ok: true, servizio: 'finanze automatici' });
    }
    const b = await req.json().catch(() => ({}));
    // Comandi di iPhone: chiave personale nell'header (o nel corpo, se il Comando non permette header)
    const chiave = req.headers.get('x-chiave') || b.chiave || '';
    if (chiave) {
      const k = await utenteDaChiave(chiave);
      if (!k) return json({ ok: false, errore: 'Chiave non valida' }, 401);
      return json({ ok: true, ...(await daComando(k.uid, k.nome, b)) });
    }
    if (b.azione === 'leggiGmail' && await daTimer(req)) return json({ ok: true, esiti: await leggiGmail(null) });
    const uid = await utenteDaLogin(req);
    if (!uid) return json({ ok: false, errore: 'Accesso richiesto' }, 401);
    if (b.azione === 'collegaGmail') return json({ ok: true, ...(await collegaGmail(uid)) });
    if (b.azione === 'leggiGmail') return json({ ok: true, esiti: await leggiGmail(uid) });
    return json({ ok: false, errore: 'Azione sconosciuta' }, 400);
  } catch (e) {
    return json({ ok: false, errore: String((e as Error).message || e) }, 500);
  }
});
