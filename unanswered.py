#!/usr/bin/env python3
"""Counts messages and results that an agent was given and never reacted to.

  python3 unanswered.py <path to state.sqlite> [days, default 14] [--ids]

Opens the database read-only and changes nothing. Prints counts, times, thread ids, run numbers
and kinds of agent. It never prints text from a chat.

A message counts when its turn COMPLETED with no text and no tool call after the agent took it.
  hidden    first in the list: the OWNER's own message to a Bot. The next turn, which the agent
            opened by itself, reacted, but that turn is private and sent the owner nothing, so the
            owner did not see the answer
  told      as hidden, but the private turn sent the owner a message or drew a card
  unknown   as hidden, but the turn is from before Nuko stored whether a turn is private
  lost      nothing came in the next turn either (or there was no next turn)
  late      the next turn reacted, and nothing was lost
Limit: a reply that the agent finished writing after it took the message counts as a reaction, even
if it was about something else, so the real numbers can be higher. The other way round, an answer
stored within the same few hundredths of a second as the agent's "read" can show as lost.
Turns that failed or were stopped or cut by a restart are counted apart: those show an error or are
resumed, and they are another problem.
"""
import datetime, pathlib, sqlite3, sys, urllib.parse
from collections import Counter

REACTIONS = (
    "assistant_message", "command_execution", "dynamic_tool", "file_change", "file_search",
    "web_search", "subagent", "proposed_plan", "todo_list", "user_input_request",
    "approval_request", "secret_request", "link_request", "handoff_request", "feedback_request",
    "thread_created",
)
ENDED = ("completed", "failed", "interrupted", "cancelled", "rolled_back")

args = [a for a in sys.argv[1:] if not a.startswith("--")]
if not args:
    sys.exit(__doc__)
path = pathlib.Path(args[0]).expanduser().resolve(strict=True)
days = float(args[1]) if len(args) > 1 else 14
now = datetime.datetime.now(datetime.timezone.utc)
since = (now - datetime.timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%S.000Z")

db = sqlite3.connect("file:" + urllib.parse.quote(str(path)) + "?mode=ro", uri=True, timeout=30)
db.execute("PRAGMA query_only = 1")
P = "orchestration_v2_projection_"

marks = ",".join("?" * len(REACTIONS))
# The agent's first reaction in a run after a moment. Claude Code writes "No response requested."
# itself when it resumes a session whose last message had no answer, so that is no reaction.
reaction_sql = f"""
  SELECT 1 FROM {P}turn_items i
  WHERE i.run_id = ? AND i.type IN ({marks}) AND i.updated_at >= ?
    AND NOT (i.type = 'assistant_message' AND
      rtrim(lower(trim(coalesce(json_extract(i.payload_json, '$.text'), 'x'))), '.')
        IN ('', 'no response requested'))
  LIMIT 1"""
reacted = lambda run_id, after: db.execute(reaction_sql, (run_id, *REACTIONS, after)).fetchone() is not None

threads = {
    t: (bot, sub)
    for t, bot, sub in db.execute(f"""
      SELECT thread_id, json_extract(payload_json, '$.botConfig.enabled') = 1,
             json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      FROM {P}threads""")
}
given, cases, cut = Counter(), [], Counter()
# Status "pending" means the agent has not read it yet, so it is still in line.
rows = db.execute(f"""
  SELECT i.thread_id, i.run_id, i.type, i.updated_at, r.ordinal, r.status, r.provider, r.requested_at,
         json_extract(i.payload_json, '$.inputIntent'), json_extract(i.payload_json, '$.createdBy'),
         json_extract(i.payload_json, '$.source.kind'),
         i.turn_item_id = (SELECT f.turn_item_id FROM {P}turn_items f WHERE f.run_id = i.run_id
                           AND f.type IN ('user_message', 'notification')
                           ORDER BY f.ordinal, f.updated_at LIMIT 1)
  FROM {P}runs r JOIN {P}turn_items i ON i.run_id = r.run_id
  WHERE r.requested_at >= ? AND i.type IN ('user_message', 'notification')
    AND i.status = 'completed'
    AND NOT EXISTS (SELECT 1 FROM {P}turn_items c WHERE c.run_id = r.run_id AND c.type = 'compaction')
  ORDER BY i.updated_at""", (since,)).fetchall()
for thread, run, kind, taken, ordinal, status, provider, requested, intent, by, source, first in rows:
    joined = intent in ("steer", "promoted_queued_to_steer") or (kind == "notification" and not first)
    how = "joined a turn" if joined else "started a turn"
    given[how] += 1
    if status not in ENDED:
        continue
    # What started a turn was taken when the turn was asked for; its row can change later.
    after = taken if joined else requested
    if reacted(run, after):
        continue
    if status != "completed":
        cut[status] += 1
        continue
    nxt = db.execute(f"""
      SELECT r.run_id, r.requested_at, json_extract(r.payload_json, '$.nukoVisibility'),
             (SELECT m.type FROM {P}turn_items m WHERE m.run_id = r.run_id
              AND m.type IN ('user_message', 'notification') ORDER BY m.ordinal LIMIT 1)
      FROM {P}runs r WHERE r.thread_id = ? AND r.ordinal > ? ORDER BY r.ordinal LIMIT 1""",
      (thread, ordinal)).fetchone()
    bot, sub = threads.get(thread, (None, None))
    owner = kind == "user_message" and by == "user"
    if nxt and nxt[3] == "notification" and reacted(nxt[0], nxt[1]):
        result = "late"
        if bot and owner and nxt[2] in ("private", None):
            told = db.execute(f"""
              SELECT 1 FROM {P}turn_items WHERE run_id = ? AND status = 'completed'
                AND (type IN ('user_input_request', 'secret_request') OR (type = 'dynamic_tool'
                  AND (json_extract(payload_json, '$.toolName') LIKE '%send_to_user%'
                    OR json_extract(payload_json, '$.toolName') LIKE '%question%'))) LIMIT 1""",
              (nxt[0],)).fetchone()
            result = "told" if told else "hidden" if nxt[2] else "unknown"
    else:
        result = "lost"
    if not joined and kind == "notification" and source == "background_task":
        result = "empty update"  # a turn opened only to show background activity; nothing was asked
    later = db.execute(f"SELECT min(requested_at) FROM {P}runs WHERE thread_id = ? AND ordinal > ?",
                       (thread, ordinal)).fetchone()[0]
    cases.append((result, how, "owner's message" if owner else "message" if kind == "user_message" else "result or notice",
                  "Bot" if bot else "worker" if sub else "thread", provider, taken, ordinal, thread, later))

hidden = [c for c in cases if c[0] == "hidden"]
print(f"since {since}")
print(f"1. The owner's own message, marked as read and answered in a private turn: {len(hidden)}")
for c in hidden:
    print(f"   {c[5]}  Bot thread {c[7]}  turn {c[6]}")
print(f"2. All: {sum(given.values())} messages and results were given to an agent "
      f"({given['joined a turn']} joined a turn, {given['started a turn']} started one)")
print("   no reaction, turn completed:", dict(Counter(c[0] for c in cases)) or "none")
print("   no reaction, turn cut (apart):", dict(cut) or "none")
for key, n in sorted(Counter(c[:5] for c in cases).items()):
    print(f"   {n:5}  " + " | ".join(key))
show = [c for c in cases if c[0] in ("lost", "told", "unknown") or "--ids" in sys.argv]
if show:
    print("\nresult | how | what | where | agent | taken (UTC) | turn | thread | next turn asked for")
    for c in show:
        print(" | ".join("-" if x is None else str(x) for x in c))
