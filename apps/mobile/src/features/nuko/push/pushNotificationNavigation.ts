import { StackActions } from "@react-navigation/native";
import * as Effect from "effect/Effect";
import * as Notifications from "expo-notifications";
import { getMessages, type M, msg, type Msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { rootNavigationRef, whenRootNavigationReady } from "../../../lib/rootNavigation";
import {
  PUSH_APPROVAL_CATEGORY,
  PUSH_APPROVAL_NO,
  PUSH_APPROVAL_YES,
  pushChatPath,
  takePushResponse,
  type PushResponse,
} from "./pushNotificationResponse";
import { resolvePushResponse, type PushOutcome } from "./pushResponseRuntime";

const FOREGROUND_ACTION = { isAuthenticationRequired: true, opensAppToForeground: true };

export function registerNukoPushApprovalCategory(): void {
  if (Platform.OS !== "ios") return;
  void getMessages()
    .then((m) =>
      Notifications.setNotificationCategoryAsync(PUSH_APPROVAL_CATEGORY, [
        {
          identifier: PUSH_APPROVAL_YES,
          buttonTitle: m(msg({ context: "answer to a yes or no question" })`Yes`),
          options: FOREGROUND_ACTION,
        },
        {
          identifier: PUSH_APPROVAL_NO,
          buttonTitle: m(msg({ context: "answer to a yes or no question" })`No`),
          options: FOREGROUND_ACTION,
        },
      ]),
    )
    .catch(() => console.warn("Could not register iOS approval actions."));
}

const waitForActive = Effect.callback<void>((resume) => {
  if (AppState.currentState === "active") {
    resume(Effect.void);
    return;
  }
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") {
      subscription.remove();
      resume(Effect.void);
    }
  });
  return Effect.sync(() => subscription.remove());
}).pipe(Effect.timeoutOption("7 seconds"));

const NOTICES: Partial<Record<PushOutcome, string | Msg>> = {
  offline: msg("Nuko couldn’t reach this environment."),
  permissions: msg("This connection cannot respond to approvals."),
  resolved: msg("This item is no longer waiting for you."),
  "reply-unconfirmed": msg("Nuko couldn’t confirm your answer. Check the chat."),
  unknown: msg("This environment is no longer saved on this iPhone."),
};

function presentPushOutcome(
  response: PushResponse,
  result: PushOutcome,
  navigate: (path: string) => void,
  m: M,
): void {
  if (result === "review" && response.target.kind !== "chat") {
    rootNavigationRef.dispatch(StackActions.push("NukoPushNeedsYou", { target: response.target }));
    return;
  }
  if (result !== "unknown") navigate(pushChatPath(response.target));
  const notice = NOTICES[result];
  if (notice) Dialog.alert(m(notice));
}

export function installNukoPushNavigation(navigate: (path: string) => void): {
  readonly handleResponse: (response: Notifications.NotificationResponse) => boolean;
  readonly dispose: () => void;
} {
  const lifetime = new AbortController();
  const seen = new Set<string>();
  const activeAnswers = new Set<string>();
  registerNukoPushApprovalCategory();
  const handle = async (response: PushResponse) => {
    const foreground = await Effect.runPromise(waitForActive, { signal: lifetime.signal });
    if (foreground._tag === "None" || AppState.currentState !== "active") return;

    const request = new AbortController();
    const abort = () => request.abort();
    lifetime.signal.addEventListener("abort", abort, { once: true });
    const appState = AppState.addEventListener("change", (state) => {
      if (state !== "active") abort();
    });
    try {
      const result = await resolvePushResponse(response, request.signal);
      const m = await getMessages();
      if (request.signal.aborted) return;
      whenRootNavigationReady(() => {
        if (!lifetime.signal.aborted && AppState.currentState === "active")
          presentPushOutcome(response, result, navigate, m);
      });
    } finally {
      appState.remove();
      lifetime.signal.removeEventListener("abort", abort);
    }
  };
  return {
    handleResponse(response) {
      if (
        Platform.OS !== "ios" ||
        response.notification.request.content.data?.nukoPush === undefined
      )
        return false;
      const id = response.notification.request.identifier;
      if (Notifications.getLastNotificationResponse()?.notification.request.identifier === id)
        Notifications.clearLastNotificationResponse();
      const parsed = takePushResponse(seen, response, Notifications.DEFAULT_ACTION_IDENTIFIER);
      if (parsed === null) return true;
      const { decision, target } = parsed;
      const key =
        decision !== null && target.kind === "approval"
          ? JSON.stringify([target.environmentId, target.threadId, target.requestId])
          : null;
      if (key !== null && activeAnswers.has(key)) return true;
      if (key !== null) activeAnswers.add(key);
      void handle(parsed)
        .catch(() => {
          if (!lifetime.signal.aborted) console.warn("Could not open a Nuko notification.");
        })
        .finally(() => {
          if (key !== null) activeAnswers.delete(key);
        });
      return true;
    },
    dispose: () => lifetime.abort(),
  };
}
