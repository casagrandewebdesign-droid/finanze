-- Note sui mesi dello Storico NW (es. "Cambio lavoro", "Acquisto moto"), importate da Asset.
alter table storico_nw add column if not exists note text;
