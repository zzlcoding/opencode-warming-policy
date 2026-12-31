import { getPassed, resetTestLog } from "./helpers/harness.mjs"
import { run as runBasicWarming } from "./cases/basic-warming.test.mjs"
import { run as runRetryCache } from "./cases/retry-cache.test.mjs"
import { run as runPrecompactCompaction } from "./cases/precompact-compaction.test.mjs"
import { run as runSessionLifecycle } from "./cases/session-lifecycle.test.mjs"
import { run as runRequestCancellation } from "./cases/request-cancellation.test.mjs"

try {
  resetTestLog()
  await runBasicWarming()
  await runRetryCache()
  await runPrecompactCompaction()
  await runSessionLifecycle()
  await runRequestCancellation()
  console.log("All tests passed:", getPassed())
  process.exit(0)
} catch (e) {
  console.error(e)
  process.exit(1)
}
