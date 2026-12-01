// Collegamento al progetto Supabase. Sono valori pubblici: la chiave "anon" non dà accesso
// ai dati da sola, servono il login e la sicurezza RLS dello schema.
// Se restano vuoti, l'app li chiede al primo avvio e li ricorda su questo dispositivo.
window.FIN_CONFIG = {
  supabaseUrl: 'https://khijypdsglantnhgfrty.supabase.co',
  supabaseAnonKey: 'sb_publishable_M52YCFWoD7VT-8VqjRMavw_6PCfXP-f'   // chiave publishable
};
