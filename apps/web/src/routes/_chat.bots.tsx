import { createFileRoute, Navigate } from "@tanstack/react-router";

import { BotHomePage } from "~/nuko/desk/BotHomePage";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";

/** nuko: Bot home belongs to the Bots-first layout; Classic has none and goes home. */
function BotsRouteView() {
  const conversations = useNukoConversations();
  if (!conversations) return <Navigate to="/" replace />;
  return <BotHomePage />;
}

export const Route = createFileRoute("/_chat/bots")({
  component: BotsRouteView,
});
