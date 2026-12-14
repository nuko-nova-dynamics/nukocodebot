/**
 * Agents inside Nuko inherit its memory settings, so a test they run would read the owner's live memory
 * and teach it test messages. Tests that need an engine point these at a stand-in themselves.
 */
export function dropMemoryEnv(env: NodeJS.ProcessEnv) {
  for (const name of Object.keys(env)) {
    if (/^NUKO_(?:HINDSIGHT|HONCHO|GRAPHITI)_/u.test(name)) delete env[name];
  }
}

dropMemoryEnv(process.env);
