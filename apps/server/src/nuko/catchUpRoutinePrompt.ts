export const catchUpPromptPath = "scripts/nuko/catch-up-prompt.md";
export const catchUpRoutinePrompt = `Read and follow ${catchUpPromptPath} in this checkout.`;
export const isCatchUpPrompt = (prompt: string) => prompt.includes(catchUpPromptPath);

/**
 * What a catch-up routine run is sent instead of its stored prompt. The updater keeps the
 * installed copy current; the checkout's copy can be older than the running build.
 */
const catchUpRunPrompt = `Read and follow ~/.nuko/maintenance/catch-up-prompt.md, the installed copy of the catch-up instructions. Only if it is missing, follow ${catchUpPromptPath} in this checkout, but wherever it says to run scripts/nuko/catch-up.ts, run ~/.nuko/maintenance/catch-up.ts.`;

export const catchUpRunText = (text: string) =>
  text === catchUpRoutinePrompt ? catchUpRunPrompt : text;
