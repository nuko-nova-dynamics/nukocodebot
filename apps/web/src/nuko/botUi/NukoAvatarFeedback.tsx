import { useEffect, useRef, type ReactNode } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { NUKO_REDUCED_MOTION_QUERY, nukoMotion } from "../motion/motion";
import { onNukoSendFailed } from "@t3tools/shared/nuko/sendFailures";
import "./botMotion.css";

/** A typing burst that starts after this long a pause perks the avatar up again. */
const TYPING_PAUSE_MS = 4000;
/** An idle Bot left alone this long dozes off. */
export const NUKO_DOZE_AFTER_MS = 30_000;
/** How long the avatar takes to hop up before its spring brings it back. */
const PERK_UP_MS = 90;
/** How long it takes to swing aside before its spring shakes it back. */
const SHAKE_OUT_MS = 40;
/** The pose a dozing avatar holds, which it springs back from on waking. */
const DOZE_POSE = "translateY(6%) rotate(-8deg) scale(0.94)";

const DOZING = "data-nuko-dozing";

/**
 * Brief moves on a Bot's chat avatar: it perks up when the owner starts typing to it, shakes when a
 * message to it fails to send, and dozes off once it has been idle (not working, nothing waiting
 * on the owner) and left alone for a while. Typing, hovering or the Bot getting busy wakes it. Off
 * under Reduce Motion.
 */
export function NukoAvatarFeedback(props: {
  threadId: string;
  /** Not working and nothing waiting on the owner. */
  idle: boolean;
  children: ReactNode;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const poseRef = useRef<HTMLSpanElement>(null);
  const reducedMotion = useMediaQuery(NUKO_REDUCED_MOTION_QUERY);
  const { threadId, idle } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for typing and failed sends and runs the doze timer, all straight on the DOM so a keystroke never re-renders the header
  useEffect(() => {
    const host = hostRef.current;
    const pose = poseRef.current;
    if (host === null || pose === null) return;
    if (reducedMotion) {
      host.removeAttribute(DOZING);
      return;
    }
    let dozeTimer: ReturnType<typeof setTimeout> | undefined;
    let moving: Animation | null = null;
    const play = (keyframes: Keyframe[], durationMs: number) => {
      moving?.cancel();
      moving = host.animate(keyframes, { duration: durationMs });
    };
    // Back to awake, springing out of the doze pose if it was in one, and dozing again later.
    const wake = () => {
      clearTimeout(dozeTimer);
      if (host.hasAttribute(DOZING)) {
        host.removeAttribute(DOZING);
        const spring = nukoMotion("spring-gentle");
        if (spring.duration > 0) {
          pose.animate([{ transform: DOZE_POSE, opacity: 0.75 }, { transform: "none" }], spring);
        }
      }
      if (idle) dozeTimer = setTimeout(() => host.setAttribute(DOZING, ""), NUKO_DOZE_AFTER_MS);
    };
    wake();

    let lastInputAt = Number.NEGATIVE_INFINITY;
    const onInput = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      // Only this chat's own composer, not a side chat open inside its column.
      if (!target.closest("[data-chat-composer-stack]") || target.closest("[data-side-chat-pane]"))
        return;
      const now = performance.now();
      const startsBurst = now - lastInputAt > TYPING_PAUSE_MS;
      lastInputAt = now;
      wake();
      if (!startsBurst) return;
      const spring = nukoMotion("spring-bouncy");
      if (spring.duration === 0) return;
      const total = PERK_UP_MS + spring.duration;
      play(
        [
          { transform: "none", easing: "cubic-bezier(0.3, 0, 0.5, 1)" },
          {
            transform: "translateY(-18%) scale(1.14)",
            offset: PERK_UP_MS / total,
            easing: spring.easing,
          },
          { transform: "none" },
        ],
        total,
      );
    };
    const offSendFailed = onNukoSendFailed((failedThreadId) => {
      if (failedThreadId !== threadId) return;
      wake();
      const spring = nukoMotion("spring-wobbly");
      if (spring.duration === 0) return;
      const total = SHAKE_OUT_MS + spring.duration;
      play(
        [
          { transform: "none", easing: "ease-out" },
          { transform: "translateX(-18%)", offset: SHAKE_OUT_MS / total, easing: spring.easing },
          { transform: "none" },
        ],
        total,
      );
    });
    const column = host.closest("[data-chat-column]");
    column?.addEventListener("input", onInput);
    host.addEventListener("pointerenter", wake);
    return () => {
      clearTimeout(dozeTimer);
      moving?.cancel();
      column?.removeEventListener("input", onInput);
      host.removeEventListener("pointerenter", wake);
      offSendFailed();
      // A dozing avatar stays put; the next run's wake() springs it out of the pose.
    };
  }, [threadId, idle, reducedMotion]);
  return (
    // Out of the window's drag region, so hovering it wakes a dozing avatar in the desktop app.
    <span
      ref={hostRef}
      className="relative inline-block align-middle [-webkit-app-region:no-drag]"
      data-nuko-avatar-feedback=""
    >
      <span ref={poseRef} className="block" data-nuko-avatar-pose="">
        {props.children}
      </span>
      <span aria-hidden data-nuko-doze-z="">
        z
      </span>
    </span>
  );
}
