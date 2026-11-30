// @vitest-environment jsdom
// Runs the real posthog-js. After a withdrawal (Decline after Accept), the page's
// live instance must store nothing again: no later save and no unload handler
// may bring back the `ph_` cookie or storage. A walk found the cookie back on the
// next page load after opt_out_capturing() and reset().
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TOKEN = "phc_withdrawal";
const KEY = `ph_${TOKEN}_posthog`;

const phCookies = () =>
  document.cookie
    .split(";")
    .map((part) => part.split("=")[0]?.trim() ?? "")
    .filter((name) => /^(__)?ph_/.test(name));
const phStorage = () =>
  Object.keys(localStorage).filter((key) => /^(__)?ph_/.test(key));

describe("PostHog after a withdrawal", () => {
  let facade: typeof import("../index");
  let posthog: (typeof import("posthog-js"))["default"];

  beforeAll(async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 }))
    );
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", TOKEN);
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "https://ph.example.com");
    document.cookie = "stbr_consent=v1.granted; Path=/";

    facade = await import("../index");
    await facade.initAnalytics();
    posthog = (await import("posthog-js")).default;
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("stores state while consent is granted", () => {
    facade.trackEvent("course_viewed", { courseId: "c1" });
    expect(localStorage.getItem(KEY)).not.toBeNull();
  });

  it("stores nothing again after Decline, even when the instance saves or the page unloads", async () => {
    document.cookie = "stbr_consent=v1.denied; Path=/";
    await facade.applyConsent("denied");
    expect(phCookies()).toEqual([]);
    expect(phStorage()).toEqual([]);

    // Anything in the live instance that writes persistence: a register, and
    // the pagehide/unload handlers the SDK installs.
    posthog.register({ probe: 1 });
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("unload"));

    expect(phCookies()).toEqual([]);
    expect(phStorage()).toEqual([]);
  });

  it("Accept again on the same page stores state again", async () => {
    document.cookie = "stbr_consent=v1.granted; Path=/";
    await facade.applyConsent("granted");
    facade.trackEvent("course_viewed", { courseId: "c1" });

    expect(localStorage.getItem(KEY)).not.toBeNull();
  });
});
