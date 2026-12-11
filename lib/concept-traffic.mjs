import { isConceptHost, isPublicTrafficPath, isTrafficTest, SIGNAL_PATH, SUMMARY_HEADER, STEPS, parseSummary } from "./concept-traffic-policy.ts"

const bot = /bot\b|crawler|spider|slurp|headless|playwright|puppeteer|curl|wget|python-requests|uptime|monitoring|facebookexternalhit|preview/i
export function isKnownBot(request) {
  return request.cf?.botManagement?.verifiedBot === true || bot.test(request.headers.get("user-agent") || "")
}
export function countPage(request, response) {
  const url = new URL(request.url)
  return request.method === "GET" && isConceptHost(url.hostname) && isPublicTrafficPath(url.pathname) &&
    !isTrafficTest(url) && !isKnownBot(request) &&
    !request.headers.has("rsc") && !request.headers.has("next-router-prefetch") &&
    !/prefetch|prerender/i.test((request.headers.get("purpose") || "") + " " + (request.headers.get("sec-purpose") || "")) &&
    request.headers.get("sec-fetch-mode") === "navigate" &&
    response.ok && /text\/html/i.test(response.headers.get("content-type") || "")
}
async function readSignal(request) {
  const url = new URL(request.url)
  if (request.method !== "POST" || !isConceptHost(url.hostname) || isTrafficTest(url) || isKnownBot(request) ||
      request.headers.get("origin") !== url.origin || request.headers.get("sec-fetch-site") !== "same-origin" ||
      !/^application\/json(?:;|$)/i.test(request.headers.get("content-type") || "")) return null
  const reader = request.body?.getReader()
  if (!reader) return null
  let size = 0, body = ""
  const decoder = new TextDecoder()
  try {
    while (true) {
      const {done, value} = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 80) { void reader.cancel(); return null }
      body += decoder.decode(value, {stream:true})
    }
    const data = JSON.parse(body + decoder.decode())
    return data && Object.keys(data).length === 1 && ["browser","interaction"].includes(data.step) ? data.step : null
  } catch { return null } finally { reader.releaseLock() }
}
const dateFormat = new Intl.DateTimeFormat("en-CA", { timeZone:"Europe/Copenhagen", year:"numeric", month:"2-digit", day:"2-digit" })
function day(date = new Date()) {
  const parts = Object.fromEntries(dateFormat.formatToParts(date).map(p => [p.type,p.value]))
  return parts.year + "-" + parts.month + "-" + parts.day
}
function earlier(iso, days) {
  const value = new Date(iso + "T12:00:00Z")
  value.setUTCDate(value.getUTCDate() - days)
  return value.toISOString().slice(0,10)
}
export class ConceptTraffic {
  constructor(state) {
    this.sql = state.storage.sql
    this.sql.exec("CREATE TABLE IF NOT EXISTS counts (day TEXT NOT NULL, step TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(day, step))")
  }
  async fetch(request) {
    const path = new URL(request.url).pathname
    const today = day()
    if (path === "/increment" && request.method === "POST") {
      const {step} = await request.json()
      if (!STEPS.includes(step)) return new Response(null,{status:400})
      this.sql.exec("INSERT INTO counts(day,step,count) VALUES(?,?,1) ON CONFLICT(day,step) DO UPDATE SET count=count+1",today,step)
      this.sql.exec("DELETE FROM counts WHERE day < ?", earlier(today,34))
      return new Response(null,{status:204})
    }
    if (path === "/summary" && request.method === "GET") {
      const rows = this.sql.exec("SELECT step, SUM(CASE WHEN day = ? THEN count ELSE 0 END) AS today, SUM(count) AS week FROM counts WHERE day >= ? AND day <= ? GROUP BY step",today,earlier(today,6),today).toArray()
      return Response.json({day:today,rows:STEPS.map(step=>({step,today:0,week:0,...rows.find(row=>row.step===step)}))})
    }
    return new Response(null,{status:404})
  }
}
function stub(env) { return env.CONCEPT_TRAFFIC?.get(env.CONCEPT_TRAFFIC.idFromName("public-traffic-v1")) }
function record(env, context, step) {
  if (!env.CONCEPT_TRAFFIC) return
  context.waitUntil(Promise.resolve().then(()=>stub(env)?.fetch("https://traffic.internal/increment",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({step})})).catch(()=>undefined))
}
export async function withConceptTraffic(request, env, context, next) {
  const url = new URL(request.url)
  if (url.pathname === SIGNAL_PATH) {
    const step = await readSignal(request)
    if (step) record(env,context,step)
    return new Response(null,{status:step ? 204 : 400,headers:{"Cache-Control":"no-store"}})
  }
  let forwarded = request
  const admin = isConceptHost(url.hostname) && url.pathname === "/api/admin/traffic" && request.method === "GET"
  if (request.headers.has(SUMMARY_HEADER) || admin) {
    const headers = new Headers(request.headers)
    headers.delete(SUMMARY_HEADER)
    if (admin && (headers.has("cookie") || headers.has("cf-access-jwt-assertion") || headers.has("authorization"))) {
      try {
        const response = await stub(env)?.fetch("https://traffic.internal/summary",{signal:AbortSignal.timeout(1500)})
        const summary = response?.ok ? parseSummary(await response.text()) : null
        if (summary) headers.set(SUMMARY_HEADER, JSON.stringify(summary))
      } catch { /* Analytics must never block the main application. */ }
    }
    forwarded = new Request(request,{headers})
  }
  const response = await next(forwarded)
  if (countPage(request,response)) record(env,context,"view")
  return response
}
