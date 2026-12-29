// What kind of computer the server runs on. A few features are the Mac's own and are not shown elsewhere.

import type { Status } from "@bunker/hub/api"

export const isMac = (system: Pick<Status["system"], "os">) => system.os.startsWith("macOS")
