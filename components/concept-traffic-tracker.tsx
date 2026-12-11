"use client"
import { useEffect, useRef } from "react"
import { usePathname } from "next/navigation"
import { isConceptHost, isPublicTrafficPath, isTrafficTest, SIGNAL_PATH } from "@/lib/concept-traffic-policy"

function consented() { try { return localStorage.getItem("greenplanet-cookie-consent")==="accepted" } catch { return false } }
export function ConceptTrafficTracker() {
  const pathname=usePathname()
  const last=useRef({path:"",browser:false,interaction:false})
  useEffect(()=>{
    const url=new URL(window.location.href)
    if (!isConceptHost(url.hostname) || !isPublicTrafficPath(url.pathname) || isTrafficTest(url) || navigator.webdriver) return
    if (last.current.path!==pathname) last.current={path:pathname || "/",browser:false,interaction:false}
    const visible=()=>document.visibilityState==="visible" && consented() && window.location.pathname===url.pathname && !isTrafficTest(new URL(window.location.href))
    const signal=(step:"browser"|"interaction")=>{
      if (!visible() || last.current[step]) return
      last.current[step]=true
      void fetch(SIGNAL_PATH,{method:"POST",credentials:"omit",referrerPolicy:"no-referrer",keepalive:true,headers:{"Content-Type":"application/json"},body:JSON.stringify({step})}).catch(()=>undefined)
    }
    const browser=()=>signal("browser")
    const interact=(event:Event)=>{
      if (!event.isTrusted || !visible()) return
      if (event.target instanceof Element && event.target.closest('[role="dialog"],[aria-label="Cookievalg"],[data-analytics-control]')) return
      browser()
      signal("interaction")
    }
    browser()
    document.addEventListener("visibilitychange",browser)
    document.addEventListener("click",interact,true)
    document.addEventListener("keydown",interact,true)
    window.addEventListener("greenplanet-consent-change",browser)
    window.addEventListener("storage",browser)
    return ()=>{
      document.removeEventListener("visibilitychange",browser)
      document.removeEventListener("click",interact,true)
      document.removeEventListener("keydown",interact,true)
      window.removeEventListener("greenplanet-consent-change",browser)
      window.removeEventListener("storage",browser)
    }
  },[pathname])
  return null
}
