import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { readAloudController } from "../../read-aloud/playback";
import { alertReadAloudError } from "../../read-aloud/ReadAloudButton";
import { useReadAloudSettings } from "../../read-aloud/useReadAloudSettings";

export interface NukoReadAloud {
  readonly id: string;
  readonly windowsDrivePaths: boolean | undefined;
}

export function useReadAloudAction(
  message: NukoReadAloud | undefined,
  text: string,
): { readonly title: string; readonly run: () => void } | null {
  const gt = useGT();
  const settings = useReadAloudSettings();
  const id = message?.id ?? "";
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  if (message === undefined || settings.provider === "off" || text.trim() === "") return null;
  return {
    title:
      action === "cancel"
        ? gt`Cancel speech generation`
        : action === "stop"
          ? gt`Stop reading`
          : action === "resume"
            ? gt`Resume reading`
            : gt`Read aloud`,
    run: () => {
      void readAloudController
        .toggle(id, text, settings, { windowsDrivePaths: message.windowsDrivePaths })
        .then(() => alertReadAloudError(id, gt`Could not read aloud`));
    },
  };
}
