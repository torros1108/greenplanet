// GA4: first-party consent, one explicit page_view per public navigation.
// No private query parameters, test runs, or preview-host traffic.
const productionHosts = ["greenplanet.dk"]
const privatePage = /^\/(admin|api)(\/|$)/
const campaignKeys = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_id"])
export function analyticsPage(location: string, webdriver = false) {
  try {
    const url = new URL(location)
    if (url.protocol !== "https:" || !productionHosts.includes(url.hostname.toLowerCase().replace(/^www\./, "")) || webdriver || privatePage.test(url.pathname)) return null
    if (["test", "qa", "review", "debug_mode"].some(key => url.searchParams.has(key))) return null
    const clean = new URL(url.origin + url.pathname)
    for (const [key, value] of url.searchParams) if (campaignKeys.has(key) && /^[\w .-]{1,100}$/.test(value)) clean.searchParams.set(key, value)
    return { page_location: clean.href, page_path: clean.pathname + clean.search }
  } catch { return null }
}
function safeReferrer(value: string) {
  try {
    const url = new URL(value)
    if (!["https:", "http:"].includes(url.protocol)) return ""
    return url.origin
  } catch { return "" }
}
export type AnalyticsTarget = { dataLayer?: unknown[]; gtag?: (...args: unknown[]) => void }
export function createPageTracker(id: string) {
  let configured = false
  let active = false
  let lastLocation = ""
  return {
    sync(target: AnalyticsTarget, location: string, referrer: string, consent: boolean, webdriver = false) {
      const page = consent ? analyticsPage(location, webdriver) : null
      const flags = target as Record<string, unknown>
      flags[`ga-disable-${id}`] = !page
      if (!page) {
        if (active) target.gtag?.("consent", "update", { analytics_storage: "denied" })
        active = false
        lastLocation = ""
        return false
      }
      target.dataLayer ||= []
      target.gtag ||= function () { target.dataLayer?.push(arguments) }
      const gtag = target.gtag
      if (!configured) gtag("consent", "default", { analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" })
      if (!active) gtag("consent", "update", { analytics_storage: "granted" })
      active = true
      const params = { ...page, page_referrer: safeReferrer(referrer), page_title: new URL(page.page_location).pathname }
      gtag("set", params)
      if (!configured) {
        gtag("js", new Date())
        gtag("config", id, { ...params, send_page_view: false, allow_google_signals: false, allow_ad_personalization_signals: false })
        configured = true
      }
      if (lastLocation !== page.page_location) {
        lastLocation = page.page_location
        gtag("event", "page_view", { ...params, send_to: id })
      }
      return true
    },
  }
}
let tracker: ReturnType<typeof createPageTracker> | undefined
let trackerId = ""
export function syncAnalytics(id: string, consent: boolean) {
  if (!/^G-[A-Z0-9]+$/.test(id) || typeof window === "undefined") return false
  try {
    if (!tracker || trackerId !== id) { tracker = createPageTracker(id); trackerId = id }
    if (!tracker.sync(window as AnalyticsTarget, window.location.href, document.referrer, consent, navigator.webdriver)) return false
    if (!document.querySelector(`script[data-project-ga="${id}"]`)) {
      const script = document.createElement("script")
      script.async = true
      script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`
      script.dataset.projectGa = id
      script.onerror = () => script.remove()
      document.head.appendChild(script)
    }
    return true
  } catch { return false }
}

export function clearAnalyticsCookies(id: string) {
  try {
    const host = window.location.hostname
    const root = host.split(".").slice(-2).join(".")
    for (const name of ["_ga", "_gid", "_gat", `_ga_${id.replace("G-", "")}`]) {
      for (const domain of ["", `; domain=${host}`, `; domain=.${root}`]) document.cookie = `${name}=; Max-Age=0; path=/${domain}; SameSite=Lax`
    }
  } catch { /* Cookie access can be blocked by the browser. */ }
}
