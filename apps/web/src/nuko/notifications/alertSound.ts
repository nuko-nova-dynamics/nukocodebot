import inputUrl from "~/assets/notification-input.mp3";

/**
 * The chime of a Bot's needs-you alert, separate from upstream's player in `threadNotifications`
 * because the cross-window claim needs to know, at the moment it claims, that this window can play
 * it: its audio is unlocked and the sound is decoded. Upstream's player only finds out after an
 * await, and returns nothing either way.
 */
let context: AudioContext | undefined;
let decoded: AudioBuffer | undefined;
let loading = false;
/** When the current chime ends, on the audio context's clock. */
let playingUntil = 0;

/**
 * Unlocks this window's chime. A browser starts audio only from a user gesture, so it runs on
 * each pointer press and key press; the desktop app needs none. It also decodes the sound, so the
 * first alert can play at once.
 */
export function unlockNukoAlertSound(): void {
  if (typeof AudioContext === "undefined") return;
  context ??= new AudioContext();
  const current = context;
  void current.resume().catch(() => undefined);
  if (decoded !== undefined || loading) return;
  loading = true;
  void fetch(inputUrl)
    .then((response) => response.arrayBuffer())
    .then((data) => current.decodeAudioData(data))
    .then((buffer) => {
      decoded = buffer;
    })
    .catch(() => undefined)
    .finally(() => {
      loading = false;
    });
}

/** Whether this window can play the chime right now. */
export function nukoAlertSoundReady(): boolean {
  return context?.state === "running" && decoded !== undefined;
}

/** Plays the chime now. False when this window cannot; a chime already playing counts as played. */
export function playNukoAlertSound(): boolean {
  if (context === undefined || decoded === undefined || context.state !== "running") return false;
  if (context.currentTime < playingUntil) return true;
  try {
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.start();
    playingUntil = context.currentTime + decoded.duration;
    return true;
  } catch {
    return false;
  }
}
