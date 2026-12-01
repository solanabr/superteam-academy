// @vitest-environment jsdom
// Nothing before consent: posthog-js is not imported and gtag.js is not added
// until the visitor accepts. A refusal later turns both off and clears their
// cookies and storage.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const mockPostHog = {
  init: vi.fn(),
  capture: vi.fn(),
  identify: vi.fn(),
  reset: vi.fn(),
  opt_out_capturing: vi.fn(),
  opt_in_capturing: vi.fn(),
  set_config: vi.fn(),
};
const imported = vi.fn();

function clearCookies() {
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  }
}

async function loadFacade() {
  vi.doMock("posthog-js", () => {
    imported();
    return { default: mockPostHog };
  });
  return import("../index");
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  clearCookies();
  localStorage.clear();
  document.head.innerHTML = "";
  Reflect.deleteProperty(window, "gtag");
  Reflect.deleteProperty(window, "dataLayer");
  Reflect.deleteProperty(window, "ga-disable-G-TEST");
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "https://ph.example.com");
  vi.stubEnv("NEXT_PUBLIC_GA4_MEASUREMENT_ID", "G-TEST");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("posthog-js");
  vi.restoreAllMocks();
});

const gtagScript = () =>
  document.querySelector('script[src*="googletagmanager"]');

describe("before consent", () => {
  it("initAnalytics loads neither PostHog nor GA4", async () => {
    const facade = await loadFacade();
    await facade.initAnalytics();

    expect(imported).not.toHaveBeenCalled();
    expect(mockPostHog.init).not.toHaveBeenCalled();
    expect(gtagScript()).toBeNull();
    expect(typeof window.gtag).not.toBe("function");
  });

  it("events are dropped, not held for later", async () => {
    const facade = await loadFacade();
    await facade.initAnalytics();
    facade.trackPageView("/en");
    facade.trackEvent("course_viewed", { courseId: "c" });

    document.cookie = "stbr_consent=v1.granted; Path=/";
    await facade.applyConsent("granted");

    expect(mockPostHog.capture).not.toHaveBeenCalledWith(
      "course_viewed",
      expect.anything()
    );
  });

  it("a refusal keeps both off", async () => {
    document.cookie = "stbr_consent=v1.denied; Path=/";
    const facade = await loadFacade();
    await facade.initAnalytics();

    expect(imported).not.toHaveBeenCalled();
    expect(gtagScript()).toBeNull();
  });
});

describe("with consent", () => {
  it("a stored grant loads both on start", async () => {
    document.cookie = "stbr_consent=v1.granted; Path=/";
    const facade = await loadFacade();
    await facade.initAnalytics();

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect(typeof window.gtag).toBe("function");
  });

  it("accepting on the page loads both, once", async () => {
    const facade = await loadFacade();
    await facade.initAnalytics();

    document.cookie = "stbr_consent=v1.granted; Path=/";
    await facade.applyConsent("granted");
    await facade.applyConsent("granted");

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect(typeof window.gtag).toBe("function");
  });
});

describe("withdrawing consent", () => {
  it("opts PostHog out, resets it, disables GA4 and clears their storage", async () => {
    document.cookie = "stbr_consent=v1.granted; Path=/";
    const facade = await loadFacade();
    await facade.initAnalytics();
    document.cookie = "ph_phc_test_posthog=x; Path=/";
    document.cookie = "_ga=GA1.1.1; Path=/";
    localStorage.setItem("ph_phc_test_posthog", "{}");

    document.cookie = "stbr_consent=v1.denied; Path=/";
    await facade.applyConsent("denied");

    expect(mockPostHog.opt_out_capturing).toHaveBeenCalledTimes(1);
    expect(mockPostHog.reset).toHaveBeenCalled();
    expect(mockPostHog.set_config).toHaveBeenCalledWith({
      disable_persistence: true,
    });
    expect(
      (window as unknown as Record<string, unknown>)["ga-disable-G-TEST"]
    ).toBe(true);
    expect(document.cookie).not.toMatch(/ph_phc_test_posthog=|_ga=/);
    expect(localStorage.getItem("ph_phc_test_posthog")).toBeNull();

    mockPostHog.capture.mockClear();
    facade.trackEvent("course_viewed", { courseId: "c" });
    expect(mockPostHog.capture).not.toHaveBeenCalled();
  });

  it("accepting again turns PostHog back on without a second init", async () => {
    document.cookie = "stbr_consent=v1.granted; Path=/";
    const facade = await loadFacade();
    await facade.initAnalytics();
    document.cookie = "stbr_consent=v1.denied; Path=/";
    await facade.applyConsent("denied");

    document.cookie = "stbr_consent=v1.granted; Path=/";
    await facade.applyConsent("granted");

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect(mockPostHog.opt_in_capturing).toHaveBeenCalledTimes(1);
    expect(mockPostHog.set_config).toHaveBeenLastCalledWith({
      disable_persistence: false,
    });
    expect(
      (window as unknown as Record<string, unknown>)["ga-disable-G-TEST"]
    ).toBe(false);
  });
});
