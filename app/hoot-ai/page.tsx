import { redirect } from "next/navigation"
import { HootAiPanel } from "@/components/hoot-ai-panel"
export default function HootAiPage() {
 const key=process.env.NEXT_PUBLIC_HOOT_CHAT_TURNSTILE_SITE_KEY
 if(process.env.NEXT_PUBLIC_HOOT_CHAT_AI_ENABLED !== "true" || !key) redirect("/hoot-chat.html")
 return <main style={{maxWidth:"48rem",margin:"2rem auto",padding:"0 1rem"}}><h1>🦉 Noelle · Greenplanet</h1><HootAiPanel sitekey={key}/><p><a href="/hoot-chat.html">Digital vejviser / Digital guide ↗</a></p><p><a href="/">Tilbage / Back</a></p></main>
}
