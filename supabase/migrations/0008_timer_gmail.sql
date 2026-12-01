-- Finanze — lettura delle email Fideuram ogni 15 minuti (solo se Gmail è collegato).
create or replace function chiama_automatici(corpo jsonb) returns void
language sql security definer set search_path = public as $$
  select net.http_post(
    url := 'https://khijypdsglantnhgfrty.supabase.co/functions/v1/automatici',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-segreto', (select valore from cron_segreto limit 1)),
    body := corpo,
    timeout_milliseconds := 120000);
$$;
revoke all on function chiama_automatici(jsonb) from public, anon, authenticated;
select cron.unschedule(jobname) from cron.job where jobname = 'finanze-gmail';
select cron.schedule('finanze-gmail', '*/15 * * * *',
  $$select chiama_automatici('{"azione":"leggiGmail"}') where exists (select 1 from gmail_collegamento where refresh_token is not null)$$);
