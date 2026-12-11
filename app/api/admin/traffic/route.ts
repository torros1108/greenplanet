import { cookies } from "next/headers"
import { adminCookie,isValidAdminSession } from "@/lib/adminAuth"
import { headers } from "next/headers"
import { parseSummary, SUMMARY_HEADER } from "@/lib/concept-traffic-policy"
export const dynamic = "force-dynamic"
const noStore={"Cache-Control":"private, no-store"}
function denied(status:number){return Response.json({error:"Ingen adgang"},{status,headers:noStore})}
export async function GET() {
  const cookieStore=await cookies()
  if(!(await isValidAdminSession(cookieStore.get(adminCookie())?.value))) return denied(401)
  const summary=parseSummary((await headers()).get(SUMMARY_HEADER))
  return Response.json(summary || {error:"Trafikdata ikke tilgængelige"},{status:summary?200:503,headers:noStore})
}
