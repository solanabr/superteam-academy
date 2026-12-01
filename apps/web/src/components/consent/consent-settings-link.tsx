"use client";

import { useTranslations } from "next-intl";
import { openConsentBanner } from "@/lib/analytics/consent";

/** "Cookies and analytics": opens the consent banner again. */
export function ConsentSettingsLink({ className }: { className?: string }) {
  const t = useTranslations("consent");
  return (
    <button type="button" onClick={openConsentBanner} className={className}>
      {t("footerLink")}
    </button>
  );
}
