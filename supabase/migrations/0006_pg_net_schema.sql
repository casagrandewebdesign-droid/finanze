-- pg_net fuori dallo schema public (avviso di sicurezza di Supabase). Le funzioni restano in net.*
drop extension if exists pg_net;
create extension pg_net with schema extensions;
