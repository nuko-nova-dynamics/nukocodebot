import { createFileRoute } from "@tanstack/react-router";

import { DeskPage } from "../components/desk/DeskPage";

export const Route = createFileRoute("/_chat/desk")({
  component: DeskPage,
});
