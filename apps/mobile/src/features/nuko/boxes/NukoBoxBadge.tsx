import type { NukoBoxSummary } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { nukoBoxBadgeText } from "./boxes";

/** Opens the badge's details, as web's tooltip shows them. */
export function useShowNukoBoxDetails() {
  const gt = useGT();
  const resolve = useMessages();
  return (summary: NukoBoxSummary) =>
    Dialog.alert(gt`Instabox box`, nukoBoxBadgeText(summary, resolve).details);
}
