import { credentialFloorMatch } from "../credentialFloor.ts";

// Values shaped like secrets: provider tokens, JWTs, URLs with credentials, private keys, and
// assignments to a name that says it holds a secret.
const SECRET_SHAPES = [
  /\b(?:sk-|sk_live_|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|xapp-|npm_|hf_|AIza|AKIA|ASIA)[A-Za-z0-9_-]{8,}/u,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/u,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\b[\w-]*(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"']{6,}/iu,
];

/**
 * Text a memory engine must not learn from or be queried with: a secret value, or a command or
 * path the credential check flags.
 */
export const holdsSecret = (text: string): boolean =>
  SECRET_SHAPES.some((shape) => shape.test(text)) || credentialFloorMatch([text]) !== undefined;
