"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  CONSENT_OPEN_EVENT,
  PRIVACY_POLICY_URL,
  readConsent,
  writeConsent,
  type ConsentChoice,
} from "@/lib/analytics/consent";
import { Button } from "@/components/ui/button";

/**
 * The analytics consent banner. It shows on every page until the visitor
 * chooses, and the footer and settings links open it again. It doesn't block
 * the page: Accept and Decline carry the same weight, and nothing is ticked in
 * advance. The choice goes to `writeConsent`, which the analytics provider
 * hears.
 */
export function AnalyticsConsentBanner() {
  const t = useTranslations("consent");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    // The choice is a client cookie, so it is read after mount; the server
    // render shows nothing.
    if (readConsent() === null) setOpen(true);
    const reopen = () => setOpen(true);
    window.addEventListener(CONSENT_OPEN_EVENT, reopen);
    return () => window.removeEventListener(CONSENT_OPEN_EVENT, reopen);
  }, []);

  if (!open) return null;

  const choose = (choice: ConsentChoice) => {
    writeConsent(choice);
    setOpen(false);
  };

  return (
    <section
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
