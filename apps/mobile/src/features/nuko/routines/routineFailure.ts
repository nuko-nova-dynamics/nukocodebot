import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";

import * as Dialog from "../../../components/ui/Dialog";
import { m } from "../../../i18n/messages";

/** An alert for a failed command, as the scheduled task screen shows one. */
export function alertOnFailure(title: string, result: AtomCommandResult<unknown, unknown>): void {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  Dialog.alert(title, errorDisplayMessage(error, m) ?? String(error));
}
