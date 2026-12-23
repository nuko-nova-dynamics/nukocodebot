import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const FOLDED_TEAMS_KEY = "nuko:folded-teams:v1";
const FoldedTeams = Schema.Array(Schema.String);
const NONE: ReadonlyArray<string> = [];

export function useFoldedTeams() {
  const [keys, setKeys] = useLocalStorage(FOLDED_TEAMS_KEY, NONE, FoldedTeams);
  return {
    folded: new Set(keys) as ReadonlySet<string>,
    toggleTeam: (key: string) =>
      setKeys((current) =>
        current.includes(key) ? current.filter((other) => other !== key) : [...current, key],
      ),
  };
}
