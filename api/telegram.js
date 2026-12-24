// MANUTENTION - funzione server: notifiche Telegram, skip con motivo, turni automatici.
const { createClient } = require('@supabase/supabase-js');
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const API = 'https://api.telegram.org/bot' + process.env.TELEGRAM_TOKEN + '/';
const APP = process.env.APP_URL;
const MOTIVI = ['Assente', 'Permesso', 'Urgenza / direttive del direttore'];

const tg = (metodo, body) => fetch(API + metodo, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
}).then(r => r.json());

const adesso = () => {
  const s = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Rome' }); // 2026-12-07 12:05:00
  return { data: s.slice(0, 10), ora: s.slice(11, 16) };
};

// ---- Giorni lavorativi: esclude domeniche, sabato (se non si lavora), festività nazionali e chiusure dell'azienda ----
function pasqua(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25),
    g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4,
    l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451),
    mese = Math.floor((h + l - 7 * m + 114) / 31), giorno = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, mese - 1, giorno));
}
const FESTE_FISSE = ['01-01', '01-06', '04-25', '05-01', '06-02', '08-15', '11-01', '12-08', '12-25', '12-26'];
function festivo(d) { // d = 'AAAA-MM-GG'
  if (FESTE_FISSE.includes(d.slice(5))) return true;
  const pasquetta = new Date(+pasqua(+d.slice(0, 4)) + 864e5).toISOString().slice(0, 10);
  return d === pasquetta;
}
function lavorativo(d, sabato, chiusure) {
  const g = new Date(d + 'T12:00:00Z').getUTCDay(); // 0 domenica, 6 sabato
  if (g === 0 || (g === 6 && !sabato) || festivo(d)) return false;
  const m = d.slice(5);
  return !(chiusure || []).some(([a, b, r]) => r ? (a <= b ? (m >= a && m <= b) : (m >= a || m <= b)) : (d >= a && d <= b));
}
const chiusureDa = s => { try { return JSON.parse(s.closures || '[]'); } catch (e) { return []; } };

async function impostazioni() {
  const { data } = await sb.from('settings').select('*');
  const o = {}; (data || []).forEach(x => { o[x.key] = x.value; });
  return o;
}

// Rotazione equa: viene prima chi ha fatto quella macchina da più tempo (o mai).
function classifica(operai, log, macchina, esclusi = [], conteggio = {}) {
  const ultimo = {};
  log.filter(l => l.machinery_id === macchina).forEach(l => {
    const t = +new Date(l.completed_at);
    if (!(ultimo[l.operator_id] > t)) ultimo[l.operator_id] = t;
  });
  return operai.filter(o => !esclusi.includes(o.id))
    .sort((a, b) => (ultimo[a.id] || 0) - (ultimo[b.id] || 0) || (conteggio[a.id] || 0) - (conteggio[b.id] || 0));
}

// Una macchina è dovuta se non è mai stata fatta o se sono passati almeno N giorni dall'ultima volta.
function dovuta(m, log, oggi) {
  const t = log.filter(l => l.machinery_id === m.id).map(l => +new Date(l.completed_at));
  if (!t.length) return true;
  const ultima = new Date(Math.max(...t)).toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });
  return Math.round((new Date(oggi) - new Date(ultima)) / 864e5) >= m.frequency_days;
}

// Un operaio è idoneo se la macchina non ha reparto, se lui non ha reparto (jolly) o se hanno lo stesso reparto.
const idonei = (operai, m) => operai.filter(o => !m.group_id || !o.group_id || o.group_id === m.group_id);
const operaiAttivi = () => sb.from('operators').select('id,name,group_id').eq('role', 'operaio').eq('active', true).order('name');
const storico = () => sb.from('maintenance_logs').select('machinery_id,operator_id,completed_at');

async function genera(oggi) {
  // i turni rimasti aperti nei giorni scorsi passano a oggi
  await sb.from('assignments').update({ scheduled_date: oggi, notified_at: null }).eq('status', 'pending').lt('scheduled_date', oggi);
  const [ms, ws, lg, ex] = await Promise.all([
    sb.from('machinery').select('*').order('name'), operaiAttivi(), storico(),
    sb.from('assignments').select('machinery_id').eq('scheduled_date', oggi)
  ]);
  const W = ws.data || [], L = lg.data || [];
  if (!W.length) return;
  const gia = new Set((ex.data || []).map(x => x.machinery_id)), cnt = {}, righe = [];
  (ms.data || []).forEach(m => {
    if (gia.has(m.id) || !dovuta(m, L, oggi)) return;
    const w = classifica(idonei(W, m), L, m.id, [], cnt)[0];
    if (!w) return;
    cnt[w.id] = (cnt[w.id] || 0) + 1;
    righe.push({ machinery_id: m.id, operator_id: w.id, scheduled_date: oggi });
  });
  if (righe.length) await sb.from('assignments').insert(righe);
}

const testoIniziale = (nome, s) => `🔧 Manutenzione di oggi: ${nome}\nOrario consigliato per iniziare: ${s.start_time || '12:30'}`;
const tastiIniziali = id => ({ inline_keyboard: [[{ text: "✅ Apro l'app", url: APP }], [{ text: '⏭ Non posso', callback_data: 's:' + id }]] });

async function invio(a, s) {
  const chat = a && a.operators && a.operators.telegram_chat_id;
  if (!chat) return;
  const r = await tg('sendMessage', { chat_id: chat, text: testoIniziale(a.machinery.name, s), reply_markup: tastiIniziali(a.id) });
  if (r.ok) await sb.from('assignments').update({ notified_at: new Date().toISOString() }).eq('id', a.id);
}

async function notifica() {
  const { data, ora } = adesso(), s = await impostazioni();
  if (s.system_on !== '1') return 'sistema fermo';
  if (!lavorativo(data, s.work_saturday === '1', chiusureDa(s))) return 'giorno non lavorativo';
  if (ora < (s.notify_time || '12:00')) return 'non ancora ora';
  await genera(data);
  const r = await sb.from('assignments').select('id, machinery(name), operators(name, telegram_chat_id)')
    .eq('scheduled_date', data).eq('status', 'pending').is('notified_at', null);
  for (const a of r.data || []) await invio(a, s);
  return 'ok ' + (r.data || []).length;
}

// Avviso all'amministratore: manutenzione completata o segnalazione. Si invia una sola volta per ogni manutenzione.
async function avvisaFine(id) {
  const { data: l } = await sb.from('maintenance_logs')
    .select('id, has_anomaly, anomaly_type, notes, admin_notified_at, machinery(name), operators(name)').eq('id', id).maybeSingle();
  if (!l || l.admin_notified_at) return 'gia inviato';
  const { data: ad } = await sb.from('operators').select('telegram_chat_id').eq('role', 'admin').not('telegram_chat_id', 'is', null);
  if (!(ad || []).length) return 'nessun amministratore collegato';
  const { data: claim } = await sb.from('maintenance_logs').update({ admin_notified_at: new Date().toISOString() })
    .eq('id', id).is('admin_notified_at', null).select('id');
  if (!(claim || []).length) return 'gia inviato';
  const nome = l.machinery ? l.machinery.name : 'macchinario', chi = l.operators ? l.operators.name : 'operaio';
  const testo = l.has_anomaly
    ? `⚠️ Segnalazione su ${nome}\nOperaio: ${chi}\nProblema: ${l.anomaly_type}${l.notes ? '\nNote: ' + l.notes : ''}`
    : `✅ Manutenzione completata: ${nome}\nOperaio: ${chi}${l.notes ? '\nNote: ' + l.notes : ''}`;
  for (const a of ad) await tg('sendMessage', { chat_id: a.telegram_chat_id, text: testo });
  return 'inviato';
}
async function avvisiPendenti() {
  const da = new Date(Date.now() - 2 * 864e5).toISOString();
  const { data } = await sb.from('maintenance_logs').select('id').is('admin_notified_at', null).gte('completed_at', da);
  for (const l of data || []) await avvisaFine(l.id);
}

async function onCallback(cb) {
  const [k, id, n] = (cb.data || '').split(':');
  const chat = cb.message.chat.id, mid = cb.message.message_id;
  const modifica = (text, reply_markup) => tg('editMessageText', { chat_id: chat, message_id: mid, text, reply_markup });
  await tg('answerCallbackQuery', { callback_query_id: cb.id });
  const { data: a } = await sb.from('assignments').select('*, machinery(name, group_id), operators(name)').eq('id', id).maybeSingle();
  if (!a || a.status !== 'pending') return modifica('Questa manutenzione è già stata gestita.');
  const s = await impostazioni();
  if (k === 'c') return modifica(testoIniziale(a.machinery.name, s), tastiIniziali(id));
  if (k === 's') {
    return modifica(`Perché non puoi fare la manutenzione di ${a.machinery.name}?`, {
      inline_keyboard: MOTIVI.map((m, i) => [{ text: m, callback_data: `r:${id}:${i}` }]).concat([[{ text: '↩ Annulla', callback_data: 'c:' + id }]])
    });
  }
  if (k === 'r') {
    const motivo = MOTIVI[+n] || 'Altro';
    await sb.from('assignments').update({ status: 'skipped', skip_reason: motivo }).eq('id', id);
    const [ws, lg, tk] = await Promise.all([
      operaiAttivi(), storico(),
      sb.from('assignments').select('operator_id').eq('machinery_id', a.machinery_id).eq('scheduled_date', a.scheduled_date)
    ]);
    const next = classifica(idonei(ws.data || [], a.machinery), lg.data || [], a.machinery_id, (tk.data || []).map(x => x.operator_id))[0];
    if (!next) return modifica(`Registrato: ${motivo}. Nessun collega disponibile, avvisa l'amministratore.`);
    const { data: riga } = await sb.from('assignments')
      .insert({ machinery_id: a.machinery_id, operator_id: next.id, scheduled_date: a.scheduled_date })
      .select('id, machinery(name), operators(name, telegram_chat_id)').single();
    await invio(riga, s);
    return modifica(`Registrato: ${motivo}. Manutenzione passata a ${next.name}.`);
  }
}

async function onMessage(m) {
  const chat = m.chat.id, code = (m.text || '').replace('/start', '').trim();
  if (/^\d{6}$/.test(code)) {
    const { data: op, error } = await sb.from('operators').select('id,name').eq('link_code', code).maybeSingle();
    if (error) return tg('sendMessage', { chat_id: chat, text: 'Errore del database: ' + (error.message || JSON.stringify(error)) });
    if (op) {
      const { error: e2 } = await sb.from('operators').update({ telegram_chat_id: chat, link_code: null }).eq('id', op.id);
      if (e2) return tg('sendMessage', { chat_id: chat, text: 'Errore del database: ' + (e2.message || JSON.stringify(e2)) });
      return tg('sendMessage', { chat_id: chat, text: `✅ Collegato, ${op.name}. Qui riceverai la manutenzione assegnata.` });
    }
    return tg('sendMessage', { chat_id: chat, text: "Codice non valido o scaduto. Chiedi un nuovo codice all'amministratore." });
  }
  return tg('sendMessage', { chat_id: chat, text: "Scrivi qui il codice a 6 cifre che ti ha dato l'amministratore." });
}

module.exports = async (req, res) => {
  try {
    const ws = process.env.WEBHOOK_SECRET, cs = process.env.CRON_SECRET;
    if (ws && req.method === 'POST' && req.headers['x-telegram-bot-api-secret-token'] === ws) {
      const u = req.body || {};
      if (u.callback_query) await onCallback(u.callback_query); else if (u.message) await onMessage(u.message);
      return res.status(200).send('ok');
    }
    if (cs && req.headers.authorization === 'Bearer ' + cs) { await avvisiPendenti(); return res.status(200).send(await notifica()); }
    if (req.query && /^[0-9a-f-]{36}$/i.test(req.query.fine || '')) return res.status(200).send(await avvisaFine(req.query.fine));
    return res.status(401).send('non autorizzato');
  } catch (e) {
    console.error(e);
    return res.status(200).send('errore');
  }
};
module.exports.classifica = classifica;
module.exports.dovuta = dovuta;
module.exports.lavorativo = lavorativo;
module.exports.idonei = idonei;
module.exports.genera = genera;
module.exports.notifica = notifica;
