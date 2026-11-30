/**
 * The visitor's analytics consent. One choice gates PostHog and GA4; Sentry is
 * error tracking and stays outside it.
 *
 * The choice is a first-party cookie, `stbr_consent` = `v1.granted` or
 * `v1.denied`: strictly necessary, host-only, 180 days. `v1` is the banner and
 * policy version: bump it when the copy or the trackers change, and every
 * visitor is asked again. The portal uses the same cookie name and values.
 */

export const CONSENT_COOKIE = "stbr_consent";
const VERSION = "v1";
const MAX_AGE_SECONDS = 15_552_000; // 180 days

/** Announced on `window` with the new choice as `detail`. */
export const CONSENT_EVENT = "stbr:consent";
/** Asks the banner to open again (footer link, settings). */
export const CONSENT_OPEN_EVENT = "stbr:consent-open";

/**
 * Where the banner's policy link points. When the owner's updated notice is
 * published, only this value changes.
 */
export const PRIVACY_POLICY_URL = "https://www.superteam.com.br/pt/privacy";

export type ConsentChoice = "granted" | "denied";

/** The stored choice, or null when the visitor hasn't chosen in this version. */
export function readConsent(): ConsentChoice | null {
  if (typeof document === "undefined") return null;
  for (const part of document.cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== CONSENT_COOKIE) continue;
    const value = rest.join("=");
    if (value === `${VERSION}.granted`) return "granted";
    if (value === `${VERSION}.denied`) return "denied";
    return null;
  }
  return null;
}

/** The cookie string for a choice. No `Domain`, so it stays host-only. */
export function consentCookie(choice: ConsentChoice, secure: boolean): string {
  return `${CONSENT_COOKIE}=${VERSION}.${choice}; Max-Age=${MAX_AGE_SECONDS}; Path=/; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** Stores the choice and announces it, so analytics can turn on or off. */
export function writeConsent(choice: ConsentChoice): void {
  document.cookie = consentCookie(
    choice,
    window.location.protocol === "https:"
  );
  window.dispatchEvent(
    new CustomEvent<ConsentChoice>(CONSENT_EVENT, { detail: choice })
  );
}

export function openConsentBanner(): void {
  window.dispatchEvent(new Event(CONSENT_OPEN_EVENT));
}

// PostHog: `ph_<key>_posthog` and its opt-out marker `__ph_opt_in_out_<key>`.
// GA4: `_ga`, `_ga_<id>`, and the older `_gid` and `_gat*`.
const TRACKER_COOKIE = /^((__)?ph_|_ga$|_ga_|_gid$|_gat)/;
const TRACKER_STORAGE = /^(__)?ph_/;

function removeKeys(storage: Storage): void {
  for (const key of Object.keys(storage)) {
    if (TRACKER_STORAGE.test(key)) storage.removeItem(key);
  }
}

/**
 * Deletes the trackers' cookies and storage keys after a refusal. GA4 sets its
 * cookies on the parent domain, so each name is cleared host-only and on the
 * host and parent domains.
 */
export function clearTrackerStorage(): void {
  if (typeof document === "undefined") return;
  const host = window.location.hostname;
  const parent = host.split(".").slice(-2).join(".");
  const domains = ["", `; Domain=${host}`, `; Domain=.${parent}`];
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (!name || !TRACKER_COOKIE.test(name)) continue;
    for (const domain of domains) {
      document.cookie = `${name}=; Max-Age=0; Path=/${domain}`;
    }
  }
  try {
    removeKeys(window.localStorage);
    removeKeys(window.sessionStorage);
  } catch {
    // Storage can be unavailable (private mode, blocked site data).
  }
}
