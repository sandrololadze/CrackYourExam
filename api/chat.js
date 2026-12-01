// AI via Vercel AI Gateway. Geen API-key nodig: Vercel geeft elke aanroep een
// tijdelijk OIDC-token mee in de header x-vercel-oidc-token.
const GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1/chat/completions';
const MODEL = 'mistral/mistral-small';
const FALLBACK_MODELS = ['openai/gpt-4.1-mini', 'openai/gpt-4o-mini'];
const MAX_TOKENS_LIMIT = 8000;
const MAX_CHARS = 400000;

const fail = (res, status, message) => res.status(status).json({ error: { message } });

// Alleen aanroepen vanaf de site zelf, zodat andere sites het AI-tegoed niet gebruiken.
function isSameOrigin(req) {
  try {
    return new URL(req.headers.origin).host === (req.headers['x-forwarded-host'] || req.headers.host);
  } catch {
    return false;
  }
}

// Zet Anthropic-blokken (afbeelding, pdf) om naar de vorm die de gateway verwacht.
function convertPart(part) {
  if (typeof part === 'string') return { type: 'text', text: part };
  const src = part?.source;
  if (part?.type === 'image' && src?.data) {
    return { type: 'image_url', image_url: { url: `data:${src.media_type};base64,${src.data}` } };
  }
  if (part?.type === 'document' && src?.data) {
    return {
      type: 'file',
      file: { data: src.data, media_type: src.media_type || 'application/pdf', filename: 'document.pdf' }
    };
  }
  return part?.text ? { type: 'text', text: part.text } : null;
}

function convertMessage(m) {
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
  if (typeof m.content === 'string') {
    return m.content.trim() ? { role: m.role, content: m.content } : null;
  }
  if (!Array.isArray(m.content)) return null;
  const parts = m.content.map(convertPart).filter(Boolean);
  return parts.length ? { role: m.role, content: parts } : null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return fail(res, 405, 'Method not allowed');
  if (!isSameOrigin(req)) return fail(res, 403, 'Niet toegestaan.');

  const token = req.headers['x-vercel-oidc-token'];
  if (!token) return fail(res, 500, 'De AI is niet verbonden op de server.');

  try {
    const { system, messages, max_tokens } = req.body || {};
    const converted = Array.isArray(messages) ? messages.map(convertMessage).filter(Boolean) : [];
    if (!converted.length) return fail(res, 400, 'Geen vraag meegegeven.');
    if (typeof system === 'string' && system.trim()) {
      converted.unshift({ role: 'system', content: system });
    }

    const textLength = converted.reduce((n, m) => n + (typeof m.content === 'string'
      ? m.content.length
      : m.content.reduce((k, p) => k + (p.text?.length || 0), 0)), 0);
    if (textLength > MAX_CHARS) return fail(res, 413, 'De tekst is te lang voor de AI.');

    const requested = Number(max_tokens);
    const limit = requested > 0 ? Math.min(Math.floor(requested), MAX_TOKENS_LIMIT) : 1000;

    const upstream = await fetch(GATEWAY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: MODEL, models: FALLBACK_MODELS, max_tokens: limit, messages: converted })
    });
    const data = await upstream.json().catch(() => null);

    if (!upstream.ok || !data || data.error) {
      console.error('AI Gateway', upstream.status, JSON.stringify(data?.error || null));
      if (upstream.status === 402) return fail(res, 402, 'Het AI-tegoed is op.');
      if (upstream.status === 429) return fail(res, 429, 'Het is even te druk. Probeer over een minuutje opnieuw.');
      return fail(res, 502, 'De AI antwoordt niet. Probeer het later opnieuw.');
    }

    // De pagina verwacht een antwoord in Anthropic-vorm
    const text = data.choices?.[0]?.message?.content || '';
    return res.status(200).json({ content: [{ type: 'text', text }] });
  } catch (err) {
    console.error('chat', err);
    return fail(res, 500, 'Er ging iets mis op de server.');
  }
}
