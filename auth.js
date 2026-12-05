import { API_BASE_URL } from "./auth-config.js";
import { CREDENTIAL_SCHEME, HEX_KEY, RSVP_VALUES, deriveCredential, normalizeName, normalizePokemon, randomKey } from "./auth-credentials.js";

const SESSION_KEY = "hyperlocal.session.v1";
const form = document.querySelector("[data-auth-form]");
const profileForm = document.querySelector("[data-profile-form]");
const attendeesSection = document.querySelector("[data-attendees]");
const loginLink = document.querySelector(".nav-login");
let busy = false;
let currentUser = null;
let loadingAttendees = false;

class RequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function showStatus(message, isError = false) {
  let status = document.querySelector("#auth-status");
  if (!status) {
    status = document.createElement("p");
    status.id = "auth-status";
    status.className = "session-status";
    document.querySelector("main").prepend(status);
  }
  status.setAttribute("role", isError ? "alert" : "status");
  status.textContent = message;
  status.hidden = !message;
}

function apiBase() {
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  const value = local ? "http://127.0.0.1:8787" : API_BASE_URL;
  if (!value) throw new Error("Accounts aren't connected yet. Please try again after the backend is deployed.");
  const url = new URL(value);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new Error("The account service must use HTTPS.");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("The account service URL is not configured correctly.");
  }
  return url.origin;
}

async function request(path, { data, token } = {}) {
  const base = apiBase();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method: data !== undefined || path === "/logout" ? "POST" : "GET",
      headers: {
        ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal
    });
    const payload = await response.json();
    if (!response.ok) {
      let message = typeof payload.error === "string" ? payload.error : "The account request failed.";
      const retry = Number(response.headers.get("Retry-After"));
      if (response.status === 429 && retry > 0) message += ` Wait about ${Math.ceil(retry / 60)} minute(s).`;
      throw new RequestError(message, response.status);
    }
    return payload;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new Error("Couldn't reach the account service. Please check your connection and try again.");
  } finally {
    clearTimeout(timeout);
  }
}

function validUser(user) {
  return user && typeof user.id === "string" && typeof user.name === "string" &&
    (user.rsvp === null || RSVP_VALUES.includes(user.rsvp));
}

function saveSession(session) {
  if (!HEX_KEY.test(session.token ?? "") || !validUser(session.user) ||
      !Number.isInteger(session.expiresAt) || session.expiresAt <= Date.now() / 1000) {
    throw new Error("The account service returned an invalid session.");
  }
  try {
    sessionStorage.setItem(SESSION_KEY, session.token);
  } catch {
    throw new Error("Sign-in succeeded, but your browser couldn't save the session. Enable browser storage and sign in again.");
  }
}

function displayUser(user) {
  currentUser = user;
  const attendeesLink = document.createElement("a");
  attendeesLink.className = "nav-attendees";
  attendeesLink.href = "attendees.html";
  attendeesLink.textContent = "Attendees";
  if (attendeesSection) attendeesLink.setAttribute("aria-current", "page");
  loginLink.before(attendeesLink);
  const profileLink = document.createElement("a");
  profileLink.className = "nav-profile";
  profileLink.href = "profile.html";
  profileLink.textContent = "Profile";
  if (profileForm) profileLink.setAttribute("aria-current", "page");
  loginLink.before(profileLink);
  loginLink.textContent = "Sign Out";
  loginLink.title = `Signed in as ${user.name}`;
  loginLink.removeAttribute("aria-current");
  loginLink.addEventListener("click", async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    try {
      await request("/logout", { token: sessionStorage.getItem(SESSION_KEY) });
      sessionStorage.removeItem(SESSION_KEY);
      location.assign("login.html");
    } catch (error) {
      showStatus(error.message, true);
    } finally {
      busy = false;
    }
  });
  if (form) {
    form.hidden = true;
    document.querySelector(".auth-switch").hidden = true;
    showStatus(`You're signed in as ${user.name}. Use Profile to update your RSVP or Sign Out to switch accounts.`);
  }
  if (profileForm) {
    document.querySelector("#profile-signin").hidden = true;
    profileForm.querySelector("#profile-name").textContent = user.name;
    profileForm.querySelector("#rsvp").value = user.rsvp ?? "";
    profileForm.hidden = false;
    profileForm.querySelector("button").disabled = false;
  }
  if (attendeesSection) {
    document.querySelector("#attendees-signin").hidden = true;
    attendeesSection.hidden = false;
  }
}

async function loadAttendees() {
  if (!currentUser || loadingAttendees) return;
  loadingAttendees = true;
  const button = attendeesSection.querySelector("button");
  const list = attendeesSection.querySelector("ul");
  const count = attendeesSection.querySelector("#attendees-count");
  const empty = attendeesSection.querySelector("#attendees-empty");
  button.disabled = true;
  empty.hidden = true;
  showStatus("Loading attendees...");
  try {
    const payload = await request("/attendees", { token: sessionStorage.getItem(SESSION_KEY) });
    if (!Array.isArray(payload.attendees) ||
        !payload.attendees.every((attendee) => attendee && typeof attendee.name === "string")) {
      throw new Error("The account service returned an invalid attendee list.");
    }
    list.replaceChildren(...payload.attendees.map(({ name }) => {
      const item = document.createElement("li");
      item.textContent = name;
      return item;
    }));
    count.textContent = `${payload.attendees.length} confirmed attendee${payload.attendees.length === 1 ? "" : "s"}`;
    count.hidden = false;
    empty.hidden = payload.attendees.length !== 0;
    showStatus("");
  } catch (error) {
    list.replaceChildren();
    count.hidden = true;
    showStatus(error.message, true);
    if (error instanceof RequestError && error.status === 401) {
      attendeesSection.hidden = true;
      sessionStorage.removeItem(SESSION_KEY);
      location.assign("login.html");
    }
  } finally {
    button.disabled = false;
    loadingAttendees = false;
  }
}

if (attendeesSection) {
  attendeesSection.querySelector("button").addEventListener("click", loadAttendees);
  const refreshVisibleAttendees = () => {
    if (!document.hidden) loadAttendees();
  };
  setInterval(refreshVisibleAttendees, 30000);
  document.addEventListener("visibilitychange", refreshVisibleAttendees);
  window.addEventListener("focus", refreshVisibleAttendees);
}

if (profileForm) {
  profileForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    const button = profileForm.querySelector("button");
    button.disabled = true;
    button.textContent = "Saving...";
    showStatus("");
    try {
      if (!currentUser) throw new Error("Please sign in to update your RSVP.");
      const rsvp = profileForm.querySelector("#rsvp").value;
      if (!RSVP_VALUES.includes(rsvp)) throw new Error("Choose Yes, Maybe, or No for your RSVP.");
      const updated = await request("/profile", {
        data: { rsvp }, token: sessionStorage.getItem(SESSION_KEY)
      });
      if (!validUser(updated.user) || updated.user.id !== currentUser.id || updated.user.rsvp !== rsvp) {
        throw new Error("The account service returned an invalid profile update.");
      }
      currentUser = updated.user;
      showStatus("Your RSVP has been updated.");
    } catch (error) {
      showStatus(error.message, true);
      if (error instanceof RequestError && error.status === 401) {
        sessionStorage.removeItem(SESSION_KEY);
        location.assign("login.html");
      }
    } finally {
      button.disabled = false;
      button.textContent = "Save RSVP";
      busy = false;
    }
  });
}

if (form) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    const button = form.querySelector("button");
    button.disabled = true;
    const originalLabel = button.textContent;
    button.textContent = "Please wait...";
    showStatus("");
    try {
      const { name } = normalizeName(form.querySelector("#username").value);
      const pokemon = normalizePokemon(form.querySelector("#password").value);
      const signingUp = form.dataset.authForm === "signup";
      const rsvp = signingUp ? form.querySelector("#rsvp").value : null;
      if (signingUp && !RSVP_VALUES.includes(rsvp)) {
        throw new Error("Choose Yes, Maybe, or No for your RSVP.");
      }
      const challenge = signingUp
        ? { salt: randomKey(), scheme: CREDENTIAL_SCHEME }
        : await request("/challenge", { data: { name } });
      if (challenge.scheme !== CREDENTIAL_SCHEME) {
        throw new Error("This sign-in method has changed. Please reload the page.");
      }
      const credential = await deriveCredential(pokemon, challenge.salt);
      const session = await request(signingUp ? "/signup" : "/login", {
        data: {
          name, credential, scheme: CREDENTIAL_SCHEME,
          ...(signingUp ? { salt: challenge.salt, rsvp } : {})
        }
      });
      form.reset();
      saveSession(session);
      location.assign("index.html");
    } catch (error) {
      showStatus(error.message, true);
    } finally {
      button.disabled = false;
      button.textContent = originalLabel;
      busy = false;
    }
  });
}

async function initialize() {
  try {
    if (!API_BASE_URL && !["localhost", "127.0.0.1"].includes(location.hostname) && !form && !profileForm && !attendeesSection) return;
    apiBase();
    if (!window.isSecureContext || !crypto.subtle) {
      throw new Error("Sign-in requires HTTPS or a localhost preview.");
    }
    let token = sessionStorage.getItem(SESSION_KEY);
    if (token && !HEX_KEY.test(token)) {
      sessionStorage.removeItem(SESSION_KEY);
      token = null;
      showStatus("Your saved session is invalid. Please sign in again.", true);
    }
    if (token) {
      try {
        const session = await request("/session", { token });
        if (!validUser(session.user)) throw new Error("The account service returned an invalid user.");
        displayUser(session.user);
        if (attendeesSection) await loadAttendees();
        return;
      } catch (error) {
        if (!(error instanceof RequestError) || error.status !== 401) throw error;
        sessionStorage.removeItem(SESSION_KEY);
        showStatus(error.message, true);
      }
    }
    if (form) {
      await request("/health");
      form.querySelector("button").disabled = false;
    }
  } catch (error) {
    showStatus(error.message, true);
  }
}

initialize();
