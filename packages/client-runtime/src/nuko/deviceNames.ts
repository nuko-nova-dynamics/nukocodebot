import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatConjunctionList } from "../listFormat.ts";

const NAMED = 3;

export function nukoDeviceNames(
  names: ReadonlyArray<string>,
  locale: string,
  resolve: M = mSource,
): string {
  const more = names.length - NAMED;
  return formatConjunctionList(
    more > 0
      ? [
          ...names.slice(0, NAMED),
          resolve(
            msg({
              context: "end of a list of devices: how many are not named",
            })`${{ count: more }} more`,
          ),
        ]
      : names,
    locale,
    resolve,
  );
}
