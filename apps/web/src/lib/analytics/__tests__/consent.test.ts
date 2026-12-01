// @vitest-environment jsdom
// The analytics consent choice: a first-party cookie, `stbr_consent`, read on
// every page. Only the current version counts, so a version bump asks again.
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  CONSENT_EVENT,
  CONSENT_OPEN_EVENT,
  clearTrackerStorage,
  consentCookie,
  openConsentBanner,
  readConsent,
  writeConsent,
} from "../consent";

function clearCookies() {
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  }
}

beforeEach(() => {
  clearCookies();
  localStorage.clear();
});

describe("readConsent", () => {
  it("is null for a fresh visitor", () => {
    expect(readConsent()).toBeNull();
  });

  it("reads v1.granted and v1.denied", () => {
    document.cookie = "stbr_consent=v1.granted; Path=/";
    expect(readConsent()).toBe("granted");
    document.cookie = "stbr_consent=v1.denied; Path=/";
    expect(readConsent()).toBe("denied");
  });

  it("asks again for an older version or a value it doesn't know", () => {
    document.cookie = "stbr_consent=v0.granted; Path=/";
    expect(readConsent()).toBeNull();
    document.cookie = "stbr_consent=yes; Path=/";
    expect(readConsent()).toBeNull();
  });
});

describe("consentCookie", () => {
  it("is host-only, 180 days, Lax, and Secure on https", () => {
    expect(consentCookie("granted", true)).toBe(
      "stbr_consent=v1.granted; Max-Age=15552000; Path=/; SameSite=Lax; Secure"
    );
    expect(consentCookie("denied", false)).toBe(
      "stbr_consent=v1.denied; Max-Age=15552000; Path=/; SameSite=Lax"
    );
    expect(consentCookie("granted", true)).not.toMatch(/Domain=/i);
  });
});

describe("writeConsent", () => {
  it("stores the choice and announces it", () => {
    const heard = vi.fn();
    window.addEventListener(CONSENT_EVENT, heard);

    writeConsent("denied");

    expect(readConsent()).toBe("denied");
    expect(heard).toHaveBeenCalledTimes(1);
    expect((heard.mock.calls[0]![0] as CustomEvent).detail).toBe("denied");
    window.removeEventListener(CONSENT_EVENT, heard);
  });
});

describe("openConsentBanner", () => {
  it("asks the banner to open", () => {
    const heard = vi.fn();
    window.addEventListener(CONSENT_OPEN_EVENT, heard);
    openConsentBanner();
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener(CONSENT_OPEN_EVENT, heard);
  });
});

describe("clearTrackerStorage", () => {
  it("removes PostHog and GA cookies and PostHog local-storage keys, and keeps the rest", () => {
    document.cookie = "ph_phc_test_posthog=x; Path=/";
    document.cookie = "_ga=GA1.1.1; Path=/";
    document.cookie = "_ga_ABC123=GS1; Path=/";
    document.cookie = "stbr_consent=v1.denied; Path=/";
    document.cookie = "sb-127-auth-token=keep; Path=/";
    localStorage.setItem("ph_phc_test_posthog", "{}");
    localStorage.setItem("editor-draft", "keep");

    clearTrackerStorage();

    expect(document.cookie).not.toMatch(/ph_phc_test_posthog=/);
    expect(document.cookie).not.toMatch(/_ga=/);
    expect(document.cookie).not.toMatch(/_ga_ABC123=/);
    expect(document.cookie).toMatch(/stbr_consent=v1\.denied/);
    expect(document.cookie).toMatch(/sb-127-auth-token=keep/);
    expect(localStorage.getItem("ph_phc_test_posthog")).toBeNull();
    expect(localStorage.getItem("editor-draft")).toBe("keep");
  });
});
