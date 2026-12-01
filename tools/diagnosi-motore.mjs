// Diagnosi del motore (sola lettura): elenca i deployment e le ultime esecuzioni,
// e scrive il risultato in diagnosi/motore.md. Non modifica nulla in Apps Script.
// Variabili: CLASPRC_JSON, SCRIPT_ID, DEPLOYMENT_ID
import { writeFileSync, mkdirSync } from 'node:fs';

const { CLASPRC_JSON, SCRIPT_ID, DEPLOYMENT_ID } = process.env;
const out = [];
const log = s => { out.push(s); console.log(s); };

async function accessToken() {
  const rc = JSON.parse(CLASPRC_JSON);
  const tok = rc.token || (rc.tokens && rc.tokens.default) || rc;
  const cli = rc.oauth2ClientSettings || {};
  const body = new URLSearchParams({
    client_id: cli.clientId || tok.client_id, client_secret: cli.clientSecret || tok.client_secret,
    refresh_token: tok.refresh_token, grant_type: 'refresh_token',
  });
  const j = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body })).json();
  if (!j.access_token) throw new Error('Login Google non valido: ' + (j.error || ''));
  return { token: j.access_token, scope: j.scope || '' };
}
async function get(token, url) {
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status + ' ' + ((j.error && j.error.message) || r.statusText));
  return j;
}

log('# Diagnosi motore — ' + new Date().toISOString());
try {
  const { token, scope } = await accessToken();
  log('\nPermessi del login: ' + scope.split(' ').map(s => s.replace('https://www.googleapis.com/auth/', '')).join(', '));

  log('\n## Deployment');
  const dep = (await get(token, `https://script.googleapis.com/v1/projects/${SCRIPT_ID}/deployments`)).deployments || [];
  for (const d of dep) {
    const c = d.deploymentConfig || {};
    const web = (d.entryPoints || []).find(e => e.entryPointType === 'WEB_APP');
    log(`- ${d.deploymentId === DEPLOYMENT_ID ? '**USATO DA GITHUB** ' : ''}\`${d.deploymentId}\` · versione ${c.versionNumber || 'HEAD (sviluppo)'} · ${c.description || ''} · aggiornato ${d.updateTime || ''}` +
      (web ? ` · accesso: ${web.webApp?.entryPointConfig?.access || '?'}, esegue come: ${web.webApp?.entryPointConfig?.executeAs || '?'}` : ''));
  }

  log('\n## Versioni recenti');
  const ver = ((await get(token, `https://script.googleapis.com/v1/projects/${SCRIPT_ID}/versions?pageSize=50`)).versions || [])
    .sort((a, b) => b.versionNumber - a.versionNumber).slice(0, 5);
  ver.forEach(v => log(`- v${v.versionNumber} · ${v.createTime} · ${v.description || ''}`));

  log('\n## Ultime esecuzioni (doPost/doGet e altre)');
  try {
    const p = (await get(token, `https://script.googleapis.com/v1/processes:listScriptProcesses?scriptId=${SCRIPT_ID}&pageSize=50`)).processes || [];
    if (!p.length) log('Nessuna esecuzione trovata.');
    p.forEach(x => log(`- ${x.startTime} · ${x.functionName} · ${x.processType} · ${x.processStatus} · ${x.duration || ''}`));
  } catch (e) { log('Non riesco a leggere le esecuzioni: ' + e.message); }
} catch (e) { log('\nERRORE: ' + e.message); }

mkdirSync('diagnosi', { recursive: true });
writeFileSync('diagnosi/motore.md', out.join('\n') + '\n');
