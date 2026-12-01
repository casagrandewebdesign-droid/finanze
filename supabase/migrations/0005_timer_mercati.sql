-- Finanze — aggiornamenti automatici (come i timer del vecchio motore Apps Script):
--   prezzi degli investimenti ogni 2 ore dalle 8 alle 22 (ora italiana, circa)
--   esposizione per paesi e settori ogni domenica mattina (solo i titoli con dati vecchi di 30 giorni)
-- Il timer chiama la funzione "mercati" con un codice segreto che sta in una tabella
-- senza permessi per l'app (RLS attiva e nessuna policy): lo leggono solo il database e la service role.
create extension if not exists pg_cron;
create extension if not exists pg_net;

create table if not exists cron_segreto (valore text not null);
alter table cron_segreto enable row level security;
insert into cron_segreto (valore)
select encode(extensions.gen_random_bytes(24), 'hex') where not exists (select 1 from cron_segreto);

create or replace function chiama_mercati(corpo jsonb) returns void
language sql security definer set search_path = public as $$
  select net.http_post(
    url := 'https://khijypdsglantnhgfrty.supabase.co/functions/v1/mercati',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-segreto', (select valore from cron_segreto limit 1)),
    body := corpo,
    timeout_milliseconds := 120000);
$$;
revoke all on function chiama_mercati(jsonb) from public, anon, authenticated;

select cron.unschedule(jobname) from cron.job where jobname in ('finanze-prezzi', 'finanze-esposizione');
select cron.schedule('finanze-prezzi', '0 7-21/2 * * *', $$select chiama_mercati('{"azione":"prezzi"}')$$);
select cron.schedule('finanze-esposizione', '0 6 * * 0', $$select chiama_mercati('{"azione":"esposizione","forza":false}')$$);
