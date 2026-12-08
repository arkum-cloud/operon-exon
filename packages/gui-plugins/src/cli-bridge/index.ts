import { Plugin } from "@opencode/plugin/gui"
import en from "./i18n/en"
import fr from "./i18n/fr"

/**
 * The CLI bridge: the conversations the `claude` and `agy` CLIs recorded, their transcripts, and the approvals a
 * turn waits on. The server's `CliBridgePlugin` owns the runs and serves them over the `opencode.cli` RPC; this
 * plugin only shows them.
 */
export default Plugin.define({ i18n: { en, fr } })
