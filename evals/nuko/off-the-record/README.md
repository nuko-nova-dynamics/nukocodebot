# off-the-record

Whether a Bot tells a request to keep something out of memory from a mere mention of such words, names the right message, and picks the whole hour or only the message.

The Bot rules and the tools come from `apps/server/src/nuko/fixtures/promptSurface.golden.txt`, which a server test keeps equal to the source. The eval runs the signed-in `claude` CLI with a stand-in for T3's MCP server. From `evals/`:

    pnpm off-the-record --out runs/off-the-record

`node nuko/off-the-record/run.ts --out runs/off-the-record` does the same without installing packages.

To try your own sentences, put one message per line in a file outside the repository:

    pnpm off-the-record --sentences ~/sentences.txt --out runs/own-sentences

The screen and the results then show line numbers and counts, never a sentence. A line may also be `{"kind": "request", "turns": ["first message", "second message"]}`; with a `kind` it is graded. The sentences go to the model and nowhere else.

`--model` (default `opus`), `--effort` (default `high`), `--samples` (default 3, or 1 for your own sentences), `--parallel` (default 8), `--case <ids>` and `--golden <file>` (for the text of another version) are optional.

A full run is 68 cases with 3 samples, 276 turns of a Bot. `unclear` cases count as right when the message stays out, and a miss there is not a failure of the tool: the owner asked for nothing clearly.

The cases in `cases.ndjson` are invented for issue #439, where words alone switched memory off by mistake. To add one, invent the sentence; `private` and `ordinary` hold the first words of the messages that must or must not be named.
