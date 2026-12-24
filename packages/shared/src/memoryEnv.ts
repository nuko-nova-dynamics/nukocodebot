/** Delete every Hindsight, Honcho and Graphiti setting so a test or dev server uses no live memory store. */
export function dropMemoryEnv(env: NodeJS.ProcessEnv) {
  for (const name of Object.keys(env)) {
    if (/^NUKO_(?:HINDSIGHT|HONCHO|GRAPHITI)_/u.test(name)) delete env[name];
  }
}
