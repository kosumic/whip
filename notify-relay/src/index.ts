/// <reference types="@cloudflare/workers-types" />
import { AGENT_NOTIFICATION_THREAD_ID, AGENT_PUSH_CHANNEL_ID } from '../../src/lib/notificationChannels';
export type RelayEnv = NotifyEnv & { EXPO_ACCESS_TOKEN?: string };
declare const crypto: import('@cloudflare/workers-types').Crypto;

const ID = /^[a-zA-Z0-9_-]{16,64}$/;
const TOKEN = /^[a-zA-Z0-9_-]{43,64}$/;
const EXPO_TOKEN = /^(?:ExponentPushToken|ExpoPushToken)\[[a-zA-Z0-9_-]+\]$/;
const MAX_BYTES = 3072;
const EXPO_ORIGIN = 'https://exp.host/--/api/v2/push';
const DAY = 86_400;
const REGISTRATION_TTL = 120;
const REGISTRATION_PUSH_LIMIT = 6;
const REGISTRATION_IP_LIMIT = 60;
const REGISTRATION_WINDOW = 60;
const DEVICE_MESSAGE_LIMIT = 10;
const DEVICE_MESSAGE_WINDOW_MS = 60_000;
const PREVIEW_TITLE_BYTES = 160;
const PREVIEW_BODY_BYTES = 320;
const GENERIC_TITLE = 'Whip';
const GENERIC_BODY = 'An agent has an update. Open Whip to view it.';
interface Device {
  id: string;
  owner_hash: string;
  route_hash: string | null;
  expo_token: string | null;
  host_id: string;
  key_id: string;
}
interface Header {
  version: number;
  host_id: string;
  device_id: string;
  key_id: string;
  event_id: string;
  issued_at: number;
}
interface Envelope {
  header: Header;
  enc: string;
  ciphertext: string;
}
interface NotificationPreview {
  title: string;
  body: string;
}

function previewText(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || !value.trim() ||
      new TextEncoder().encode(value).byteLength > maxBytes ||
      /\p{Cc}/u.test(value)) reject(400);
  return value;
}

function notificationPreview(value: unknown): NotificationPreview | undefined {
  if (value === undefined) return undefined;
  const fields = object(value);
  return {
    title: previewText(fields.title, PREVIEW_TITLE_BYTES),
    body: previewText(fields.body, PREVIEW_BODY_BYTES),
  };
}
interface Ticket {
  status: string;
  id?: string;
  details?: { error?: string };
}

function providerTicket(value: unknown): Ticket {
  const fields = object(value);
  if (typeof fields.status !== 'string')
    throw new Error('Invalid push response');
  const details = fields.details ? object(fields.details) : {};
  return {
    status: fields.status,
    id: typeof fields.id === 'string' ? fields.id : undefined,
    details:
      typeof details.error === 'string' ? { error: details.error } : undefined,
  };
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
class HttpError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super('Request rejected');
  }
}
function reject(status: number): never {
  throw new HttpError(status);
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject(400);
  return value as Record<string, unknown>;
}
function string(value: unknown, pattern = ID): string {
  if (typeof value !== 'string' || !pattern.test(value)) reject(400);
  return value;
}
async function body(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) reject(400);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) {
        await reader.cancel();
        reject(413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return object(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return reject(400);
  }
}
async function hash(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
    ),
  )
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}
function bearer(request: Request): string {
  const value = request.headers.get('Authorization')?.replace(/^Bearer /, '');
  return string(value, TOKEN);
}
async function equalSecret(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([hash(a), hash(b)]);
  return crypto.subtle.timingSafeEqual(
    new TextEncoder().encode(left),
    new TextEncoder().encode(right),
  );
}
function envelope(value: Record<string, unknown>): Envelope {
  const h = object(value.header);
  const now = Math.floor(Date.now() / 1000);
  if (
    h.version !== 1 ||
    typeof h.issued_at !== 'number' ||
    !Number.isSafeInteger(h.issued_at) ||
    h.issued_at < now - DAY ||
    h.issued_at > now + 300
  )
    reject(400);
  return {
    header: {
      version: 1,
      host_id: string(h.host_id),
      device_id: string(h.device_id),
      key_id: string(h.key_id),
      event_id: string(h.event_id),
      issued_at: h.issued_at,
    },
    enc: string(value.enc, /^[a-zA-Z0-9_-]{43}$/),
    ciphertext: string(value.ciphertext, /^[a-zA-Z0-9_-]{1387}$/),
  };
}
async function expo(
  env: RelayEnv,
  endpoint: string,
  value: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${EXPO_ORIGIN}/${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(env.EXPO_ACCESS_TOKEN
        ? { Authorization: `Bearer ${env.EXPO_ACCESS_TOKEN}` }
        : {}),
    },
    body: JSON.stringify(value),
    signal: AbortSignal.timeout(2500),
    // Workers supports manual/follow, but throws for the Fetch standard's
    // "error" mode. Reject 3xx below without forwarding provider credentials.
    redirect: 'manual',
  });
  if (!response.ok) {
    // Provider status is safe to record; request/response bodies contain routing
    // tokens or verification proofs and must never enter Worker logs.
    console.warn(JSON.stringify({ event: 'push-provider-http-error', endpoint, status: response.status }));
    if (response.status === 401 || response.status === 403)
      throw new HttpError(503, 'PUSH_PROVIDER_AUTH_FAILED');
    throw new Error('Push provider unavailable');
  }
  return object(await response.json());
}
async function register(
  request: Request,
  env: RelayEnv,
  id: string,
): Promise<Response> {
  const ownerHash = await hash(bearer(request));
  const existing = await env.DB.prepare('SELECT * FROM devices WHERE id = ?')
    .bind(id)
    .first<Device>();
  if (request.method === 'DELETE') {
    if (existing && !(await equalSecret(existing.owner_hash, ownerHash)))
      reject(403);
    // Tombstone retains ownership; another client cannot claim a revoked route.
    // Keep cancellation atomic with activation, including a previously pending device.
    await env.DB.batch([
      env.DB.prepare(
        'DELETE FROM pending_registrations WHERE id = ? AND owner_hash = ?',
      ).bind(id, ownerHash),
      env.DB.prepare(
        'UPDATE devices SET route_hash = NULL, expo_token = NULL WHERE id = ? AND owner_hash = ?',
      ).bind(id, ownerHash),
      env.DB.prepare(
        'DELETE FROM deliveries WHERE device_id = ? AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND owner_hash = ?)',
      ).bind(id, id, ownerHash),
    ]);
    return json({ ok: true });
  }
  if (existing && !(await equalSecret(existing.owner_hash, ownerHash)))
    reject(403);
  const input = await body(request);
  const now = Math.floor(Date.now() / 1000);
  if (request.method === 'POST') {
    const challengeHash = await hash(string(input.challenge, TOKEN));
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO devices(id, owner_hash, route_hash, expo_token, host_id, key_id)
        SELECT id, owner_hash, route_hash, expo_token, host_id, key_id FROM pending_registrations
        WHERE id = ? AND owner_hash = ? AND challenge_hash = ? AND expires_at > ?
        ON CONFLICT(id) DO UPDATE SET route_hash = excluded.route_hash, expo_token = excluded.expo_token,
        host_id = excluded.host_id, key_id = excluded.key_id WHERE devices.owner_hash = excluded.owner_hash`,
      ).bind(id, ownerHash, challengeHash, now),
      env.DB.prepare(
        'DELETE FROM pending_registrations WHERE id = ? AND owner_hash = ? AND challenge_hash = ? AND expires_at > ?',
      ).bind(id, ownerHash, challengeHash, now),
    ]);
    if (!results[0].meta.changes) reject(403);
    return json({ ok: true });
  }
  // Older apps must fail explicitly instead of enabling an unverified route.
  if (input.protocol !== 2)
    return json({ error: 'Update Whip to enable push' }, 426);
  const token = string(input.expo_token, EXPO_TOKEN);
  const routeHash = await hash(string(input.route_token, TOKEN));
  const hostId = string(input.host_id);
  const keyId = string(input.key_id);
  await registrationBudget(
    env,
    `ip:${await hash(request.headers.get('CF-Connecting-IP') || 'unknown')}`,
    now,
    REGISTRATION_IP_LIMIT,
  );
  const tokenHash = await hash(token);
  await registrationBudget(
    env,
    `push:${tokenHash}`,
    now,
    REGISTRATION_PUSH_LIMIT,
  );
  const challenge = btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  )
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
  const challengeHash = await hash(challenge);
  const pending = await env.DB.prepare(
    `INSERT INTO pending_registrations(id, owner_hash, route_hash, expo_token, host_id, key_id, challenge_hash, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
    route_hash = excluded.route_hash, expo_token = excluded.expo_token, host_id = excluded.host_id,
    key_id = excluded.key_id, challenge_hash = excluded.challenge_hash, expires_at = excluded.expires_at
    WHERE pending_registrations.owner_hash = excluded.owner_hash AND pending_registrations.expires_at <= ?`,
  )
    .bind(
      id,
      ownerHash,
      routeHash,
      token,
      hostId,
      keyId,
      challengeHash,
      now + REGISTRATION_TTL,
      now,
    )
    .run();
  if (!pending.meta.changes) reject(409);
  try {
    const attempt = await reserveAttempt(env, tokenHash, crypto.randomUUID()).run();
    if (!attempt.meta.changes) reject(429);
    const reply = await expo(env, 'send', {
      to: token,
      title: 'Whip',
      body: 'Setting up push notifications.',
      priority: 'high',
      ttl: REGISTRATION_TTL,
      data: { whip_notify_registration: { device_id: id, challenge } },
    });
    const ticket = providerTicket(reply.data);
    if (ticket.status !== 'ok' || !ticket.id) {
      console.warn(JSON.stringify({ event: 'push-verification-ticket-error', deviceNotRegistered: ticket.details?.error === 'DeviceNotRegistered' }));
      if (ticket.details?.error === 'DeviceNotRegistered') reject(410);
      throw new Error('Push provider rejected verification');
    }
    // The proof is sent only through push, never returned to the HTTP caller.
    return json(
      { verification_required: true, expires_at: now + REGISTRATION_TTL },
      202,
    );
  } catch (error) {
    console.warn(JSON.stringify({ event: 'push-verification-failed', timeout: error instanceof Error && error.name === 'TimeoutError' }));
    await env.DB.prepare(
      'DELETE FROM pending_registrations WHERE id = ? AND owner_hash = ? AND challenge_hash = ?',
    )
      .bind(id, ownerHash, challengeHash)
      .run();
    if (error instanceof HttpError) throw error;
    return json({ error: 'Push provider unavailable' }, 503);
  }
}

async function registrationBudget(
  env: RelayEnv,
  key: string,
  now: number,
  limit: number,
): Promise<void> {
  const result = await env.DB.prepare(
    `INSERT INTO registration_budgets(key, attempts, expires_at) VALUES (?, 1, ?)
    ON CONFLICT(key) DO UPDATE SET
    attempts = CASE WHEN expires_at <= ? THEN 1 ELSE attempts + 1 END,
    expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
    WHERE expires_at <= ? OR attempts < ?`,
  )
    .bind(key, now + REGISTRATION_WINDOW, now, now, now, limit)
    .run();
  if (!result.meta.changes) reject(429);
}

function reserveAttempt(
  env: RelayEnv,
  tokenHash: string,
  attemptId: string,
  event?: Header,
): D1PreparedStatement {
  const now = Date.now();
  // Setup and delivery share one rolling budget. Never refund a failed send,
  // since an ambiguous provider response may still have delivered the push.
  return env.DB.prepare(
    `INSERT INTO device_message_attempts(token_hash, attempt_id, attempted_at)
    SELECT ?1, ?2, ?3 WHERE NOT EXISTS (
      SELECT 1 FROM deliveries WHERE device_id = ?6 AND event_id = ?7
    ) AND (
      SELECT COUNT(*) FROM device_message_attempts
      WHERE token_hash = ?1 AND attempted_at > ?4
    ) < ?5`,
  ).bind(
    tokenHash, attemptId, now, now - DEVICE_MESSAGE_WINDOW_MS, DEVICE_MESSAGE_LIMIT,
    event?.device_id ?? null, event?.event_id ?? null,
  );
}

async function reserveDelivery(env: RelayEnv, h: Header, tokenHash: string): Promise<boolean> {
  const attemptId = crypto.randomUUID();
  // Check duplicates in the same transaction so they succeed even at the cap.
  // Only this attempt can create a delivery, leaving throttled events retryable.
  const [existing, attempt] = await env.DB.batch([
    env.DB.prepare('SELECT 1 FROM deliveries WHERE device_id = ? AND event_id = ?')
      .bind(h.device_id, h.event_id),
    reserveAttempt(env, tokenHash, attemptId, h),
    env.DB.prepare(
      `INSERT INTO deliveries(device_id, event_id, expires_at, token_hash)
      SELECT ?, ?, ?, token_hash FROM device_message_attempts
      WHERE token_hash = ? AND attempt_id = ?`,
    ).bind(h.device_id, h.event_id, h.issued_at + DAY + 300, tokenHash, attemptId),
  ]);
  if (existing.results.length) return false;
  if (!attempt.meta.changes) reject(429);
  return true;
}

async function push(request: Request, env: RelayEnv): Promise<Response> {
  const input = await body(request);
  const payload = envelope(input);
  const preview = notificationPreview(input.preview);
  const h = payload.header;
  const routeHash = await hash(bearer(request));
  const device = await env.DB.prepare(
    'SELECT * FROM devices WHERE id = ? AND route_hash = ?',
  )
    .bind(h.device_id, routeHash)
    .first<Device>();
  if (
    !device?.expo_token ||
    device.host_id !== h.host_id ||
    device.key_id !== h.key_id
  )
    reject(403);
  if (!(await env.LIMITER.limit({ key: `device:${device.id}` })).success)
    reject(429);
  const tokenHash = await hash(device.expo_token);
  if (!(await reserveDelivery(env, h, tokenHash)))
    return json({ ok: true, duplicate: true });
  try {
    const reply = await expo(env, 'send', {
      to: device.expo_token,
      title: preview?.title ?? GENERIC_TITLE,
      body: preview?.body ?? GENERIC_BODY,
      sound: 'default',
      priority: 'high',
      channelId: AGENT_PUSH_CHANNEL_ID,
      threadId: AGENT_NOTIFICATION_THREAD_ID,
      ttl: Math.max(
        1,
        Math.min(DAY, h.issued_at + DAY - Math.floor(Date.now() / 1000)),
      ),
      data: { whip_notify: payload },
    });
    const ticket = providerTicket(reply.data);
    if (ticket.status !== 'ok' || typeof ticket.id !== 'string') {
      if (ticket.details?.error === 'DeviceNotRegistered') {
        await env.DB.prepare(
          'UPDATE devices SET expo_token = NULL WHERE id = ? AND expo_token = ?',
        )
          .bind(device.id, device.expo_token)
          .run();
        return json({ error: 'Device unregistered' }, 410);
      }
      throw new Error('Push provider rejected message');
    }
    await env.DB.prepare(
      'UPDATE deliveries SET ticket = ? WHERE device_id = ? AND event_id = ?',
    )
      .bind(ticket.id, device.id, h.event_id)
      .run();
    return json({ ok: true }, 202);
  } catch (error) {
    await env.DB.prepare(
      'DELETE FROM deliveries WHERE device_id = ? AND event_id = ?',
    )
      .bind(device.id, h.event_id)
      .run();
    if (error instanceof HttpError) throw error;
    return json({ error: 'Push provider unavailable' }, 503);
  }
}
export async function handleRequest(
  request: Request,
  env: RelayEnv,
): Promise<Response> {
  try {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/health')
      return json({ ok: true, protocol: 2, envelope: 1 });
    if (
      !(
        await env.LIMITER.limit({
          key: `ip:${request.headers.get('CF-Connecting-IP') || 'unknown'}`,
        })
      ).success
    )
      reject(429);
    if (request.method === 'POST' && path === '/v1/push')
      return await push(request, env);
    const match = /^\/v1\/devices\/([a-zA-Z0-9_-]{16,64})$/.exec(path);
    if (match && ['PUT', 'POST', 'DELETE'].includes(request.method))
      return await register(request, env, match[1]);
    return json({ error: 'Not found' }, 404);
  } catch (error) {
    return error instanceof HttpError
      ? json({ error: 'Request rejected', ...(error.code ? { code: error.code } : {}) }, error.status)
      : json({ error: 'Relay unavailable' }, 503);
  }
}

interface PendingReceipt {
  device_id: string;
  ticket: string;
  token_hash: string;
  expo_token: string | null;
}

export async function checkReceipts(env: RelayEnv): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const batch = await env.DB.batch<PendingReceipt>([
    env.DB.prepare(
      'DELETE FROM pending_registrations WHERE expires_at <= ?',
    ).bind(now),
    env.DB.prepare(
      'DELETE FROM registration_budgets WHERE expires_at <= ?',
    ).bind(now),
    env.DB.prepare(
      'DELETE FROM device_message_attempts WHERE attempted_at <= ?',
    ).bind(Date.now() - DEVICE_MESSAGE_WINDOW_MS),
    env.DB.prepare('DELETE FROM deliveries WHERE expires_at < ?').bind(now),
    env.DB.prepare(
      `SELECT deliveries.device_id, deliveries.ticket, deliveries.token_hash, devices.expo_token
      FROM deliveries JOIN devices ON devices.id = deliveries.device_id
      WHERE ticket IS NOT NULL LIMIT 1000`,
    ),
  ]);
  const pending = batch.at(-1)!.results;
  if (!pending.length) return;
  const reply = await expo(env, 'getReceipts', {
    ids: pending.map(r => r.ticket),
  });
  const receipts = object(reply.data);
  const completed: string[] = [];
  const revoked = new Map<string, string>();
  for (const row of pending) {
    if (!receipts[row.ticket]) continue;
    const ticket = providerTicket(receipts[row.ticket]);
    completed.push(row.ticket);
    if (
      ticket.details?.error === 'DeviceNotRegistered' &&
      row.expo_token &&
      !revoked.has(row.device_id) &&
      (await hash(row.expo_token)) === row.token_hash
    )
      revoked.set(row.device_id, row.expo_token);
  }
  if (!completed.length) return;
  // Match the observed token so a registration rotated during the Expo call survives.
  const updates: D1PreparedStatement[] = [];
  if (revoked.size) {
    updates.push(env.DB.prepare(
      `UPDATE devices SET expo_token = NULL
      WHERE (id, expo_token) IN (SELECT key, value FROM json_each(?))`,
    ).bind(JSON.stringify(Object.fromEntries(revoked))));
  }
  // Leave unanswered tickets pending for the next poll.
  updates.push(env.DB.prepare(
    'UPDATE deliveries SET ticket = NULL WHERE ticket IN (SELECT value FROM json_each(?))',
  ).bind(JSON.stringify(completed)));
  await env.DB.batch(updates);
}
export default {
  fetch: handleRequest,
  async scheduled(
    _controller: ScheduledController,
    env: RelayEnv,
  ): Promise<void> {
    await checkReceipts(env);
  },
} satisfies ExportedHandler<RelayEnv>;
