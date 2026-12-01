import { test, expect } from "@playwright/test";

// The analytics consent banner on the production build. The other specs start
// with a stored refusal (playwright.config.ts); this one starts fresh.
test.use({ storageState: { cookies: [], origins: [] } });

const TRACKERS = /posthog\.com|googletagmanager\.com|google-analytics\.com/;

test.describe("analytics consent banner", () => {
  test("a fresh visitor sees it, loads no tracker, and a refusal holds across pages", async ({
    page,
    context,
  }) => {
    const trackerRequests: string[] = [];
    page.on("request", (request) => {
      if (TRACKERS.test(request.url())) trackerRequests.push(request.url());
    });

    await page.goto("/en/courses");
    const banner = page.getByRole("region", { name: "Analytics cookies" });
    await expect(banner).toBeVisible();
    await expect(
      banner.getByRole("link", { name: "Privacy policy" })
    ).toHaveAttribute("href", "https://www.superteam.com.br/pt/privacy");

    await banner.getByRole("button", { name: "Decline" }).click();
    await expect(banner).toBeHidden();
    const consent = (await context.cookies()).find(
      (c) => c.name === "stbr_consent"
    );
    expect(consent?.value).toBe("v1.denied");

    await page.goto("/en");
    await expect(
      page.getByRole("region", { name: "Analytics cookies" })
    ).toBeHidden();

    const names = (await context.cookies()).map((c) => c.name);
    expect(names.filter((n) => /^((__)?ph_|_ga)/.test(n))).toEqual([]);
    expect(trackerRequests).toEqual([]);
  });

  test("the footer link opens it again", async ({ page }) => {
    await page.goto("/en");
    const banner = page.getByRole("region", { name: "Analytics cookies" });
    await banner.getByRole("button", { name: "Decline" }).click();
    await expect(banner).toBeHidden();

    await page.getByRole("button", { name: "Cookies and analytics" }).click();
    await expect(banner).toBeVisible();
  });

  // First-time visitors land on /start, and the open banner must not hide its
  // lowest control: the page leaves room for the banner, so the control scrolls
  // clear of it. Measured at full scroll, as in start-mobile.spec.ts.
  for (const viewport of [
    { width: 320, height: 568 },
    { width: 375, height: 812 },
  ]) {
    test.describe(() => {
      test.use({ viewport });

      test(`${viewport.width}x${viewport.height}: the lowest /start control takes a tap with the banner open`, async ({
        page,
      }) => {
        await page.goto("/en/start");
        await expect(
          page.getByRole("region", { name: "Analytics cookies" })
        ).toBeVisible();
        await expect(page.locator("main").last().locator("button")).toHaveCount(
          3
        );

        const control = await page.evaluate(() => {
          window.scrollTo({
            top: document.documentElement.scrollHeight,
            behavior: "instant",
          });
          const flow = [...document.querySelectorAll("main")].at(-1);
          const last = [...(flow?.querySelectorAll("button, a") ?? [])]
            .sort(
              (a, b) =>
                a.getBoundingClientRect().bottom -
                b.getBoundingClientRect().bottom
            )
            .at(-1);
          const banner = document.querySelector(
            "section[aria-labelledby=analytics-consent-title]"
          );
          if (!last || !banner) return null;
          const rect = last.getBoundingClientRect();
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2
          );
          return {
            bottom: rect.bottom,
            bannerTop: banner.getBoundingClientRect().top,
            tappable: !!hit && last.contains(hit),
          };
        });

        expect(control, "control and banner should render").not.toBeNull();
        expect(control!.tappable, "a tap should reach the control").toBe(true);
        expect(control!.bottom).toBeLessThanOrEqual(control!.bannerTop);
      });
    });
  }
});
