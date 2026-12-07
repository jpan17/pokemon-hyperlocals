import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { after, before, test } from "node:test";
import { Miniflare } from "miniflare";
import { CREDENTIAL_SCHEME, deriveCredential, normalizeName, normalizePokemon, randomKey } from "../shared/accounts.js";

const origin = "https://event.example";
let mf;
let db;

before(async () => {
  mf = new Miniflare({
    modules: true,
    scriptPath: "backend/worker.js",
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    compatibilityDate: "2026-07-01",
    d1Databases: ["DB"],
    bindings: { AUTH_SECRET: "a".repeat(64), ALLOWED_ORIGIN: origin }
  });
  db = await mf.getD1Database("DB");
  const migrations = (await readdir("backend/migrations")).filter((file) => file.endsWith(".sql")).sort();
  for (const migration of migrations) {
    const schema = await readFile(`backend/migrations/${migration}`, "utf8");
    for (const statement of schema.split(";").filter((part) => part.trim())) {
      await db.prepare(statement).run();
    }
    if (migration === "0001_accounts.sql") {
      await db.prepare(
        `INSERT INTO users (id, name, name_key, client_salt, storage_salt, credential_hash, created_at)
         VALUES ('legacy', 'Legacy Trainer', 'legacy trainer', ?, ?, ?, 0)`
      ).bind("b".repeat(64), "c".repeat(64), "d".repeat(64)).run();
    }
  }
});

after(async () => { await mf?.dispose(); });

async function call(path, { data, token, ip = "192.0.2.1", requestOrigin = origin, body, contentType = "application/json" } = {}) {
  const response = await mf.dispatchFetch(`https://api.example${path}`, {
    method: data !== undefined || body !== undefined || path === "/logout" ? "POST" : "GET",
    headers: {
      Origin: requestOrigin,
      "CF-Connecting-IP": ip,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(data !== undefined || body !== undefined ? { "Content-Type": contentType } : {})
    },
    ...(data !== undefined ? { body: JSON.stringify(data) } : body !== undefined ? { body } : {})
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function signup(name, pokemon = "Testmon", rsvp = "yes") {
  const salt = randomKey();
  const credential = await deriveCredential(pokemon, salt);
  return {
    salt, credential,
    result: await call("/signup", { data: { name, salt, credential, scheme: CREDENTIAL_SCHEME, rsvp } })
  };
}

test("attendees return an empty list when no registered guests have RSVP Yes", async () => {
  const viewer = await signup("Empty Roster Viewer", "Testmon", "maybe");
  const roster = await call("/attendees", { token: viewer.result.body.token });
  assert.equal(roster.status, 200);
  assert.deepEqual(roster.body, { attendees: [] });
});

test("normalization preserves display names while matching case and spacing", () => {
  assert.deepEqual(normalizeName("  Test   Trainer "), { name: "Test Trainer", nameKey: "test trainer" });
  assert.equal(normalizePokemon("  TESTMON "), "testmon");
  assert.throws(() => normalizeName("\u0000"), /plain text/);
  assert.throws(() => normalizePokemon(" "), /between/);
});

test("signup uses distinct salts and non-replayable stored hashes; concurrent duplicate names are rejected", async () => {
  const first = await signup("Test Trainer");
  const second = await signup("Other Trainer");
  assert.equal(first.result.status, 201);
  assert.equal(second.result.status, 201);
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.credential, second.credential);
  const row = await db.prepare("SELECT * FROM users WHERE name_key = ?").bind("test trainer").first();
  assert.equal(row.name, "Test Trainer");
  assert.notEqual(row.credential_hash, first.credential);
  assert.notEqual(row.credential_hash, "Testmon");
  assert.equal(row.client_salt, first.salt);
  assert.equal(row.storage_salt.length, 64);
  const session = await db.prepare("SELECT * FROM sessions WHERE user_id = ?").bind(row.id).first();
  assert.notEqual(session.token_hash, first.result.body.token);
  assert.equal(first.result.headers.get("Cache-Control"), "no-store");
  const attempts = await Promise.all([1, 2].map(() => call("/signup", {
    data: { name: " RACE Trainer ", salt: randomKey(), credential: first.credential, scheme: CREDENTIAL_SCHEME }
  })));
  assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), [201, 409]);
  const duplicate = await signup("  TEST   trainer ");
  assert.equal(duplicate.result.status, 409);
});

test("login, session lookup, revocation, and expiration work against D1", async () => {
  const challenge = await call("/challenge", { data: { name: " test Trainer " } });
  assert.equal(challenge.status, 200);
  assert.equal(challenge.body.scheme, CREDENTIAL_SCHEME);
  const credential = await deriveCredential(" TESTMON ", challenge.body.salt);
  const login = await call("/login", { data: { name: "TEST TRAINER", credential, scheme: CREDENTIAL_SCHEME } });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.name, "Test Trainer");
  assert.equal(login.body.user.rsvp, "yes");
  const session = await call("/session", { token: login.body.token });
  assert.equal(session.status, 200);
  assert.deepEqual(session.body.user, login.body.user);
  assert.equal((await call("/logout", { token: login.body.token })).status, 200);
  assert.equal((await call("/session", { token: login.body.token })).status, 401);
  const expiring = await signup("Expiring Trainer");
  await db.prepare("UPDATE sessions SET expires_at = 0 WHERE user_id = ?")
    .bind(expiring.result.body.user.id).run();
  assert.equal((await call("/session", { token: expiring.result.body.token })).status, 401);
});

test("RSVP migration preserves existing accounts and signup stores all three attendance choices", async () => {
  const legacy = await db.prepare("SELECT name, credential_hash, rsvp FROM users WHERE id = 'legacy'").first();
  assert.equal(legacy.name, "Legacy Trainer");
  assert.equal(legacy.credential_hash, "d".repeat(64));
  assert.equal(legacy.rsvp, null);
  for (const rsvp of ["yes", "maybe", "no"]) {
    const account = await signup(`RSVP ${rsvp}`, "Testmon", rsvp);
    assert.equal(account.result.status, 201);
    assert.equal(account.result.body.user.rsvp, rsvp);
    const row = await db.prepare("SELECT rsvp FROM users WHERE id = ?").bind(account.result.body.user.id).first();
    assert.equal(row.rsvp, rsvp);
    const session = await call("/session", { token: account.result.body.token });
    assert.equal(session.body.user.rsvp, rsvp);
  }
});

test("invalid RSVP values are rejected without creating accounts; older signup clients remain supported", async () => {
  const data = { name: "Invalid RSVP", salt: randomKey(), credential: randomKey(), scheme: CREDENTIAL_SCHEME };
  for (const rsvp of ["Yes", "", "unknown", null, false, 1, ["yes"]]) {
    assert.equal((await call("/signup", { data: { ...data, rsvp } })).status, 400);
  }
  assert.equal(await db.prepare("SELECT id FROM users WHERE name_key = 'invalid rsvp'").first(), null);
  const legacySignup = await call("/signup", { data: { ...data, name: "Old Signup Screen" } });
  assert.equal(legacySignup.status, 201);
  assert.equal(legacySignup.body.user.rsvp, null);
  const row = await db.prepare("SELECT rsvp FROM users WHERE id = ?").bind(legacySignup.body.user.id).first();
  assert.equal(row.rsvp, null);
  await assert.rejects(
    db.prepare("UPDATE users SET rsvp = 'invalid' WHERE id = ?").bind(legacySignup.body.user.id).run(),
    /CHECK constraint failed/
  );
  const updated = await call("/profile", { data: { rsvp: "maybe" }, token: legacySignup.body.token });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.user.rsvp, "maybe");
});

test("profile updates persist only for the signed-in account, regardless of a supplied user ID", async () => {
  const own = await signup("Profile Trainer", "Testmon", "maybe");
  const other = await signup("Protected Trainer", "Testmon", "no");
  const token = own.result.body.token;
  for (const rsvp of ["yes", "maybe", "no"]) {
    const updated = await call("/profile", {
      data: { rsvp, id: other.result.body.user.id, name: "Changed Name" }, token
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.user, { ...own.result.body.user, rsvp });
    const session = await call("/session", { token });
    assert.equal(session.body.user.rsvp, rsvp);
    const protectedUser = await db.prepare("SELECT name, rsvp FROM users WHERE id = ?")
      .bind(other.result.body.user.id).first();
    assert.deepEqual(protectedUser, { name: "Protected Trainer", rsvp: "no" });
  }
});

test("profile edits reject missing, expired, or revoked sessions without changing RSVP", async () => {
  const account = await signup("Profile Session Trainer", "Testmon", "maybe");
  const data = { rsvp: "yes" };
  assert.equal((await call("/profile", { data })).status, 401);
  assert.equal((await call("/profile", { data, token: randomKey() })).status, 401);
  await db.prepare("UPDATE sessions SET expires_at = 0 WHERE user_id = ?")
    .bind(account.result.body.user.id).run();
  assert.equal((await call("/profile", { data, token: account.result.body.token })).status, 401);
  const freshLogin = await call("/login", {
    data: { name: "Profile Session Trainer", credential: account.credential, scheme: CREDENTIAL_SCHEME }
  });
  assert.equal(freshLogin.status, 200);
  await call("/logout", { token: freshLogin.body.token });
  assert.equal((await call("/profile", { data, token: freshLogin.body.token })).status, 401);
  const row = await db.prepare("SELECT rsvp FROM users WHERE id = ?").bind(account.result.body.user.id).first();
  assert.equal(row.rsvp, "maybe");
});

test("invalid profile RSVP choices leave the stored response unchanged", async () => {
  const account = await signup("Profile Validation Trainer", "Testmon", "maybe");
  for (const rsvp of [undefined, null, "", "Yes", "unknown", false, ["yes"]]) {
    assert.equal((await call("/profile", { data: { rsvp }, token: account.result.body.token })).status, 400);
  }
  const row = await db.prepare("SELECT rsvp FROM users WHERE id = ?").bind(account.result.body.user.id).first();
  assert.equal(row.rsvp, "maybe");
});

test("attendees include only current Yes RSVPs and expose names without account credentials", async () => {
  const beta = await signup("Attendee Beta", "Testmon", "maybe");
  const alpha = await signup("Attendee Alpha", "Testmon", "yes");
  const gamma = await signup("Attendee Gamma", "Testmon", "no");
  const unset = await call("/signup", {
    data: { name: "Attendee Unset", salt: randomKey(), credential: randomKey(), scheme: CREDENTIAL_SCHEME }
  });
  assert.equal(unset.status, 201);
  const token = gamma.result.body.token;
  async function names() {
    const roster = await call("/attendees", { token });
    assert.equal(roster.status, 200);
    assert.equal(roster.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(Object.keys(roster.body), ["attendees"]);
    for (const attendee of roster.body.attendees) assert.deepEqual(Object.keys(attendee), ["name"]);
    assert.ok(!roster.body.attendees.some(({ name }) => name === "Legacy Trainer"));
    return roster.body.attendees.map(({ name }) => name).filter(name => name.startsWith("Attendee "));
  }
  assert.deepEqual(await names(), ["Attendee Alpha"]);
  for (const rsvp of ["yes", "maybe", "yes", "no", "yes"]) {
    const updated = await call("/profile", { data: { rsvp }, token: beta.result.body.token });
    assert.equal(updated.status, 200);
    assert.deepEqual(await names(), rsvp === "yes" ? ["Attendee Alpha", "Attendee Beta"] : ["Attendee Alpha"]);
  }
  await call("/profile", { data: { rsvp: "no" }, token: alpha.result.body.token });
  assert.deepEqual(await names(), ["Attendee Beta"]);
});

test("attendee names require a valid session and permitted origin", async () => {
  const viewer = await signup("Attendee Access Viewer", "Testmon", "maybe");
  const token = viewer.result.body.token;
  for (const invalidToken of [undefined, "invalid", randomKey()]) {
    const denied = await call("/attendees", { token: invalidToken });
    assert.equal(denied.status, 401);
    assert.deepEqual(Object.keys(denied.body), ["error"]);
  }
  const forbidden = await call("/attendees", { token, requestOrigin: "https://untrusted.example" });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(Object.keys(forbidden.body), ["error"]);
  const wrongMethod = await call("/attendees", { token, data: {} });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "GET");
  await call("/logout", { token });
  assert.equal((await call("/attendees", { token })).status, 401);
  const expired = await signup("Attendee Expired Viewer", "Testmon", "maybe");
  await db.prepare("UPDATE sessions SET expires_at = 0 WHERE user_id = ?")
    .bind(expired.result.body.user.id).run();
  const denied = await call("/attendees", { token: expired.result.body.token });
  assert.equal(denied.status, 401);
  assert.deepEqual(Object.keys(denied.body), ["error"]);
});

test("main event registration is idempotent, account-scoped, and reflected in event and profile lists", async () => {
  const beta = await signup("Event Beta", "Testmon", "yes");
  const alpha = await signup("Event Alpha", "Testmon", "yes");
  const token = alpha.result.body.token;
  assert.deepEqual((await call("/registrations", { token })).body, { events: [] });
  assert.deepEqual((await call("/events/vgc", { token })).body, { event: "vgc", registered: false, rsvp: "yes", attendees: [] });
  await call("/events/vgc", { data: { registered: true }, token: beta.result.body.token });
  const duplicates = await Promise.all(Array.from({ length: 5 }, () => call("/events/vgc", {
    data: { registered: true, user_id: beta.result.body.user.id }, token
  })));
  for (const result of duplicates) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { event: "vgc", registered: true });
  }
  assert.equal((await call("/events/tcg", { data: { registered: true }, token })).status, 200);
  assert.deepEqual((await call("/registrations", { token })).body, { events: ["tcg", "vgc"] });
  assert.deepEqual((await call("/registrations", { token: beta.result.body.token })).body, { events: ["vgc"] });
  const vgc = await call("/events/vgc", { token });
  assert.deepEqual(vgc.body, { event: "vgc", registered: true, rsvp: "yes", attendees: [{ name: "Event Alpha" }, { name: "Event Beta" }] });
  assert.equal(vgc.headers.get("Cache-Control"), "no-store");
  assert.deepEqual((await call("/events/tcg", { token })).body, {
    event: "tcg", registered: true, rsvp: "yes", attendees: [{ name: "Event Alpha" }]
  });
  const rows = await db.prepare("SELECT event FROM event_registrations WHERE user_id = ?")
    .bind(alpha.result.body.user.id).all();
  assert.equal(rows.results.length, 2);
  for (const event of ["tcg", "tcg", "vgc"]) {
    const removed = await call(`/events/${event}`, {
      data: { registered: false, user_id: beta.result.body.user.id }, token
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { event, registered: false });
  }
  assert.deepEqual((await call("/registrations", { token })).body, { events: [] });
  assert.deepEqual((await call("/events/vgc", { token })).body, {
    event: "vgc", registered: false, rsvp: "yes", attendees: [{ name: "Event Beta" }]
  });
  assert.deepEqual((await call("/events/tcg", { token })).body, { event: "tcg", registered: false, rsvp: "yes", attendees: [] });
  await call("/events/tcg", { data: { registered: true }, token });
  assert.deepEqual((await call("/registrations", { token })).body, { events: ["tcg"] });
});

test("registration reads and changes reject unsigned, expired, revoked, and forbidden sessions", async () => {
  const viewer = await signup("Event Access Viewer", "Testmon", "yes");
  const token = viewer.result.body.token;
  await call("/events/vgc", { data: { registered: true }, token });
  async function assertDenied(invalidToken) {
    for (const [path, data] of [
      ["/registrations", undefined], ["/events/vgc", undefined], ["/events/tcg", undefined],
      ["/events/vgc", { registered: false }], ["/events/tcg", { registered: true }]
    ]) {
      const denied = await call(path, { data, token: invalidToken });
      assert.equal(denied.status, 401);
      assert.deepEqual(Object.keys(denied.body), ["error"]);
    }
  }
  for (const invalidToken of [undefined, "invalid", randomKey()]) await assertDenied(invalidToken);
  for (const path of ["/registrations", "/events/vgc"]) {
    const denied = await call(path, { token, requestOrigin: "https://untrusted.example" });
    assert.equal(denied.status, 403);
    assert.deepEqual(Object.keys(denied.body), ["error"]);
  }
  await db.prepare("UPDATE sessions SET expires_at = 0 WHERE user_id = ?").bind(viewer.result.body.user.id).run();
  await assertDenied(token);
  const login = await call("/login", {
    data: { name: "Event Access Viewer", credential: viewer.credential, scheme: CREDENTIAL_SCHEME }
  });
  assert.equal(login.status, 200);
  await call("/logout", { token: login.body.token });
  await assertDenied(login.body.token);
  const rows = await db.prepare("SELECT event FROM event_registrations WHERE user_id = ?")
    .bind(viewer.result.body.user.id).all();
  assert.deepEqual(rows.results, [{ event: "vgc" }]);
});

test("invalid registration choices and unknown events do not change saved entries", async () => {
  const viewer = await signup("Event Validation Viewer", "Testmon", "yes");
  const token = viewer.result.body.token;
  await call("/events/vgc", { data: { registered: true }, token });
  for (const registered of [undefined, null, "", "true", 1, [], {}]) {
    assert.equal((await call("/events/vgc", { data: { registered }, token })).status, 400);
  }
  assert.equal((await call("/events/unknown", { data: { registered: true }, token })).status, 404);
  assert.equal((await call("/events/unknown", { token })).status, 404);
  const unsupported = await call("/registrations", { data: { event: "tcg" }, token });
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get("Allow"), "GET");
  assert.deepEqual((await call("/registrations", { token })).body, { events: ["vgc"] });
});

test("main events allow RSVP Yes or Maybe and reject No or unset RSVPs", async () => {
  const viewer = await signup("Event Eligibility Viewer", "Testmon", "maybe");
  const token = viewer.result.body.token;
  for (const rsvp of ["maybe", "no", "yes"]) {
    const eligible = rsvp === "yes" || rsvp === "maybe";
    assert.equal((await call("/profile", { data: { rsvp }, token })).status, 200);
    for (const event of ["vgc", "tcg"]) {
      const registered = await call(`/events/${event}`, { data: { registered: true, rsvp: "yes" }, token });
      if (eligible) {
        assert.equal(registered.status, 200);
        assert.deepEqual(registered.body, { event, registered: true });
        assert.equal((await call(`/events/${event}`, { data: { registered: true }, token })).status, 200);
      } else {
        assert.equal(registered.status, 403);
        assert.deepEqual(registered.body, {
          error: "You need to update your RSVP to Yes or Maybe on your Profile in order to register for this main event."
        });
      }
      const roster = await call(`/events/${event}`, { token });
      assert.equal(roster.status, 200);
      assert.equal(roster.body.rsvp, rsvp);
      assert.equal(roster.body.registered, eligible);
      assert.equal(roster.body.attendees.some(({ name }) => name === viewer.result.body.user.name), eligible);
    }
    assert.deepEqual((await call("/registrations", { token })).body.events, eligible ? ["tcg", "vgc"] : []);
    assert.equal((await call("/session", { token })).body.user.rsvp, rsvp);
    for (const event of ["vgc", "tcg"]) {
      assert.equal((await call(`/events/${event}`, { data: { registered: false }, token })).status, 200);
    }
  }
  const legacy = await call("/signup", {
    data: { name: "Event Eligibility Unset", salt: randomKey(), credential: randomKey(), scheme: CREDENTIAL_SCHEME }
  });
  for (const event of ["vgc", "tcg"]) {
    assert.equal((await call(`/events/${event}`, {
      data: { registered: true }, token: legacy.body.token
    })).status, 403);
    assert.equal((await call(`/events/${event}`, { token: legacy.body.token })).body.rsvp, null);
  }
  assert.deepEqual((await call("/registrations", { token: legacy.body.token })).body.events, []);
  for (const event of ["vgc", "tcg"]) {
    assert.equal((await call(`/events/${event}`, { data: { registered: true }, token })).status, 200);
  }
  // Simulate a pre-existing No registration from before the eligibility rule.
  await db.prepare("UPDATE users SET rsvp = 'no' WHERE id = ?").bind(viewer.result.body.user.id).run();
  for (const event of ["vgc", "tcg"]) {
    assert.equal((await call(`/events/${event}`, { data: { registered: true }, token })).status, 403);
    assert.equal((await call(`/events/${event}`, { data: { registered: false }, token })).status, 200);
  }
  assert.deepEqual((await call("/registrations", { token })).body.events, []);
});

test("Yes and Maybe preserve registrations; only No requires confirmation and removes the guest's entries", async () => {
  const own = await signup("Event Cancellation Owner");
  const other = await signup("Event Cancellation Other");
  const token = own.result.body.token;
  for (const event of ["vgc", "tcg"]) {
    assert.equal((await call(`/events/${event}`, { data: { registered: true }, token })).status, 200);
    assert.equal((await call(`/events/${event}`, {
      data: { registered: true }, token: other.result.body.token
    })).status, 200);
  }
  for (const rsvp of ["maybe", "yes", "maybe"]) {
    for (const confirmRegistrationRemoval of [undefined, false, true]) {
      const changed = await call("/profile", { data: { rsvp, confirmRegistrationRemoval }, token });
      assert.equal(changed.status, 200);
      assert.equal(changed.body.user.rsvp, rsvp);
      assert.equal((await call("/session", { token })).body.user.rsvp, rsvp);
      assert.deepEqual((await call("/registrations", { token })).body.events, ["tcg", "vgc"]);
    }
  }
  for (const confirmRegistrationRemoval of [undefined, false]) {
    const unchanged = await call("/profile", { data: { rsvp: "no", confirmRegistrationRemoval }, token });
    assert.equal(unchanged.status, 409);
    assert.match(unchanged.body.error, /RSVP to No.*confirm/);
  }
  assert.equal((await call("/session", { token })).body.user.rsvp, "maybe");
  assert.deepEqual((await call("/registrations", { token })).body.events, ["tcg", "vgc"]);
  for (const confirmRegistrationRemoval of ["true", 1, null]) {
    assert.equal((await call("/profile", {
      data: { rsvp: "no", confirmRegistrationRemoval }, token
    })).status, 400);
  }
  const changed = await call("/profile", {
    data: { rsvp: "no", confirmRegistrationRemoval: true, id: other.result.body.user.id }, token
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.user.rsvp, "no");
  assert.deepEqual((await call("/registrations", { token })).body.events, []);
  assert.deepEqual((await call("/registrations", { token: other.result.body.token })).body.events, ["tcg", "vgc"]);
  for (const event of ["vgc", "tcg"]) {
    const roster = await call(`/events/${event}`, { token });
    assert.ok(!roster.body.attendees.some(({ name }) => name === own.result.body.user.name));
    assert.ok(roster.body.attendees.some(({ name }) => name === other.result.body.user.name));
  }
  for (const rsvp of ["yes", "maybe"]) {
    assert.equal((await call("/profile", { data: { rsvp }, token })).status, 200);
    assert.deepEqual((await call("/registrations", { token })).body.events, []);
  }
});

test("concurrent registration respects Yes or Maybe eligibility and No cancellation confirmation", async () => {
  const account = await signup("Event Concurrent RSVP");
  const token = account.result.body.token;
  for (const initialRsvp of ["yes", "maybe"]) {
    for (const confirmRegistrationRemoval of [false, true]) {
      for (const event of ["vgc", "tcg"]) {
        assert.equal((await call("/profile", {
          data: { rsvp: "no", confirmRegistrationRemoval: true }, token
        })).status, 200);
        assert.equal((await call("/profile", { data: { rsvp: initialRsvp }, token })).status, 200);
        const [registration, profile] = await Promise.all([
          call(`/events/${event}`, { data: { registered: true }, token }),
          call("/profile", { data: { rsvp: "no", confirmRegistrationRemoval }, token })
        ]);
        assert.ok([200, 403].includes(registration.status));
        if (profile.status === 409) {
          assert.equal(confirmRegistrationRemoval, false);
          assert.equal(registration.status, 200);
          assert.equal((await call("/session", { token })).body.user.rsvp, initialRsvp);
          assert.deepEqual((await call("/registrations", { token })).body.events, [event]);
        } else {
          assert.equal(profile.status, 200);
          assert.equal((await call("/session", { token })).body.user.rsvp, "no");
          assert.deepEqual((await call("/registrations", { token })).body.events, []);
        }
      }
    }
  }
  for (const event of ["vgc", "tcg"]) {
    for (const confirmRegistrationRemoval of [false, true]) {
      assert.equal((await call("/profile", {
        data: { rsvp: "no", confirmRegistrationRemoval: true }, token
      })).status, 200);
      assert.equal((await call("/profile", { data: { rsvp: "yes" }, token })).status, 200);
      const [registration, profile] = await Promise.all([
        call(`/events/${event}`, { data: { registered: true }, token }),
        call("/profile", { data: { rsvp: "maybe", confirmRegistrationRemoval }, token })
      ]);
      assert.equal(registration.status, 200);
      assert.equal(profile.status, 200);
      assert.equal((await call("/session", { token })).body.user.rsvp, "maybe");
      assert.deepEqual((await call("/registrations", { token })).body.events, [event]);
    }
  }
});

test("RSVP and registration removal roll back together if cleanup fails", async () => {
  const account = await signup("Event Atomic RSVP");
  const token = account.result.body.token;
  const id = account.result.body.user.id;
  assert.equal((await call("/events/vgc", { data: { registered: true }, token })).status, 200);
  await db.prepare(
    `CREATE TRIGGER fail_test_registration_cleanup BEFORE DELETE ON event_registrations
     WHEN OLD.user_id = '${id}' BEGIN SELECT RAISE(ABORT, 'Simulated cleanup failure'); END`
  ).run();
  try {
    assert.equal((await call("/profile", {
      data: { rsvp: "no", confirmRegistrationRemoval: true }, token
    })).status, 500);
    assert.equal((await call("/session", { token })).body.user.rsvp, "yes");
    assert.deepEqual((await call("/registrations", { token })).body.events, ["vgc"]);
  } finally {
    await db.prepare("DROP TRIGGER fail_test_registration_cleanup").run();
  }
});

test("wrong credentials and unknown names have the same error and stable challenge shape", async () => {
  const unknown = await call("/challenge", { data: { name: "Unknown Trainer" } });
  const again = await call("/challenge", { data: { name: "unknown trainer" } });
  assert.deepEqual(unknown.body, again.body);
  assert.deepEqual(Object.keys(unknown.body).sort(), ["salt", "scheme"]);
  const data = { credential: randomKey(), scheme: CREDENTIAL_SCHEME };
  const wrong = await call("/login", { data: { ...data, name: "Test Trainer" } });
  const missing = await call("/login", { data: { ...data, name: "Unknown Trainer" } });
  assert.equal(wrong.status, 401);
  assert.equal(missing.status, 401);
  assert.deepEqual(wrong.body, missing.body);
  assert.equal((await call("/session", { token: "invalid" })).status, 401);
});

test("malformed input, unsupported schemes, and unexpected origins fail explicitly", async () => {
  assert.equal((await call("/signup", { body: "{" })).status, 400);
  assert.equal((await call("/signup", { body: "{}".repeat(3000) })).status, 413);
  assert.equal((await call("/signup", { data: {}, contentType: "text/plain" })).status, 415);
  assert.equal((await call("/signup", { data: { name: "", credential: randomKey() } })).status, 400);
  assert.equal((await call("/signup", {
    data: { name: "Invalid", credential: randomKey(), salt: randomKey(), scheme: "weak-hash" }
  })).status, 400);
  const blocked = await call("/challenge", { data: { name: "Test Trainer" }, requestOrigin: "https://untrusted.example" });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("Access-Control-Allow-Origin"), null);
  const preflight = await mf.dispatchFetch("https://api.example/signup", {
    method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
});

test("concurrent login attempts cannot bypass account rate limits", async () => {
  const attempts = await Promise.all(Array.from({ length: 21 }, (_, i) => call("/login", {
    data: { name: "Limited Trainer", credential: randomKey(), scheme: CREDENTIAL_SCHEME },
    ip: `192.0.2.${i + 20}`
  })));
  assert.equal(attempts.filter((attempt) => attempt.status === 401).length, 20);
  const limited = attempts.find((attempt) => attempt.status === 429);
  assert.ok(limited);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);
});

test("scheduled cleanup removes expired sessions and rate-limit buckets", async () => {
  await db.prepare("INSERT INTO rate_limits (bucket, attempts, expires_at) VALUES ('expired', 1, 0)").run();
  const worker = await mf.getWorker();
  await worker.scheduled({ scheduledTime: Date.now(), cron: "0 * * * *" });
  assert.equal(await db.prepare("SELECT * FROM rate_limits WHERE bucket = 'expired'").first(), null);
  assert.equal(await db.prepare("SELECT * FROM sessions WHERE expires_at = 0").first(), null);
});
