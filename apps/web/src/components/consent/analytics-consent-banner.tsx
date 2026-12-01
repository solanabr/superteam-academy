"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  CONSENT_OPEN_EVENT,
  PRIVACY_POLICY_URL,
  readConsent,
  writeConsent,
  type ConsentChoice,
} from "@/lib/analytics/consent";
import { Button } from "@/components/ui/button";

const RESERVE_VAR = "--consent-banner-reserve";

/**
 * The analytics consent banner. It shows on every page until the visitor
 * chooses, and the footer and settings links open it again. It doesn't block
 * the page: Accept and Decline carry the same weight, and nothing is ticked in
 * advance. The choice goes to `writeConsent`, which the analytics provider
 * hears.
 *
 * While it is open, it reserves the space it covers at the bottom of the page
 * (`--consent-banner-reserve`, the layout's bottom padding), so the lowest
 * control on any page can scroll clear of it.
 */
export function AnalyticsConsentBanner() {
  const t = useTranslations("consent");
  const [open, setOpen] = useState(false);
  const banner = useRef<HTMLElement>(null);

  useEffect(() => {
    // The choice is a client cookie, so it is read after mount; the server
    // render shows nothing.
    if (readConsent() === null) setOpen(true);
    const reopen = () => setOpen(true);
    window.addEventListener(CONSENT_OPEN_EVENT, reopen);
    return () => window.removeEventListener(CONSENT_OPEN_EVENT, reopen);
  }, []);

  useEffect(() => {
    const element = banner.current;
    if (!open || !element) return;
    const root = document.documentElement;
    // From the banner's top edge to the bottom of the viewport: its height plus
    // the gap and the bottom nav under it.
    const update = () => {
      const reserve = Math.max(
        0,
        Math.ceil(window.innerHeight - element.getBoundingClientRect().top)
      );
      root.style.setProperty(RESERVE_VAR, `${reserve}px`);
    };
    update();
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(element);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      root.style.removeProperty(RESERVE_VAR);
    };
  }, [open]);

  if (!open) return null;

  const choose = (choice: ConsentChoice) => {
    writeConsent(choice);
    setOpen(false);
  };

  return (
    <section
      ref={banner}
      aria-labelledby="analytics-consent-title"
      className="fixed inset-x-4 bottom-[calc(var(--mobile-nav-height)+12px)] z-[210] mx-auto max-w-xl rounded-xl border border-border bg-card p-4 shadow-lg lg:bottom-6"
    >
      <h2
        id="analytics-consent-title"
        className="font-display text-base font-bold text-text"
      >
        {t("title")}
      </h2>
      <p className="mt-1 text-sm text-text-2">{t("body")}</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => choose("granted")}
        >
          {t("accept")}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => choose("denied")}
        >
          {t("decline")}
        </Button>
        <a
          href={PRIVACY_POLICY_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded-sm text-sm text-text-2 underline underline-offset-4 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          {t("privacy")}
        </a>
      </div>
    </section>
  );
}
