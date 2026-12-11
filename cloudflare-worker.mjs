export * from "./.open-next/worker.js"
import nextWorker from "./.open-next/worker.js"
import { createFirstPartyBridge } from "./hoot-site-bridge.mjs"
const hootBridge = createFirstPartyBridge("greenplanet")


export default { ...nextWorker, async fetch(request, env, context) { const hoot = await hootBridge(request, env); return hoot ?? nextWorker.fetch(request, env, context) } }
