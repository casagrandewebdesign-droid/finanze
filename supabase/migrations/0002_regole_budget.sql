-- Finanze — budget per categoria e categorizzazione automatica dei movimenti.
-- Le regole vengono applicate dal database a ogni nuovo movimento senza categoria,
-- qualunque sia la fonte (app, email banca, carta Wallet, import): così la logica è una sola.

alter table categorie add column if not exists budget numeric(12,2) not null default 0;  -- mensile, solo uscite

-- Prima regola che trova la parola chiave nel testo (senza maiuscole).
-- A parità di priorità vince la parola chiave più lunga (più specifica).
create or replace function categorizza(p_user uuid, p_testo text) returns uuid
language sql stable set search_path = public as $$
  select r.categoria_id
  from regole r
  where r.user_id = p_user
    and position(lower(r.parola_chiave) in lower(coalesce(p_testo, ''))) > 0
  order by r.priorita desc, length(r.parola_chiave) desc
  limit 1
$$;

-- Prima di inserire: se manca la categoria la cerca nelle regole.
-- Se non la trova e il movimento non è stato inserito a mano, lo segna "da verificare".
create or replace function movimenti_auto() returns trigger language plpgsql set search_path = public as $$
begin
  if new.categoria_id is null then
    new.categoria_id := categorizza(new.user_id, new.descrizione);
    if new.categoria_id is null and new.fonte <> 'app' then
      new.da_verificare := true;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists movimenti_auto on movimenti;
create trigger movimenti_auto before insert on movimenti
  for each row execute function movimenti_auto();

-- Pulizia segnalata dagli avvisi di Supabase
alter function tocca_modificato() set search_path = public;

-- RLS più veloce: auth.uid() calcolato una volta per query invece che per riga
do $$
declare t text;
begin
  foreach t in array array['conti','categorie','regole','movimenti','investimenti','acquisti',
                           'storico_investimenti','storico_nw','finanziamenti','email_banca']
  loop
    execute format('drop policy if exists "solo le mie righe" on %I', t);
    execute format('create policy "solo le mie righe" on %I for all to authenticated
                    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', t);
  end loop;
end $$;

-- Indici sulle chiavi esterne
create index if not exists regole_cat_idx on regole (categoria_id);
create index if not exists movimenti_conto_idx on movimenti (conto_id);
create index if not exists acquisti_inv_idx on acquisti (investimento_id);
create index if not exists email_banca_mov_idx on email_banca (movimento_id);
