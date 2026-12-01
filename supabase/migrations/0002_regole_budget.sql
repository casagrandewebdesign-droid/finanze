-- Finanze — budget per categoria e categorizzazione automatica dei movimenti.
-- Le regole vengono applicate dal database a ogni nuovo movimento senza categoria,
-- qualunque sia la fonte (app, email banca, carta Wallet, import): così la logica è una sola.

alter table categorie add column if not exists budget numeric(12,2) not null default 0;  -- mensile, solo uscite

-- Prima regola che trova la parola chiave nel testo (senza maiuscole).
-- A parità di priorità vince la parola chiave più lunga (più specifica).
create or replace function categorizza(p_user uuid, p_testo text) returns uuid
language sql stable as $$
  select r.categoria_id
  from regole r
  where r.user_id = p_user
    and position(lower(r.parola_chiave) in lower(coalesce(p_testo, ''))) > 0
  order by r.priorita desc, length(r.parola_chiave) desc
  limit 1
$$;

-- Prima di inserire: se manca la categoria la cerca nelle regole.
-- Se non la trova e il movimento non è stato inserito a mano, lo segna "da verificare".
create or replace function movimenti_auto() returns trigger language plpgsql as $$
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
