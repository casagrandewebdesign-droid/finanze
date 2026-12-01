-- Finanze — conto cointestato (Fideuram, finisce con 081): fuori dal patrimonio, statistiche proprie.
-- Le email Fideuram del conto "xxx081" finiscono qui da sole (numero_finale).
insert into conti (user_id, nome, banca, numero_finale, tipo, nel_patrimonio, saldo_iniziale, attivo)
select id, 'Cointestato', 'Fideuram', '081', 'cointestato', false, 0, true from auth.users
where id = (select id from auth.users order by created_at limit 1)   -- l'unico utente
on conflict (user_id, nome) do nothing;

-- Categoria per le spese di casa del cointestato (condominio, utenze, riscaldamento)
insert into categorie (user_id, nome, tipo, icona, ordine, budget)
select id, 'Casa e utenze', 'uscita', '🏠', 15, 0 from auth.users
where id = (select id from auth.users order by created_at limit 1)   -- l'unico utente
on conflict (user_id, nome) do nothing;
