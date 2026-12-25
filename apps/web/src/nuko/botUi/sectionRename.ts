import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

// The section whose name is being edited in the sidebar; a new section opens in this state.
const renamingAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);

export function nukoStartSectionRename(sectionId: string | null): void {
  appAtomRegistry.set(renamingAtom, sectionId);
}

export function useNukoRenamingSection(): string | null {
  return useAtomValue(renamingAtom);
}
