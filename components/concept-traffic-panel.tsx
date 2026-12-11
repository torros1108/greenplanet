"use client"
import { useEffect, useState } from "react"
import { HOST, parseSummary, type TrafficSummary } from "@/lib/concept-traffic-policy"
const labels={view:"Filtrerede sidevisninger",browser:"Synlige sidebesøg med samtykke",interaction:"Sidebesøg med aktiv interaktion"}
export function ConceptTrafficPanel() {
  const [summary,setSummary]=useState<TrafficSummary|null>(null)
  const [state,setState]=useState<"loading"|"ready"|"unavailable">("loading")
  useEffect(()=>{
    const controller=new AbortController()
    fetch("/api/admin/traffic",{cache:"no-store",credentials:"same-origin",signal:controller.signal})
      .then(async res=>{const data=res.ok?parseSummary(await res.text()):null;if(controller.signal.aborted)return;setSummary(data);setState(data?"ready":"unavailable")})
      .catch(()=>{if(!controller.signal.aborted)setState("unavailable")})
    return ()=>controller.abort()
  },[])
  return <section aria-label="Trafikoverblik" style={{background:"#fff",color:"#202820",border:"1px solid #d7ddd7",borderRadius:12,padding:20,marginBlock:16}}>
    <h2 style={{fontSize:20,fontWeight:600,marginBottom:6}}>Trafikoverblik · {HOST}</h2>
    <p style={{fontSize:14,marginBottom:12}}>I dag og seneste 7 dage (dansk tid). Kendte robotter og automatiske forudindlæsninger filtreres fra. Browser- og interaktionssignaler kræver statistik-samtykke og er ikke et bevis på unikke personer.</p>
    {state==="loading"?<p role="status">Henter trafiktal…</p>:state==="unavailable"?<p role="status">Trafikdata er ikke tilgængelige endnu.</p>:summary&&<div style={{overflowX:"auto"}}><table style={{width:"100%",textAlign:"left",borderCollapse:"collapse"}}><thead><tr><th scope="col">Måling</th><th scope="col">I dag</th><th scope="col">7 dage</th></tr></thead><tbody>{summary.rows.map(row=><tr key={row.step}><th scope="row" style={{fontWeight:400,padding:"8px 0"}}>{labels[row.step]}</th><td>{row.today.toLocaleString("da-DK")}</td><td>{row.week.toLocaleString("da-DK")}</td></tr>)}</tbody></table></div>}
    <p style={{fontSize:12,marginTop:12,opacity:.75}}>Kun trafik på offentlige sider fra aktiveringstidspunktet. Tallene er ikke antal unikke brugere. En person kan besøge flere sider.</p>
  </section>
}
