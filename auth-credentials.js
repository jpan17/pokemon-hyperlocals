export const KDF_ITERATIONS = 600_000;
export const CREDENTIAL_SCHEME = "pbkdf2-sha256-600000-v1";
export const HEX_KEY = /^[a-f0-9]{64}$/;
export const RSVP_VALUES = ["yes", "maybe", "no"];
export const MAIN_EVENTS = ["vgc", "tcg"];

function normalizeText(value, label) {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}]/u.test(value)) {
    throw new Error(`${label} must be plain text.`);
  }
  const normalized = value.normalize("NFKC").trim().replace(/\s+/gu, " ");
  if (!normalized || normalized.length > 80) {
    throw new Error(`${label} must be between 1 and 80 characters.`);
  }
  return normalized;
}

export function normalizeName(value) {
  const name = normalizeText(value, "Name");
  return { name, nameKey: name.toLowerCase() };
}

export function normalizePokemon(value) {
  return normalizeText(value, "Favorite Pokemon").toLowerCase();
}

export function randomKey() {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

export function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function deriveCredential(pokemon, salt) {
  if (!HEX_KEY.test(salt)) throw new Error("Invalid account salt. Please try again.");
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(normalizePokemon(pokemon)), "PBKDF2", false, ["deriveBits"]
  );
  const saltBytes = Uint8Array.from(salt.match(/../g), (byte) => parseInt(byte, 16));
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations: KDF_ITERATIONS },
    key, 256
  );
  return toHex(bits);
}
