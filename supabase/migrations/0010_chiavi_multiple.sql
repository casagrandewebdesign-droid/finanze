-- Finanze — più chiavi per i Comandi di iPhone (es. una per Federico e una per Miriana), ognuna con un nome.
-- Si possono creare, sostituire ed eliminare una per una dall'app. Il nome finisce nella nota del movimento.
alter table chiavi_api drop constraint if exists chiavi_api_pkey;
alter table chiavi_api add column if not exists id uuid not null default gen_random_uuid();
alter table chiavi_api add column if not exists nome text not null default 'Federico';
alter table chiavi_api add primary key (id);
alter table chiavi_api drop constraint if exists chiavi_api_user_nome_key;
alter table chiavi_api add constraint chiavi_api_user_nome_key unique (user_id, nome);
alter table chiavi_api alter column nome drop default;

drop function if exists nuova_chiave_api();
create or replace function nuova_chiave_api(p_nome text) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare k text := 'fin_' || encode(gen_random_bytes(24), 'hex'); n text := nullif(trim(p_nome), '');
begin
  if auth.uid() is null then raise exception 'Accesso richiesto'; end if;
  if n is null then raise exception 'Serve un nome per la chiave'; end if;
  insert into chiavi_api (user_id, nome, impronta) values (auth.uid(), n, encode(digest(k, 'sha256'), 'hex'))
  on conflict (user_id, nome) do update set impronta = excluded.impronta, creata = now();
  return k;
end $$;
revoke all on function nuova_chiave_api(text) from public, anon;
grant execute on function nuova_chiave_api(text) to authenticated;

drop function if exists info_chiave_api();
create or replace function info_chiavi_api() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('nome', nome, 'creata', creata) order by creata), '[]'::jsonb)
  from chiavi_api where user_id = auth.uid()
$$;
revoke all on function info_chiavi_api() from public, anon;
grant execute on function info_chiavi_api() to authenticated;

create or replace function elimina_chiave_api(p_nome text) returns void
language sql security definer set search_path = public as $$
  delete from chiavi_api where user_id = auth.uid() and nome = p_nome
$$;
revoke all on function elimina_chiave_api(text) from public, anon;
grant execute on function elimina_chiave_api(text) to authenticated;
