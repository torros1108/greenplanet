export { ConceptTraffic } from "./lib/concept-traffic.mjs"
import { withConceptTraffic } from "./lib/concept-traffic.mjs"
export * from "./.open-next/worker.js"
import nextWorker from "./.open-next/worker.js"
import { createFirstPartyBridge } from "./hoot-site-bridge.mjs"
const hootBridge = createFirstPartyBridge("greenplanet")


export default { ...nextWorker, async fetch(request, env, context) { return withConceptTraffic(request, env, context, async forwarded => { const hoot = await hootBridge(forwarded, env); return hoot ?? nextWorker.fetch(forwarded, env, context) }) } }
