import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { getMessages } from "gt-react-native";

import * as Dialog from "../../../components/ui/Dialog";

/** An alert for a failed command, as the scheduled task screen shows one. */
export function alertOnFailure(title: string, result: AtomCommandResult<unknown, unknown>): void {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  void getMessages().then((m) =>
    Dialog.alert(title, errorDisplayMessage(error, m) ?? String(error)),
  );
}
