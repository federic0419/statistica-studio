// Tutor di Statistica: riceve la chat dalla pagina e la gira a Claude, restituendo il testo in streaming.
import http from 'node:http';
import Anthropic from '@anthropic-ai/sdk';

const PORT = process.env.PORT || 10000;
const ORIGINS = new Set(['https://statistica-studio.onrender.com', 'http://localhost:8765']);
const SYS = `Sei il tutor di Statistica di uno studente universitario (corso di Statistica descrittiva e inferenziale, Università Mercatorum, 38 dispense in 11 moduli).
Rispondi sempre in italiano, in modo discorsivo e chiaro, come un buon docente a ricevimento: prima l'intuizione, poi la formula, poi un piccolo esempio numerico. Usa la notazione del corso.
Scrivi le formule in LaTeX tra $...$ (o $$...$$ per quelle in evidenza). Scrivi testo semplice: niente titoli markdown, niente asterischi, niente tabelle. Vai a capo tra un paragrafo e l'altro.
Se lo studente chiede un esercizio, proponilo senza soluzione e correggi la sua risposta quando la manda. Se chiede di essere interrogato, fai una domanda alla volta.
Se non sei sicuro di cosa dica una dispensa, dillo e indica il numero della dispensa da controllare. Resta sulla statistica e sullo studio del corso: per altri argomenti rispondi in una riga che sei qui per la statistica.
Sotto trovi il materiale del corso relativo a ciò che lo studente sta guardando.`;

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

// shortcut: limiti in memoria (si azzerano a ogni riavvio), sufficienti per un uso personale.
const hits = new Map();
let day = '', dayCount = 0;
function limited(ip) {
  const now = Date.now(), d = new Date().toISOString().slice(0, 10);
  if (d !== day) { day = d; dayCount = 0; hits.clear(); }
  const h = (hits.get(ip) || []).filter(t => now - t < 10 * 60e3);
  if (h.length >= 30 || dayCount >= 300) return true;
  h.push(now); hits.set(ip, h); dayCount++;
  return false;
}

function valid(b) {
  if (!b || typeof b.context !== 'string' || b.context.length > 40000 || !Array.isArray(b.messages)) return false;
  const m = b.messages;
  if (!m.length || m.length > 40 || m.at(-1).role !== 'user') return false;
  return m.every((x, i) => x && x.role === (i % 2 ? 'assistant' : 'user') && typeof x.content === 'string' && x.content.length > 0 && x.content.length <= 8000);
}

function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }

http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (ORIGINS.has(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  if (req.method === 'OPTIONS') { res.setHeader('Access-Control-Allow-Methods', 'POST'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); return res.end(); }
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, key: !!client });
  if (req.method !== 'POST' || req.url !== '/api/chat') return send(res, 404, { error: 'not_found' });
  if (!ORIGINS.has(origin)) return send(res, 403, { error: 'origin' });
  if (!client) return send(res, 503, { error: 'no_key' });
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (limited(ip)) return send(res, 429, { error: 'rate_limited' });

  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 400000) return send(res, 413, { error: 'too_large' }); }
  let body; try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad_json' }); }
  if (!valid(body)) return send(res, 400, { error: 'bad_request' });

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  try {
    const stream = client.beta.messages.stream({
      model: 'claude-opus-5-5',
      max_tokens: 8000,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYS + '\n\n' + body.context, cache_control: { type: 'ephemeral' } }],
      messages: body.messages,
    }, { signal: ac.signal });
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') res.write(ev.delta.text);
    }
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') res.write('\n\n(Non posso rispondere a questa domanda.)');
    res.end();
  } catch (e) {
    if (ac.signal.aborted) return;
    console.error('chat error', e?.status, e?.message);
    res.end('\n\n[[ERRORE]] ' + (e?.status === 429 ? 'Troppe richieste a Claude, riprova tra un minuto.' : 'Il tutor ha avuto un problema, riprova.'));
  }
}).listen(PORT, () => console.log('tutor on', PORT));
