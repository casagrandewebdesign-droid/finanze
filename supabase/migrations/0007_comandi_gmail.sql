-- Finanze — movimenti automatici: Comando iPhone (Wallet) e email Fideuram via Gmail.

-- 1) Chiave personale per i Comandi di iPhone: si genera dall'app, si salva solo l'impronta (sha256).
create table if not exists chiavi_api (
  user_id uuid primary key references auth.users on delete cascade,
  impronta text not null unique,
  creata timestamptz not null default now()
);
alter table chiavi_api enable row level security;   -- nessuna policy: la leggono solo il database e la service role

-- Crea (o sostituisce) la chiave dell'utente collegato e la restituisce una volta sola.
create or replace function nuova_chiave_api() returns text
language plpgsql security definer set search_path = public, extensions as $$
declare k text := 'fin_' || encode(gen_random_bytes(24), 'hex');
begin
  if auth.uid() is null then raise exception 'Accesso richiesto'; end if;
  insert into chiavi_api (user_id, impronta) values (auth.uid(), encode(digest(k, 'sha256'), 'hex'))
  on conflict (user_id) do update set impronta = excluded.impronta, creata = now();
  return k;
end $$;
revoke all on function nuova_chiave_api() from public, anon;
grant execute on function nuova_chiave_api() to authenticated;

-- Data di creazione della chiave (per mostrare in app se esiste), senza rivelarla
create or replace function info_chiave_api() returns timestamptz
language sql stable security definer set search_path = public as $$
  select creata from chiavi_api where user_id = auth.uid()
$$;
revoke all on function info_chiave_api() from public, anon;
grant execute on function info_chiave_api() to authenticated;

-- 2) Collegamento a Gmail (OAuth): il refresh token resta qui, mai visibile all'app.
create table if not exists gmail_collegamento (
  user_id uuid primary key references auth.users on delete cascade,
  email text,
  refresh_token text,
  stato_oauth text,                   -- codice temporaneo del collegamento in corso
  ricerca text not null default 'from:fideuram newer_than:7d',
  ultima_lettura timestamptz,
  ultimo_esito text
);
alter table gmail_collegamento enable row level security;   -- nessuna policy

-- Stato del collegamento per l'app (senza token)
create or replace function info_gmail() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('email', email, 'collegato', refresh_token is not null,
                            'ultima_lettura', ultima_lettura, 'ultimo_esito', ultimo_esito)
  from gmail_collegamento where user_id = auth.uid()
$$;
revoke all on function info_gmail() from public, anon;
grant execute on function info_gmail() to authenticated;

-- 3) Il conto che riceve le email (finisce con 341). Le email di altri conti vanno al conto con le stesse cifre finali.
update conti set numero_finale = '341' where nome = 'Fideuram' and numero_finale is null;

-- 4) Le note di carta e banca (es. "Apple Pay · Bancocard Fideuram") restano nella colonna note.

-- 5) Email arrivate prima del collegamento: ignorate (evita doppioni con lo storico importato da Asset)
alter table gmail_collegamento add column if not exists dal timestamptz;
