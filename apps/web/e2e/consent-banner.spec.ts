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
});
