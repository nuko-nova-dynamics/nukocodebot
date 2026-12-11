import { T } from "gt-react";

import { SidebarInset } from "../ui/sidebar";

/** The Desk: one queue of everything that needs the user, and what is moving now. */
export function DeskPage() {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="nk-ground scrollbar-gutter-both h-full min-h-0 overflow-y-auto">
        <main className="mx-auto w-full max-w-3xl px-5 pt-10">
          <h1 className="nk-title">
            <T>Needs you</T>
          </h1>
        </main>
      </div>
    </SidebarInset>
  );
}
