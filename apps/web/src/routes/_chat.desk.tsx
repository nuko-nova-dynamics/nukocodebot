import { createFileRoute, Navigate } from "@tanstack/react-router";

import { useNukoConversations } from "~/nuko/layout/nukoLayout";

/** nuko: take 4's Desk now lives on Bot home; Classic has neither and goes home. */
function DeskRouteView() {
  const conversations = useNukoConversations();
  return <Navigate to={conversations ? "/bots" : "/"} replace />;
}

export const Route = createFileRoute("/_chat/desk")({
  component: DeskRouteView,
});
