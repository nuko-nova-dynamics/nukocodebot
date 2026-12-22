import { useAtomValue } from "@effect/atom-react";
import { createNukoLostMachinesAtom } from "@t3tools/client-runtime/nuko/lost-machines";

import { environmentCatalog } from "../../../connection/catalog";

const lostMachinesAtom = createNukoLostMachinesAtom(environmentCatalog);

export const useLostMachines = () => useAtomValue(lostMachinesAtom);
