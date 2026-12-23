// Función serverless de Vercel: guarda y devuelve los datos CIFRADOS (canales, favoritos, historial) de cada clave de sincronización.
// El cifrado y el descifrado ocurren en el dispositivo; aquí solo llega un bloque ilegible.
//
//   GET  /api/sync                                              -> { configured }  (comprobación)
//   POST /api/sync { action: 'register', user, auth }           -> cualquiera puede crear su cuenta
//   POST /api/sync { action: 'pull', user, auth }              -> { rev, blob, at }
//   POST /api/sync { action: 'push', user, auth, blob, baseRev } -> { rev } | 409 { rev }
//
// `user` y `auth` se derivan en el dispositivo de la clave de sincronización (SHA-256 con sales distintas);
// la clave nunca llega al servidor. El servidor solo guarda el SHA-256 de `auth`.
// Almacenamiento: Upstash Redis (integración de Vercel), vía su API REST. Las claves empiezan por
// «tub:», así que puede compartir base de datos con las demás apps sin mezclarse.

// Variables de la base de datos. Al conectar Upstash a un segundo proyecto, Vercel puede ponerles
// un prefijo propio (p. ej. NOMINAS_KV_REST_API_URL o STORAGE_REST_API_URL), así que se busca
// cualquier par …REST_API_URL / …REST_API_TOKEN (o …REDIS_REST_URL / …REDIS_REST_TOKEN).
function findRedisEnv(env = process.env) {
  const known = [['KV_REST_API_URL', 'KV_REST_API_TOKEN'], ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']];
  for (const [u, t] of known) if (env[u] && env[t]) return { url: env[u], token: env[t] };
  for (const k of Object.keys(env)) {
    const m = k.match(/^(.*)(REST_API_URL|REDIS_REST_URL)$/);
    if (!m || !/^https:\/\//.test(env[k] || '')) continue;
    const tk = m[1] + m[2].replace('URL', 'TOKEN');
    if (env[tk]) return { url: env[k], token: env[tk] };
  }
  return { url: null, token: null };
}
const { url: REDIS_URL, token: REDIS_TOKEN } = findRedisEnv();
const MAX_BLOB = 2 * 1024 * 1024;
const MAX_FAILS = 10;               // claves incorrectas por cuenta y conexión…
const FAIL_WINDOW_S = 15 * 60;      // …cada 15 minutos
const MAX_FAILS_ALL = 200;          // claves incorrectas por cuenta, sumando todas las conexiones…
const FAIL_ALL_WINDOW_S = 3600;     // …cada hora (al llegar, solo se frena a las conexiones desconocidas)
const KNOWN_TTL_S = 30 * 86400;     // una conexión que ya entró bien se recuerda 30 días…
const KNOWN_REFRESH_S = 86400;      // …y se renueva como mucho una vez al día
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_SIGNUPS_PER_IP = 5;
// Escritura condicionada a la revisión: evita pisar cambios de otro dispositivo.
const PUSH_SCRIPT = `
local rev = tonumber(redis.call('HGET', KEYS[1], 'rev') or '0')
if rev ~= tonumber(ARGV[1]) then return {0, rev} end
redis.call('HSET', KEYS[1], 'blob', ARGV[2], 'rev', rev + 1, 'at', ARGV[3])
return {1, rev + 1}`;

async function redis(...command) {
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error);
  return json.result;
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Dirección de quien llama (la pone Vercel, no se puede falsear). En IPv6 cada conexión tiene un
// bloque /64 entero, así que se usa solo ese prefijo: cambiar de dirección dentro de él no cuenta como otra.
function clientIp(req) {
  let ip = String(req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || 'desconocida').split(',')[0].trim().toLowerCase();
  ip = ip.replace(/^::ffff:(?=\d+\.)/, '');
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const full = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return `${full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// Todo en un paso, para que muchas peticiones a la vez no se salten el límite. 1: correcta;
// 0: incorrecta; -1: demasiados intentos. El fallo de una conexión no se borra cuando entra otra.
const AUTH_SCRIPT = `
if tonumber(redis.call('GET', KEYS[2]) or '0') >= tonumber(ARGV[2]) then return -1 end
local ttl = redis.call('TTL', KEYS[3])
if ttl == -2 and tonumber(redis.call('GET', KEYS[4]) or '0') >= tonumber(ARGV[4]) then return -1 end
if redis.call('HGET', KEYS[1], 'verifier') == ARGV[1] then
  if ttl < tonumber(ARGV[7]) then redis.call('SET', KEYS[3], '1', 'EX', ARGV[6]) end
  return 1
end
if redis.call('INCR', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], ARGV[3]) end
if redis.call('INCR', KEYS[4]) == 1 then redis.call('EXPIRE', KEYS[4], ARGV[5]) end
return 0`;

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  // Comprobación (abrir /api/sync en el navegador): dice si hay base de datos.
  if (req.method === 'GET') return res.status(200).json({ configured: !!(REDIS_URL && REDIS_TOKEN) });
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  if (!REDIS_URL || !REDIS_TOKEN) return res.status(503).json({ error: 'not-configured' });

  let body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const { action, user, auth } = body;
  if (!HEX64.test(user || '') || !HEX64.test(auth || '')) return res.status(400).json({ error: 'bad-request' });

  const key = `tub:acct:${user}`;

  try {
    const verifier = await sha256hex(auth);

    if (action === 'register') {
      // Límite de cinco cuentas nuevas por IP cada 24 horas.
      const ip = String(req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || 'desconocida').split(',')[0].trim();
      const ipKey = `tub:signup:${await sha256hex(ip)}`;
      const signups = Number(await redis('GET', ipKey)) || 0;
      if (await redis('HGET', key, 'verifier')) return res.status(409).json({ error: 'exists' });
      if (signups >= MAX_SIGNUPS_PER_IP) return res.status(429).json({ error: 'too-many' });
      const created = await redis('HSETNX', key, 'verifier', verifier);
      if (!created) return res.status(409).json({ error: 'exists' });
      if ((Number(await redis('INCR', ipKey)) || 0) === 1) await redis('EXPIRE', ipKey, 86400);
      await redis('HSET', key, 'rev', 0, 'created', Date.now());
      return res.status(200).json({ rev: 0 });
    }

    // Clave de sincronización, con límite de intentos por conexión y global (ver AUTH_SCRIPT).
    const ip = (await sha256hex(`${user}:${clientIp(req)}`)).slice(0, 32);
    const result = Number(await redis('EVAL', AUTH_SCRIPT, 4,
      key, `tub:fail:${user}:${ip}`, `tub:known:${user}:${ip}`, `tub:failall:${user}`,
      verifier, MAX_FAILS, FAIL_WINDOW_S, MAX_FAILS_ALL, FAIL_ALL_WINDOW_S, KNOWN_TTL_S, KNOWN_TTL_S - KNOWN_REFRESH_S));
    if (result === -1) return res.status(429).json({ error: 'too-many' });
    if (result !== 1) return res.status(401).json({ error: 'auth' }); // mismo error si no existe: no revela usuarios

    if (action === 'pull') {
      const [rev, blob, at] = await redis('HMGET', key, 'rev', 'blob', 'at');
      return res.status(200).json({ rev: Number(rev) || 0, blob: blob || null, at: Number(at) || null });
    }

    if (action === 'push') {
      const { blob, baseRev } = body;
      if (typeof blob !== 'string' || !blob || blob.length > MAX_BLOB || !Number.isInteger(baseRev)) {
        return res.status(400).json({ error: 'bad-request' });
      }
      const [ok, rev] = await redis('EVAL', PUSH_SCRIPT, 1, key, baseRev, blob, Date.now());
      if (!ok) return res.status(409).json({ error: 'conflict', rev });
      return res.status(200).json({ rev });
    }

    return res.status(400).json({ error: 'bad-action' });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: 'storage' });
  }
};
