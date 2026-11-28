// Вход через HiMeet (SSO). Включается переменной окружения ADS_AUTH=hm.
// Без неё доска работает как раньше: телефон + SMS (болванка для продажи).
import { q, tx } from './db.js';
import { env, sha256, randomToken, nowSql, plusDaysSql, HttpError, rateLimit } from './util.js';

export const hmOnly = env('ADS_AUTH', 'phone') === 'hm';

const HIMEET_API = env('HIMEET_API', 'https://api.himeet.online').replace(/\/+$/, '');
const HIMEET_SITE = env('HIMEET_SITE', 'https://himeet.online');
const COOKIE = 'ads_session';
const SESSION_DAYS = Number(env('SESSION_TTL_DAYS', '30'));

function sessionCookie(token, maxAge) {
  const secure = env('APP_ENV', 'development') === 'production' ? '; Secure' : '';
  return COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + secure;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function failPage(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<body style="font-family:system-ui,sans-serif;padding:32px;max-width:520px;margin:auto;line-height:1.5">'
    + '<h2>Вход через HiMeet не удался</h2><p>' + esc(text) + '</p>'
    + '<p><a href="' + esc(HIMEET_SITE) + '">Открыть HiMeet</a></p></body>');
}

async function verifyPass(t) {
  let r;
  try {
    r = await fetch(HIMEET_API + '/api/sso/verify?t=' + encodeURIComponent(t), { signal: AbortSignal.timeout(8000) });
  } catch {
    throw new HttpError(502, 'HiMeet сейчас недоступен, попробуйте позже');
  }
  if (!r.ok) throw new HttpError(401, 'Пропуск недействителен или устарел. Откройте доску из HiMeet заново');
  const j = await r.json().catch(() => ({}));
  const id = String(j && j.id ? j.id : '').trim();
  if (!/^[A-Za-z0-9:_.\-]{3,100}$/.test(id)) throw new HttpError(401, 'HiMeet не подтвердил профиль');
  const name = String(j.name || '').replace(/[<>]/g, '').trim().slice(0, 60);
  return { id: id.toLowerCase(), name };
}

async function findOrCreate(hm) {
  const key = 'hm:' + hm.id; // кладём в users.phone (UNIQUE NOT NULL), реальный телефон не нужен
  return tx(async (c) => {
    const found = await c.query(
      'SELECT id, phone, display_name, role, is_blocked FROM users WHERE phone = $1 AND deleted_at IS NULL', [key]);
    if (found.rowCount) return found.rows[0];
    const created = await c.query(
      'INSERT INTO users(phone, display_name) VALUES ($1, $2) RETURNING id, phone, display_name, role, is_blocked',
      [key, hm.name || 'Пользователь HiMeet']);
    return created.rows[0];
  });
}

export const himeetRoutes = [
  // Какой режим входа у этой доски: фронт по нему решает, что показать.
  ['GET', '/api/auth/mode', async () => ({ ok: true, mode: hmOnly ? 'hm' : 'phone', himeet: hmOnly ? HIMEET_SITE : null })],

  // Точка входа из HiMeet: /sso?t=<одноразовый пропуск>
  ...(hmOnly ? [['GET', '/sso', async (ctx, res) => {
    try {
      if (!rateLimit('sso:' + ctx.ip, 30, 600000)) throw new HttpError(429, 'Слишком много попыток, подождите несколько минут');
      const t = String(ctx.query.t || '');
      if (!/^[a-f0-9]{48}$/.test(t)) throw new HttpError(400, 'Нет пропуска. Откройте доску из HiMeet');
      const hm = await verifyPass(t);
      const user = await findOrCreate(hm);
      if (user.is_blocked) throw new HttpError(403, 'Аккаунт заблокирован');

      const token = randomToken();
      await q('INSERT INTO sessions(token_hash, user_id, user_agent, expires_at) VALUES ($1, $2, $3, $4)',
        [sha256(token), user.id, String(ctx.headers['user-agent'] || '').slice(0, 200), plusDaysSql(SESSION_DAYS)]);
      // Фронт доски хранит вход в localStorage (ads.token.v1), поэтому кладём токен туда и идём на главную.
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': sessionCookie(token, SESSION_DAYS * 86400),
        'Cache-Control': 'no-store'
      });
      res.end('<!doctype html><meta charset="utf-8"><title>Вход…</title>'
        + '<script>try{localStorage.setItem("ads.token.v1","' + token + '")}catch(e){}location.replace("/")</script>'
        + '<noscript><a href="/">Продолжить</a></noscript>');
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      failPage(res, e.status || 500, e.status ? e.message : 'Внутренняя ошибка');
    }
  }]] : [])
];

// В режиме HiMeet вход по SMS отключаем, остальные маршруты auth.js остаются.
export function authRoutesFor(authRoutes) {
  if (!hmOnly) return authRoutes;
  const blocked = new Set(['/api/auth/phone/request', '/api/auth/phone/verify']);
  const stub = async () => { throw new HttpError(403, 'Вход на доску выполняется через профиль HiMeet'); };
  return authRoutes.map((r) => (blocked.has(r[1]) ? [r[0], r[1], stub] : r));
}
