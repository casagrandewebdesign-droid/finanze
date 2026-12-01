-- Finanze — colonne per far girare l'interfaccia della vecchia app sul nuovo database.

-- Movimenti: Asset fino al 12/11/2026 non indicava il giorno (la data è il 1° del mese)
alter table movimenti add column if not exists senza_data boolean not null default false;

-- Investimenti: stessi campi del foglio. "classe" torna testo ("Misto 29,99/70,01/0"),
-- "gruppo" è "" oppure "Previdenza"; le colonne libere (Apertura, Paesi, Paesi auto, …) stanno in "campi".
alter table investimenti drop constraint if exists investimenti_gruppo_check;
alter table investimenti alter column gruppo set default '';
alter table investimenti alter column classe type text using null;
alter table investimenti add column if not exists campi jsonb not null default '{}'::jsonb;

-- Ordini: acquisto o vendita (le vendite hanno importo e quote negativi)
alter table acquisti add column if not exists tipo text not null default 'acquisto' check (tipo in ('acquisto','vendita'));
create index if not exists acquisti_user_idx on acquisti (user_id, investimento_id, data);

-- Finanziamenti: le altre colonne del foglio
alter table finanziamenti add column if not exists contratto text;
alter table finanziamenti add column if not exists taeg numeric(6,3);
alter table finanziamenti add column if not exists spese_istruttoria numeric(10,2);
alter table finanziamenti add column if not exists categoria_movimenti text;

-- Impostazioni condivise tra i dispositivi (es. obiettivo di patrimonio)
create table if not exists impostazioni (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  dati    jsonb not null default '{}'::jsonb
);
alter table impostazioni enable row level security;
drop policy if exists "solo le mie righe" on impostazioni;
create policy "solo le mie righe" on impostazioni for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
