"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { analyticsPage, syncAnalytics, clearAnalyticsCookies } from "../lib/ga4-page-tracking";

const consentStorageKey = "greenplanet-cookie-consent";
const googleAnalyticsId = "G-53L8K46EHN";

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
    "ga-disable-G-53L8K46EHN"?: boolean;
  }
}

export function hasAnalyticsConsent() {
  if (typeof window === "undefined") return false;
  try { return window.localStorage.getItem(consentStorageKey) === "accepted"; } catch { return false; }
}

export function openCookieSettings() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event("greenplanet-open-cookie-settings"));
}

export default function AnalyticsConsent() {
  const pathname = usePathname();
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);

  useEffect(() => {
    let stored: string | null = null;
    try { stored = window.localStorage.getItem(consentStorageKey); } catch { /* No stored consent. */ }
    setChoice(stored === "accepted" || stored === "declined" ? stored : null);
    setReady(true);

    function openSettings() {
      setOpen(true);
    }

    window.addEventListener("greenplanet-open-cookie-settings", openSettings);
    return () => window.removeEventListener("greenplanet-open-cookie-settings", openSettings);
  }, []);

  useEffect(() => { syncAnalytics(googleAnalyticsId, choice === "accepted"); }, [choice, pathname]);

  function choose(nextChoice: "accepted" | "declined") {
    try { window.localStorage.setItem(consentStorageKey, nextChoice); } catch { nextChoice = "declined"; }
    setChoice(nextChoice);
    setOpen(false);
    syncAnalytics(googleAnalyticsId, nextChoice === "accepted");
    if (nextChoice === "declined") clearAnalyticsCookies(googleAnalyticsId);
    window.dispatchEvent(new Event("greenplanet-consent-change"));

  }

  if (!ready || (choice && !open) || !analyticsPage(window.location.href, navigator.webdriver)) return null;

  return (
    <div className="cookie-consent" role="dialog" aria-live="polite" aria-label="Cookievalg">
      <div>
        <strong>Cookies og statistik</strong>
        <p>Vi bruger nødvendige funktioner til kurv og checkout. Med dit samtykke bruger vi Google Analytics og vores egen samlede statistik over besøg og interaktioner til at forstå, hvilke sider og kurve der fungerer bedst.</p>
      </div>
      <div className="cookie-consent-actions">
        <button className="btn" onClick={() => choose("declined")}>Kun nødvendige</button>
        <button className="btn primary" onClick={() => choose("accepted")}>Accepter statistik</button>
      </div>
    </div>
  );
}
