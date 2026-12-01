-- Finanze — schema iniziale su Supabase (Postgres)
-- Un solo utente (Federico), ma ogni riga ha user_id e la sicurezza (RLS) lascia vedere
-- e modificare solo le proprie righe. Le funzioni di sistema (email, prezzi) usano la
-- service role, che salta la RLS.

create extension if not exists pgcrypto;

-- ---------- Conti ----------
create table conti (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users on delete cascade,
  nome            text not null,
  banca           text,
  numero_finale   text,                 -- es. '341': serve per smistare le email della banca
  tipo            text not null default 'corrente' check (tipo in ('corrente','cointestato','investimenti','contanti','altro')),
  nel_patrimonio  boolean not null default true,  -- il cointestato è false
  saldo_iniziale  numeric(14,2) not null default 0,
  data_saldo_iniziale date,
  attivo          boolean not null default true,
  creato          timestamptz not null default now(),
  unique (user_id, nome)
);

-- ---------- Categorie e regole ----------
create table categorie (
  id        uuid primary key default gen_random_uuid(),
  user_id   uuid not null default auth.uid() references auth.users on delete cascade,
  nome      text not null,
  tipo      text not null check (tipo in ('uscita','entrata','trasferimento')),
  icona     text,
  ordine    int not null default 0,
  attiva    boolean not null default true,
  unique (user_id, nome)
);

create table regole (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users on delete cascade,
  parola_chiave text not null,          -- cercata (senza maiuscole) nella descrizione
  categoria_id  uuid not null references categorie on delete cascade,
  priorita      int not null default 0,
  unique (user_id, parola_chiave)
);

-- ---------- Movimenti ----------
create table movimenti (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users on delete cascade,
  data          date not null,
  importo       numeric(14,2) not null check (importo >= 0),
  segno         text not null check (segno in ('uscita','entrata')),
  categoria_id  uuid references categorie on delete set null,
  conto_id      uuid references conti on delete set null,
  descrizione   text not null default '',
  fonte         text not null default 'app' check (fonte in ('app','banca','carta','import','asset','sms')),
  fonte_id      text,                   -- id email Gmail, id transazione Wallet, riga import…
  da_verificare boolean not null default false,
  note          text,
  creato        timestamptz not null default now(),
  modificato    timestamptz not null default now(),
  unique (user_id, fonte, fonte_id)     -- niente doppioni dalla stessa fonte
);
create index movimenti_data_idx on movimenti (user_id, data desc);
create index movimenti_cat_idx  on movimenti (user_id, categoria_id, data);

-- ---------- Investimenti ----------
create table investimenti (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users on delete cascade,
  nome          text not null,
  codice        text,                   -- ISIN o ticker
  gruppo        text not null default 'investimenti' check (gruppo in ('investimenti','pensione')),
  classe        jsonb,                  -- es. {"azioni":80,"obbligazioni":20}
  quote         numeric(18,6),
  prezzo        numeric(14,4),
  data_prezzo   date,
  fonte_prezzo  text,
  valore_manuale numeric(14,2),         -- per chi non ha prezzo (es. fondo pensione)
  versato       numeric(14,2),
  esposizione   jsonb,                  -- paesi / settori
  attivo        boolean not null default true,
  aggiornato    timestamptz not null default now(),
  unique (user_id, nome)
);

create table acquisti (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users on delete cascade,
  investimento_id uuid not null references investimenti on delete cascade,
  data            date not null,
  importo         numeric(14,2) not null,
  prezzo          numeric(14,4),
  quote           numeric(18,6) not null,
  commissioni     numeric(10,2) not null default 0,
  note            text,
  creato          timestamptz not null default now()
);

create table storico_investimenti (
  user_id         uuid not null default auth.uid() references auth.users on delete cascade,
  investimento_id uuid not null references investimenti on delete cascade,
  data            date not null,
  prezzo          numeric(14,4),
  quote           numeric(18,6),
  valore          numeric(14,2) not null,
  primary key (investimento_id, data)
);

-- Storico del patrimonio netto (importato da Asset → "Storico NW", poi una foto al mese)
create table storico_nw (
  user_id   uuid not null default auth.uid() references auth.users on delete cascade,
  data      date not null,
  liquidita numeric(14,2),
  investimenti numeric(14,2),
  pensione  numeric(14,2),
  debiti    numeric(14,2),
  totale    numeric(14,2) not null,
  primary key (user_id, data)
);

-- ---------- Finanziamenti ----------
create table finanziamenti (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null default auth.uid() references auth.users on delete cascade,
  nome               text not null,
  tipo               text,
  importo_finanziato numeric(14,2),
  durata_mesi        int not null,
  rata               numeric(12,2) not null,
  spese_incasso      numeric(10,2) not null default 0,
  giorno_addebito    int check (giorno_addebito between 1 and 31),
  data_attivazione   date,
  data_scadenza      date,
  tan                numeric(6,3),      -- in percentuale, es. 3.990
  attivo             boolean not null default true,
  note               text
);

-- ---------- Lettura email banca (registro tecnico) ----------
create table email_banca (
  gmail_id   text primary key,
  user_id    uuid not null references auth.users on delete cascade,
  ricevuta   timestamptz,
  oggetto    text,
  esito      text not null,             -- 'registrato' | 'saltato: …' | 'errore: …'
  movimento_id uuid references movimenti on delete set null,
  letta      timestamptz not null default now()
);

-- ---------- Sicurezza: ognuno vede solo le sue righe ----------
do $$
declare t text;
begin
  foreach t in array array['conti','categorie','regole','movimenti','investimenti','acquisti',
                           'storico_investimenti','storico_nw','finanziamenti','email_banca']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy "solo le mie righe" on %I for all to authenticated
                    using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
  end loop;
end $$;

-- data di modifica automatica sui movimenti
create function tocca_modificato() returns trigger language plpgsql as $$
begin new.modificato := now(); return new; end $$;
create trigger movimenti_modificato before update on movimenti
  for each row execute function tocca_modificato();
