import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronLeftIcon } from "lucide-react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { useQuietThreadShell } from "~/state/entities";
import type { NavReturnTarget } from "./navModel.logic";
import { navigateToNavTarget, useNavReturnTarget } from "./navReturn";

/**
 * The Bot the back pill returns to while it shows, so the thread header can leave out its own
 * link to that Bot; null when no pill shows or it returns to Bot home.
 */
export function useNukoBackPillBotId(): string | null {
  const target = useNavReturnTarget();
  return target?.kind === "thread" ? target.threadId : null;
}

/**
 * "‹ Nico" at the start of a thread's header, when the user opened the thread from Bots: a worker
 * card, a Needs you card, Running, the feed, or the switch. It returns to that Bot's chat (or Bot
 * home). Nothing in Classic, or for a thread opened any other way.
 */
export function NukoBackPill() {
  const target = useNavReturnTarget();
  return target === null ? null : <BackPill target={target} />;
}

function BackPill(props: { target: NavReturnTarget }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { target } = props;
  const bot = useQuietThreadShell(
    target.kind === "thread"
      ? scopeThreadRef(target.environmentId as EnvironmentId, target.threadId as ThreadId)
      : null,
  );
  const name =
    target.kind === "home"
      ? gt({ context: "page title: the Bots-first layout's overview" })`Home`
      : (bot?.title ?? null);
  // A Bot that is gone has no chat to return to.
  if (name === null) return null;
  return (
    <button
      type="button"
      data-nuko-back-pill=""
      aria-label={gt({
        context: "button: back to the Bot chat the user came from",
      })`Back to ${{ name }}`}
      onClick={() => navigateToNavTarget(navigate, target)}
      className="inline-flex h-6 max-w-40 shrink-0 items-center gap-1 rounded-full border border-border bg-(--nuko-pill) ps-1 pe-2.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 ease-out [-webkit-app-region:no-drag] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none"
    >
      <ChevronLeftIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      {bot === null ? null : (
        <span className="flex shrink-0">
          <BotAvatar threadId={bot.id} choice={bot.botConfig?.avatar} state="idle" size={16} />
        </span>
      )}
      <span className="min-w-0 truncate">{name}</span>
    </button>
  );
}
