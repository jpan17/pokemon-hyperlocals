import { CREDENTIAL_SCHEME, HEX_KEY, RSVP_VALUES, MAIN_EVENTS, normalizeName, randomKey, toHex } from "../shared/accounts.js";

const encoder = new TextEncoder();
const SESSION_SECONDS = 24 * 60 * 60;

class ApiError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers }
  });
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

async function tokenHash(token) {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(token)));
}

function validName(value) {
  try {
    return normalizeName(value);
  } catch (error) {
    throw new ApiError(400, error.message);
  }
}

function validRsvp(value) {
  if (!RSVP_VALUES.includes(value)) {
    throw new ApiError(400, "Choose Yes, Maybe, or No for your RSVP.");
  }
  return value;
}

async function readJson(request) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ApiError(415, "Send an application/json request.");
  }
  if (!request.body) throw new ApiError(400, "A request body is required.");
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 4096) {
      await reader.cancel();
      throw new ApiError(413, "The request is too large.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  let data;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError(400, "The request must contain valid JSON.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ApiError(400, "The request must contain a JSON object.");
  }
  return data;
}

async function rateLimit(env, scope, identity, limit, seconds) {
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / seconds);
  const expires = (window + 1) * seconds;
  const bucket = await hmac(env.AUTH_SECRET, `rate:${scope}:${identity}:${window}`);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, attempts, expires_at) VALUES (?, 1, ?)
     ON CONFLICT(bucket) DO UPDATE SET attempts = attempts + 1 WHERE attempts < ?
     RETURNING attempts`
  ).bind(bucket, expires, limit).first();
  if (!row) {
    throw new ApiError(429, "Too many attempts. Please try again later.", {
      "Retry-After": String(expires - now)
    });
  }
}

async function createSession(env, user) {
  const token = randomKey();
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)"
  ).bind(await tokenHash(token), user.id, expiresAt).run();
  return { token, expiresAt, user: { id: user.id, name: user.name, rsvp: user.rsvp } };
}

function bearerToken(request) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("Authorization") ?? "");
  if (!match) throw new ApiError(401, "Please sign in again.");
  return match[1];
}

async function requireSession(request, env) {
  const hash = await tokenHash(bearerToken(request));
  const session = await env.DB.prepare(
    `SELECT users.id, users.name, users.rsvp, sessions.expires_at FROM sessions
     JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ? AND sessions.expires_at > ?`
  ).bind(hash, Math.floor(Date.now() / 1000)).first();
  if (!session) throw new ApiError(401, "Your session has expired. Please sign in again.");
  return session;
}

async function route(request, env, path) {
  if (!HEX_KEY.test(env.AUTH_SECRET ?? "")) {
    throw new ApiError(503, "The account service has not been configured yet.");
  }
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";

  if (path === "/health" && request.method === "GET") {
    await env.DB.prepare("SELECT 1").first();
    return json({ ready: true });
  }
  if (path === "/session" && request.method === "GET") {
    const session = await requireSession(request, env);
    return json({ user: { id: session.id, name: session.name, rsvp: session.rsvp }, expiresAt: session.expires_at });
  }
  if (path === "/attendees") {
    if (request.method !== "GET") {
      throw new ApiError(405, "Use GET for this endpoint.", { Allow: "GET" });
    }
    await requireSession(request, env);
    const { results } = await env.DB.prepare(
      "SELECT name FROM users WHERE rsvp = 'yes' ORDER BY name_key"
    ).all();
    return json({ attendees: results });
  }
  if (path === "/profile") {
    if (request.method !== "POST") {
      throw new ApiError(405, "Use POST for this endpoint.", { Allow: "POST" });
    }
    const session = await requireSession(request, env);
    await rateLimit(env, "profile", session.id, 60, 3600);
    const data = await readJson(request);
    const rsvp = validRsvp(data.rsvp);
    if (data.confirmRegistrationRemoval !== undefined && typeof data.confirmRegistrationRemoval !== "boolean") {
      throw new ApiError(400, "Choose whether to confirm removal of your main-event registrations.");
    }
    const confirmed = data.confirmRegistrationRemoval === true ? 1 : 0;
    const [updated] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE users SET rsvp = ? WHERE id = ?
         AND (? <> 'no' OR ? = 1 OR NOT EXISTS (
           SELECT 1 FROM event_registrations WHERE user_id = ?
         )) RETURNING id, name, rsvp`
      ).bind(rsvp, session.id, rsvp, confirmed, session.id),
      env.DB.prepare(
        "DELETE FROM event_registrations WHERE user_id = ? AND ? = 'no' AND ? = 1"
      ).bind(session.id, rsvp, confirmed)
    ]);
    const user = updated.results[0];
    if (!user) {
      const existing = await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(session.id).first();
      if (!existing) throw new ApiError(401, "Please sign in again.");
      throw new ApiError(409, "Changing your RSVP to No will remove your main-event registrations. Please confirm to continue.");
    }
    return json({ user });
  }
  if (path === "/registrations") {
    if (request.method !== "GET") {
      throw new ApiError(405, "Use GET for this endpoint.", { Allow: "GET" });
    }
    const session = await requireSession(request, env);
    const { results } = await env.DB.prepare(
      "SELECT event FROM event_registrations WHERE user_id = ? ORDER BY event"
    ).bind(session.id).all();
    return json({ events: results.map(({ event }) => event) });
  }
  if (path.startsWith("/events/")) {
    const event = path.slice("/events/".length);
    if (!MAIN_EVENTS.includes(event)) throw new ApiError(404, "This main event does not exist.");
    if (!["GET", "POST"].includes(request.method)) {
      throw new ApiError(405, "Use GET or POST for this endpoint.", { Allow: "GET, POST" });
    }
    const session = await requireSession(request, env);
    if (request.method === "POST") {
      await rateLimit(env, "event-registration", session.id, 60, 3600);
      const data = await readJson(request);
      if (typeof data.registered !== "boolean") {
        throw new ApiError(400, "Choose whether to register for this event.");
      }
      if (data.registered) {
        const registration = await env.DB.prepare(
          `INSERT INTO event_registrations (user_id, event)
           SELECT id, ? FROM users WHERE id = ? AND rsvp IN ('yes', 'maybe')
           ON CONFLICT(user_id, event) DO UPDATE SET event = excluded.event
           RETURNING event`
        ).bind(event, session.id).first();
        if (!registration) {
          throw new ApiError(403, "You need to update your RSVP to Yes or Maybe on your Profile in order to register for this main event.");
        }
      } else {
        await env.DB.prepare("DELETE FROM event_registrations WHERE user_id = ? AND event = ?")
          .bind(session.id, event).run();
      }
      return json({ event, registered: data.registered });
    }
    const registration = await env.DB.prepare(
      "SELECT event FROM event_registrations WHERE user_id = ? AND event = ?"
    ).bind(session.id, event).first();
    const { results } = await env.DB.prepare(
      `SELECT users.name FROM event_registrations JOIN users ON users.id = event_registrations.user_id
       WHERE event_registrations.event = ? ORDER BY users.name_key`
    ).bind(event).all();
    return json({ event, registered: registration !== null, rsvp: session.rsvp, attendees: results });
  }
  if (path === "/logout" && request.method === "POST") {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(await tokenHash(bearerToken(request))).run();
    return json({ signedOut: true });
  }
  if (!["/challenge", "/signup", "/login"].includes(path)) {
    throw new ApiError(404, "This account endpoint does not exist.");
  }
  if (request.method !== "POST") {
    throw new ApiError(405, "Use POST for this endpoint.", { Allow: "POST" });
  }

  const data = await readJson(request);
  const { name, nameKey } = validName(data.name);
  await rateLimit(env, path, ip, path === "/challenge" ? 120 : 60, path === "/signup" ? 3600 : 900);

  if (path === "/challenge") {
    const user = await env.DB.prepare("SELECT client_salt FROM users WHERE name_key = ?").bind(nameKey).first();
    // Unknown names get a stable, indistinguishable salt rather than an existence flag.
    const salt = user?.client_salt ?? await hmac(env.AUTH_SECRET, `unknown-name:${nameKey}`);
    return json({ salt, scheme: CREDENTIAL_SCHEME });
  }
  if (data.scheme !== CREDENTIAL_SCHEME || typeof data.credential !== "string" || !HEX_KEY.test(data.credential)) {
    throw new ApiError(400, "Invalid sign-in credential. Please reload the page and try again.");
  }
  if (path === "/signup") {
    // Older deployed signup screens omit RSVP; preserve that as unset, not an attendance choice.
    const rsvp = data.rsvp === undefined ? null : validRsvp(data.rsvp);
    if (typeof data.salt !== "string" || !HEX_KEY.test(data.salt)) {
      throw new ApiError(400, "Invalid account salt. Please reload the page and try again.");
    }
    const id = crypto.randomUUID();
    const storageSalt = randomKey();
    const hash = await hmac(env.AUTH_SECRET, `credential:${storageSalt}:${data.credential}`);
    const user = await env.DB.prepare(
      `INSERT INTO users (id, name, name_key, client_salt, storage_salt, credential_hash, created_at, rsvp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(name_key) DO NOTHING RETURNING id, name, rsvp`
    ).bind(id, name, nameKey, data.salt, storageSalt, hash, Math.floor(Date.now() / 1000), rsvp).first();
    if (!user) throw new ApiError(409, "That name is already registered. Add a surname or initial, or sign in.");
    return json(await createSession(env, user), 201);
  }

  await rateLimit(env, "login-name", nameKey, 20, 900);
  const user = await env.DB.prepare(
    "SELECT id, name, rsvp, storage_salt, credential_hash FROM users WHERE name_key = ?"
  ).bind(nameKey).first();
  const hash = await hmac(env.AUTH_SECRET, `credential:${user?.storage_salt ?? "unknown"}:${data.credential}`);
  const expected = user?.credential_hash ?? "0".repeat(64);
  if (!crypto.subtle.timingSafeEqual(encoder.encode(hash), encoder.encode(expected)) || !user) {
    throw new ApiError(401, "The name or favorite Pokemon didn't match.");
  }
  return json(await createSession(env, user));
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const path = new URL(request.url).pathname;
    if (!env.ALLOWED_ORIGIN || (origin !== env.ALLOWED_ORIGIN && !(path === "/health" && !origin))) {
      return json({ error: "This website is not allowed to use the account service." }, 403);
    }
    const cors = origin ? {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Expose-Headers": "Retry-After",
      Vary: "Origin"
    } : {};
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      const response = await route(request, env, path);
      for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
      return response;
    } catch (error) {
      if (error instanceof ApiError) {
        return json({ error: error.message }, error.status, { ...cors, ...error.headers });
      }
      console.error("Account service failure", { path, type: error instanceof Error ? error.name : "Unknown" });
      return json({ error: "The account service is unavailable. Please try again later." }, 500, cors);
    }
  },
  async scheduled(_event, env, context) {
    const now = Math.floor(Date.now() / 1000);
    context.waitUntil(env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
      env.DB.prepare("DELETE FROM rate_limits WHERE expires_at <= ?").bind(now)
    ]));
  }
};
