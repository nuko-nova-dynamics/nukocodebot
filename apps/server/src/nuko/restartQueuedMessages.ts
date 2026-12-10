import {
  nukoIsBot,
  type NukoBotCandidate,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

export const nukoContinueAfterRestart = (
  settings: ServerSettings | null | undefined,
  projectId: ProjectId | null | undefined,
): boolean =>
  settings != null &&
  resolveProjectSettings(settings, projectId ?? null).settings.continueThreadsAfterServerUpdate;

/**
 * On a Bot thread with restart continuation enabled, an unstarted user message interrupted before
 * the provider accepted it should be resent automatically after startup rather than sitting stuck
 * in the held queue waiting for a manual Resume click.
 */
export const nukoShouldAutoResendUnstartedBotRun = (
  thread: NukoBotCandidate | null | undefined,
  continueAfterRestart: boolean,
): boolean => continueAfterRestart && nukoIsBot(thread);

/**
 * On a Bot thread with restart continuation enabled, queued messages that were not already held
 * before a server restart (and were not stopped by the user) stay unheld so they run automatically
 * after the restart continuation or startup recovery.
 */
export const nukoShouldHoldQueuedBotRunOnRestart = (
  thread: NukoBotCandidate | null | undefined,
  continueAfterRestart: boolean,
  alreadyHeld: boolean,
  stoppedByUser: boolean,
): boolean => alreadyHeld || stoppedByUser || !(continueAfterRestart && nukoIsBot(thread));

/**
 * An unread steer requeued after a server restart cancelled its Bot run runs automatically when
 * restart continuation is enabled; otherwise it preserves the restart hold. User Stop already drops
 * unread steers before requeuing.
 */
export const nukoShouldHoldRequeuedSteerOnRestart = (
  thread: NukoBotCandidate | null | undefined,
  sourceStatus: string | undefined,
  continueAfterRestart: boolean,
): boolean => sourceStatus === "cancelled" && !(continueAfterRestart && nukoIsBot(thread));
