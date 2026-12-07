import { API_BASE_URL } from "./config.js";

export class RequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function apiBase() {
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

export async function request(path, { data, token } = {}) {
  const base = apiBase();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`${base}${path}`, {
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
