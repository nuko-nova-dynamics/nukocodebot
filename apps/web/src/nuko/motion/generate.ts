// oxlint-disable effecttsgo/node-builtin-import -- a build-time script that writes one file.
// Rewrites motion.generated.css from packages/shared/src/nuko/motionTokens.ts: node apps/web/src/nuko/motion/generate.ts
import * as NodeFS from "node:fs";

import { nukoMotionCss } from "./motionCss.ts";

NodeFS.writeFileSync(new URL("./motion.generated.css", import.meta.url), nukoMotionCss());
