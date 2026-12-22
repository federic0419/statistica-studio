// Tutor di Statistica: riceve la chat dalla pagina e la gira a Groq (piano gratuito), restituendo il testo in streaming.
import http from 'node:http';

const PORT = process.env.PORT || 10000;
const ORIGINS = new Set(['https://statistica-studio.onrender.com', 'http://localhost:8765']);
const SYS = `Sei il tutor di Statistica di uno studente universitario (corso di Statistica descrittiva e inferenziale, Università Mercatorum, 38 dispense in 11 moduli).
Rispondi sempre in italiano, in modo discorsivo e chiaro, come un buon docente a ricevimento: prima l'intuizione, poi la formula, poi un piccolo esempio numerico. Usa la notazione del corso.
Scrivi le formule in LaTeX tra $...$ (o $$...$$ per quelle in evidenza). Scrivi testo semplice: niente titoli markdown, niente asterischi, niente tabelle. Vai a capo tra un paragrafo e l'altro.
Prima di rispondere verifica ogni conto: le frequenze assolute devono sommare al numero di dati, le cumulate non possono superarlo, e ogni dato sta in una sola classe. Scrivi solo il risultato corretto, senza ripensamenti nel testo. Sii conciso e usa esempi piccoli; presenta i dati come elenco di righe, mai come tabella con barre verticali.
Se lo studente chiede un esercizio, proponilo senza soluzione e correggi la sua risposta quando la manda. Se chiede di essere interrogato, fai una domanda alla volta.
Se non sei sicuro di cosa dica una dispensa, dillo e indica il numero della dispensa da controllare. Resta sulla statistica e sullo studio del corso: per altri argomenti rispondi in una riga che sei qui per la statistica.
Sotto trovi il materiale del corso relativo a ciò che lo studente sta guardando.`;

const KEY = process.env.GROQ_API_KEY;
const API = 'https://api.groq.com/openai/v1/chat/completions';
// Ogni modello ha limiti propri: se il primo e' al limite si prova il secondo.
const MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

// Il piano gratuito accetta circa 8000 token al minuto: si inviano solo i brani attinenti e gli ultimi messaggi.
const MAX_CTX = 8000, MAX_CHAT = 5000;
const words = t => new Set((t.toLowerCase().match(/[\p{L}]{4,}/gu) || []).map(w => w.slice(0, 6)));
function trimContext(ctx, question) {
  if (ctx.length <= MAX_CTX) return ctx;
  const mark = 'Testo delle lezioni del modulo:\n', i = ctx.indexOf(mark);
  if (i < 0) return ctx.slice(0, MAX_CTX);
  const head = ctx.slice(0, i).slice(0, MAX_CTX / 2), q = words(question), parts = [];
  for (const line of ctx.slice(i + mark.length).split('\n')) {
    const title = line.slice(0, Math.max(0, line.indexOf(':') + 1)).slice(0, 120);
    for (const piece of line.match(/[^]{1,600}(?:\s|$)/g) || []) {
      const w = words(title + ' ' + piece);
      parts.push({ n: parts.length, score: [...q].filter(x => w.has(x)).length, text: piece.startsWith(title) ? piece : title + ' ' + piece });
    }
  }
  let room = MAX_CTX - head.length - 100;
  const keep = [];
  for (const p of [...parts].sort((a, b) => b.score - a.score || a.n - b.n)) {
    if (p.text.length + 1 > room) continue;
    keep.push(p); room -= p.text.length + 1;
  }
  return head + 'Brani delle lezioni del modulo:\n' + keep.sort((a, b) => a.n - b.n).map(p => p.text).join('\n');
}
function trimChat(messages) {
  const out = [];
  let room = MAX_CHAT;
  for (const m of [...messages].reverse()) {
    if (out.length && m.content.length > room) break;
    out.unshift({ role: m.role, content: m.content.slice(0, MAX_CHAT) });
    room -= m.content.length;
  }
  if (out[0].role === 'assistant') out.shift();
  return out;
}

async function ask(body, signal) {
  const question = body.messages.filter(m => m.role === 'user').slice(-2).map(m => m.content).join(' ');
  const messages = [{ role: 'system', content: SYS + '\n\n' + trimContext(body.context, question) }, ...trimChat(body.messages)];
  let r;
  for (const model of MODELS) {
    r = await fetch(API, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
      body: JSON.stringify({ model, messages, stream: true, max_completion_tokens: 3000, temperature: 0.3, reasoning_effort: 'medium', include_reasoning: false }),
    });
    if (r.ok) return r;
    console.error('groq error', model, r.status, (await r.text()).slice(0, 300));
    if (r.status !== 429 && r.status !== 413 && r.status < 500) break;
  }
  return r;
}
async function* deltas(stream) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of stream) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) {
      if (!l.startsWith('data:')) continue;
      const d = l.slice(5).trim();
      if (d === '[DONE]') return;
      const j = JSON.parse(d);
      if (j.error) throw new Error(j.error.message);
      const t = j.choices?.[0]?.delta?.content;
      if (t) yield t;
    }
  }
}

// shortcut: limiti in memoria (si azzerano a ogni riavvio), sufficienti per un uso personale.
const hits = new Map();
let day = '', dayCount = 0;
function limited(ip) {
  const now = Date.now(), d = new Date().toISOString().slice(0, 10);
  if (d !== day) { day = d; dayCount = 0; hits.clear(); }
  const h = (hits.get(ip) || []).filter(t => now - t < 10 * 60e3);
  if (h.length >= 30 || dayCount >= 200) return true;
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
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, key: !!KEY });
  if (req.method !== 'POST' || req.url !== '/api/chat') return send(res, 404, { error: 'not_found' });
  if (!ORIGINS.has(origin)) return send(res, 403, { error: 'origin' });
  if (!KEY) return send(res, 503, { error: 'no_key' });
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (limited(ip)) return send(res, 429, { error: 'rate_limited' });

  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 400000) return send(res, 413, { error: 'too_large' }); }
  let body; try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad_json' }); }
  if (!valid(body)) return send(res, 400, { error: 'bad_request' });

  const ac = new AbortController();
  res.on('close', () => ac.abort());
  try {
    const r = await ask(body, ac.signal);
    if (r.status === 429 || r.status === 413) return send(res, 429, { error: 'rate_limited' });
    if (!r.ok) return send(res, 502, { error: 'ai_error' });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    let any = false;
    for await (const t of deltas(r.body)) { any = true; res.write(t); }
    res.end(any ? '' : '[[ERRORE]] Il tutor non ha prodotto una risposta, riprova.');
  } catch (e) {
    if (ac.signal.aborted) return;
    console.error('chat error', e?.message);
    if (!res.headersSent) return send(res, 502, { error: 'ai_error' });
    res.end('\n\n[[ERRORE]] Il tutor ha avuto un problema, riprova.');
  }
}).listen(PORT, () => console.log('tutor on', PORT));
