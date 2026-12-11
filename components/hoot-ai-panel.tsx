"use client"

import { useEffect, useRef, useState } from "react"
import type { FormEvent } from "react"

type TurnstileApi = {
  render: (el: HTMLElement, options: {sitekey: string; action: string; appearance: "interaction-only"; callback: (token: string) => void; "expired-callback": () => void; "error-callback": () => void; "timeout-callback": () => void}) => string
  reset: (id: string) => void
  remove: (id: string) => void
}
const turnstile = (): TurnstileApi | undefined => (window as unknown as {turnstile?: TurnstileApi}).turnstile
const personal = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b|\b(?:\d[ -]?){8,19}\b/

export function HootAiPanel({sitekey}: {sitekey: string}) {
  const [consent, setConsent] = useState(false)
  const [securityError, setSecurityError] = useState(false)
  const [securityAttempt, setSecurityAttempt] = useState(0)
  const [challengeReady, setChallengeReady] = useState(false)
  const [language, setLanguage] = useState<"da" | "en">("da")
  const [question, setQuestion] = useState("")
  const [answer, setAnswer] = useState("")
  const [asked, setAsked] = useState("")
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const target = useRef<HTMLDivElement>(null)
  const widget = useRef<string | null>(null)
  const token = useRef("")
  const pending = useRef<AbortController | null>(null)
  const en = language === "en"
  const fallback = en ? "AI is unavailable. Please use our digital guide below." : "AI er ikke tilgængelig lige nu. Brug vores digitale vejviser nedenfor."

  useEffect(() => { setLanguage(navigator.language.toLowerCase().startsWith("da") ? "da" : "en") }, [])

  // The provider is loaded only after explicit consent. Observe the actual
  // global API, rather than relying on a framework script-ready callback.
  useEffect(() => {
    if (!consent) return
    let disposed = false
    let api: TurnstileApi | undefined
    let interval: number | undefined
    const clearPoll = () => { if (interval !== undefined) window.clearInterval(interval) }
    const fail = () => {
      if (!disposed) { token.current = ""; setChallengeReady(false); setSecurityError(true) }
    }
    const render = () => {
      if (disposed || widget.current !== null || !target.current) return
      const readyApi = turnstile()
      if (!readyApi || typeof readyApi.render !== "function") return
      api = readyApi
      clearPoll()
      try {
        widget.current = api.render(target.current, {
          sitekey, action: "hoot_ai", appearance: "interaction-only",
          callback: (value: string) => {
            if (!disposed && typeof value === "string" && value.length > 0) {
              token.current = value; setChallengeReady(true); setSecurityError(false)
            }
          },
          "expired-callback": fail,
          "error-callback": fail,
          "timeout-callback": fail,
        })
      } catch { fail() }
    }
    token.current = ""; setChallengeReady(false); setSecurityError(false)
    const source = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
    if (typeof turnstile()?.render !== "function" && !Array.from(document.scripts).some(script => script.src === source)) {
      const script = document.createElement("script")
      script.id = "hoot-ai-turnstile"
      script.dataset.hootAiScript = "true"
      script.src = source
      script.async = true
      script.defer = true
      document.head.appendChild(script)
    }
    interval = window.setInterval(render, 200)
    render()
    const deadline = window.setTimeout(() => { clearPoll(); if (widget.current === null) fail() }, 12000)
    return () => {
      disposed = true; clearPoll(); window.clearTimeout(deadline)
      token.current = ""; setChallengeReady(false)
      if (widget.current !== null) { try { api?.remove(widget.current) } catch {} }
      widget.current = null
    }
  }, [consent, sitekey, securityAttempt])

  // Also bound the wait for a fresh token after a completed question.
  useEffect(() => {
    if (!consent || challengeReady || busy || securityError) return
    const deadline = window.setTimeout(() => setSecurityError(true), 12000)
    return () => window.clearTimeout(deadline)
  }, [consent, challengeReady, busy, securityError, securityAttempt])

  function retrySecurity() {
    if (!consent || busy) return
    const script = document.getElementById("hoot-ai-turnstile")
    if (typeof turnstile()?.render !== "function" && script?.dataset.hootAiScript === "true") script.remove()
    token.current = ""; setChallengeReady(false); setSecurityError(false)
    setSecurityAttempt(n => n+1)
  }

  useEffect(() => () => { pending.current?.abort() }, [])

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const q = question.trim()
    if (!consent || pending.current || !token.current || !q || q.length > 400) return
    if (personal.test(q)) { setNotice(en ? "Please remove personal details." : "Fjern venligst personlige oplysninger."); return }
    const oneToken = token.current
    token.current = ""; setChallengeReady(false); setBusy(true); setNotice(""); setAnswer(""); setAsked(q)
    const controller = new AbortController()
    pending.current = controller
    const timer = window.setTimeout(() => controller.abort(), 12000)
    try {
      const r = await fetch("/api/hoot/ai", {
        method: "POST", credentials: "omit", cache: "no-store", redirect: "error",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({question: q, language, consent: true, token: oneToken}),
        signal: controller.signal,
      })
      const body = r.ok ? await r.json() : null
      if (!body || typeof body.answer !== "string" || !body.answer.trim() || body.answer.length > 750 || personal.test(body.answer)) throw new Error("unavailable")
      if (!controller.signal.aborted) { setAnswer(body.answer); setQuestion("") }
    } catch { if (!controller.signal.aborted || pending.current === controller) setNotice(fallback) }
    finally {
      window.clearTimeout(timer)
      if (pending.current === controller) {
        pending.current = null; setBusy(false)
        setSecurityError(false)
        if (widget.current !== null) { try { turnstile()?.reset(widget.current) } catch { setSecurityError(true) } } else { setSecurityError(true) }
      }
    }
  }

  return (
    <section aria-label={en ? "Noelle AI assistant" : "Noelle AI-assistent"} style={{padding:"1rem", border:"1px solid #c8d5ce", borderRadius:"8px", marginBottom:"1rem"}}>
      <label>{en ? "Language" : "Sprog"} <select value={language} onChange={e => setLanguage(e.target.value === "en" ? "en" : "da")} disabled={busy}><option value="da">Dansk</option><option value="en">English</option></select></label>
      <p style={{margin:".75rem 0"}}>{en ? "Ask Noelle about Greenplanet. Noelle uses AI and may make mistakes. Do not share personal or confidential information." : "Spørg Noelle om Greenplanet. Noelle bruger AI og kan tage fejl. Del ikke personlige eller fortrolige oplysninger."}</p>
      <label><input type="checkbox" checked={consent} disabled={busy} onChange={e => { setConsent(e.target.checked); setNotice(""); setAnswer(""); setAsked(""); if (!e.target.checked) { token.current = ""; setChallengeReady(false); setQuestion("") } }} /> {en ? "I agree to send my question to OpenAI to receive an AI answer." : "Jeg accepterer, at mit spørgsmål sendes til OpenAI for at få et AI-svar."}</label>
      <p style={{margin:'.5rem 0'}}><a href="/hoot-ai/privacy" style={{textDecoration:'underline'}}>{en ? 'About privacy and the AI chat' : 'Privatliv og AI-chat'}</a></p>
      {consent && (
        <>
          <form onSubmit={ask} style={{display:"grid",gap:".75rem",marginTop:".75rem"}}>
            <label>{en ? "Your question" : "Dit spørgsmål"}<textarea value={question} maxLength={400} onChange={e => setQuestion(e.target.value)} disabled={busy} rows={3} style={{display:"block",width:"100%",border:"1px solid #aab7bc",borderRadius:"6px",padding:".5rem"}} /></label>
            <div ref={target} />{!challengeReady && !busy && !securityError && <p role="status" style={{fontSize:"0.875rem",margin:0}}>{en ? "Automatic security check…" : "Automatisk sikkerhedskontrol…"}</p>}
            {securityError && !challengeReady && !busy && <div role="status" style={{fontSize:"0.875rem"}}><p>{en ? "The security check could not finish. Try again, or use the digital guide below." : "Sikkerhedskontrollen kunne ikke gennemføres. Prøv igen, eller brug den digitale vejviser nedenfor."}</p><button type="button" onClick={retrySecurity} style={{textDecoration:"underline"}}>{en ? "Retry security check" : "Prøv sikkerhedskontrol igen"}</button></div>}
            <button type="submit" disabled={!challengeReady || busy || !question.trim()} style={{padding:".65rem",borderRadius:"6px",background:"#52657c",color:"#fff"}}>{busy ? (en ? "Thinking…" : "Et øjeblik…") : (en ? "Ask Noelle" : "Spørg Noelle")}</button>
          </form>
        </>
      )}
      {asked && <p style={{marginTop:".75rem",padding:".65rem",borderRadius:"8px",background:"#e0ece5",overflowWrap:"anywhere"}}><strong>{en ? "You" : "Dig"}:</strong> {asked}</p>}
      <div aria-live="polite" style={{marginTop:".75rem",whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{answer ? <><strong>Noelle:</strong> {answer}</> : notice}</div>
      {(asked || question) && <button type="button" disabled={busy} onClick={() => {setQuestion(""); setAnswer(""); setAsked(""); setNotice("")}} style={{marginTop:".75rem",textDecoration:"underline"}}>{en ? "New question" : "Nyt spørgsmål"}</button>}
    </section>
  )
}
