export const HOST = "greenplanet.dk"
const PATHS: readonly string[] = ["/","/babygaver","/firmagaver","/gaveaesker","/move","/newsletter","/wellness"]
const PREFIXES: readonly string[] = ["/gaveaesker","/giftboxes","/products"]
export const STEPS = ["view","browser","interaction"] as const
export type Step = typeof STEPS[number]
export type TrafficSummary = {day:string;rows:{step:Step;today:number;week:number}[]}
export const SIGNAL_PATH = "/api/traffic/browser-signal"
export const SUMMARY_HEADER = "x-concept-internal-traffic-v1"
export function isConceptHost(hostname:string) { return hostname === HOST || hostname === "www."+HOST }
export function isPublicTrafficPath(pathname:string) {
  const path = pathname.replace(/\/$/,"") || "/"
  return PATHS.includes(path) || PREFIXES.some(prefix=>path.startsWith(prefix+"/"))
}
export function isTrafficTest(url:URL) { return ["test","review","qa","debug_mode"].some(k=>url.searchParams.has(k)) }
export function parseSummary(text:string|null):TrafficSummary|null {
  if (!text || text.length>2000) return null
  try {
    const data=JSON.parse(text) as TrafficSummary
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data.day) || !Array.isArray(data.rows) || data.rows.length!==STEPS.length) return null
    if (!STEPS.every(step=>data.rows.filter(r=>r.step===step && Number.isSafeInteger(r.today) && Number.isSafeInteger(r.week) && r.today>=0 && r.week>=r.today).length===1)) return null
    return data
  } catch { return null }
}
