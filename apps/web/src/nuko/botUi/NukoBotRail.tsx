import { useGT } from "gt-react";
import { ChevronLeftIcon } from "lucide-react";

import { useSidebar } from "~/components/ui/sidebar";

/**
 * A handle at mid-height on the open list column's edge that collapses it. The app rail
 * (components/nav/NavRail) took over the collapsed Bot avatars, New Bot and Settings.
 */
export function NukoSidebarCollapseHandle() {
  const gt = useGT();
  const { open, isMobile, setOpen } = useSidebar();
  if (isMobile || !open) return null;
  return (
    <button
      type="button"
      aria-label={gt`Collapse sidebar`}
      onClick={() => setOpen(false)}
      // Centered in the gutter of sky after the list column, whose edge moves as Julio resizes it.
      style={{
        left: "calc(var(--nk-shell-left, 0px) + var(--sidebar-width) + (var(--nk-gutter) - 1rem) / 2)",
      }}
      className="nk-glass-strong fixed top-1/2 z-30 flex h-8 w-4 -translate-y-1/2 items-center justify-center rounded-(--nk-radius-control) text-(--nk-ink-2) opacity-60 outline-none transition-opacity duration-150 hover:text-(--nk-ink) hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--nk-accent) motion-reduce:transition-none"
    >
      <ChevronLeftIcon aria-hidden className="size-3" />
    </button>
  );
}
