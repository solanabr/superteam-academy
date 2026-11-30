// @vitest-environment jsdom
// The banner: shown until the visitor chooses, two equal buttons, the choice
// stored and announced, and a way back to it.
import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "@/messages/en.json";
import ptMessages from "@/messages/pt-BR.json";
import { openConsentBanner, readConsent } from "@/lib/analytics/consent";
import { AnalyticsConsentBanner } from "../analytics-consent-banner";

function clearCookies() {
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  }
}

function renderBanner(locale = "en", msgs: typeof messages = messages) {
  return render(
    <NextIntlClientProvider locale={locale} messages={msgs}>
      <AnalyticsConsentBanner />
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  clearCookies();
});

describe("AnalyticsConsentBanner", () => {
  it("shows for a fresh visitor, with the copy and the privacy link", async () => {
    renderBanner();

    expect(await screen.findByText("Analytics cookies")).toBeTruthy();
    expect(
      screen.getByText(
        'We use PostHog and Google Analytics to understand how the site is used and to improve it. They turn on only if you accept, and you can change your choice at any time under "Cookies and analytics".'
      )
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "Privacy policy" });
    expect(link.getAttribute("href")).toBe(
      "https://www.superteam.com.br/pt/privacy"
    );
  });

  it("gives Accept and Decline the same look", async () => {
    renderBanner();
    const accept = await screen.findByRole("button", { name: "Accept" });
    const decline = screen.getByRole("button", { name: "Decline" });
    expect(accept.className).toBe(decline.className);
  });

  it("Accept stores the grant and closes", async () => {
    renderBanner();
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));

    expect(readConsent()).toBe("granted");
    expect(screen.queryByText("Analytics cookies")).toBeNull();
  });

  it("Decline stores the refusal and closes", async () => {
    renderBanner();
    fireEvent.click(await screen.findByRole("button", { name: "Decline" }));

    expect(readConsent()).toBe("denied");
    expect(screen.queryByText("Analytics cookies")).toBeNull();
  });

  it("stays closed once a choice is stored", () => {
    document.cookie = "stbr_consent=v1.denied; Path=/";
    renderBanner();
    expect(screen.queryByText("Analytics cookies")).toBeNull();
  });

  it("opens again from the footer or settings link", async () => {
    document.cookie = "stbr_consent=v1.denied; Path=/";
    renderBanner();
    expect(screen.queryByText("Analytics cookies")).toBeNull();

    act(() => openConsentBanner());

    expect(await screen.findByText("Analytics cookies")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(readConsent()).toBe("granted");
  });

  it("reserves room at the bottom of the page while open, and frees it after a choice", async () => {
    renderBanner();
    await screen.findByText("Analytics cookies");
    const reserve = () =>
      document.documentElement.style.getPropertyValue(
        "--consent-banner-reserve"
      );

    expect(reserve()).toMatch(/^\d+px$/);

    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(reserve()).toBe("");
  });

  it("speaks Portuguese on the pt-BR site", async () => {
    renderBanner("pt-BR", ptMessages as typeof messages);
    expect(await screen.findByText("Cookies de análise")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Aceitar" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Recusar" })).toBeTruthy();
  });
});
