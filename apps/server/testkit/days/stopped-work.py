"""Did a server restart leave the owner waiting for stopped background work? Counts it in the real Bot chats since a day.

  python3 -I stopped-work.py [database] [--since 2026-12-18]

Reads the database read-only, and only the Bots' own chats. The output quotes the chats: keep it private."""

import sqlite3, os, sys, json, re, time
from datetime import datetime, timedelta
import argparse

o = argparse.ArgumentParser()
o.add_argument("database", nargs="?", default="~/.nuko/userdata/statev2.sqlite")
o.add_argument("--since", default="2026-12-18")
o.add_argument("--any-thread", action="store_true", help="also threads that are no Bot")
o = o.parse_args()
DB = os.path.expanduser(o.database)
SINCE = o.since
ANY = o.any_thread
t0 = time.time()
db = sqlite3.connect("file:" + DB + "?mode=ro", uri=True, timeout=5)
db.execute("pragma query_only=1")
q = lambda s, *a: db.execute(s, a).fetchall()
at = lambda s: datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None
words = lambda s: {
    w for w in re.sub(r"\(id [^)]*\)", "", s or "").lower().replace("/", " ").split() if len(w) > 2
}


def like(a, b):
    a, b = words(a), words(b)
    return len(a & b) / max(1, min(len(a), len(b))) if a and b else 0


bots = [
    (i, t)
    for i, t, p in q(
        "select thread_id,title,payload_json from orchestration_v2_projection_threads where deleted_at is null"
    )
    if ANY
    or (
        json.loads(p).get("botConfig") is not None
        and (json.loads(p).get("lineage") or {}).get("parentThreadId") is None
    )
]
print("Bots read:", len(bots))
assert bots, "NO BOTS FOUND: wrong database, the count would be a false zero"
C = {}
add = lambda k: C.__setitem__(k, C.get(k, 0) + 1)
for bot, title in bots:
    runs = [
        (json.loads(p))
        for (p,) in q(
            "select payload_json from orchestration_v2_projection_runs where thread_id=? and requested_at>=? order by ordinal",
            bot,
            SINCE,
        )
    ]
    byid = {r["id"]: r for r in runs}
    wrote = {}

    def owner_wrote(rid):
        if rid not in wrote:
            wrote[rid] = [
                at(c)
                for (c, p) in q(
                    "select created_at,payload_json from orchestration_v2_projection_messages where run_id=? and role='user'",
                    rid,
                )
                if json.loads(p).get("createdBy") == "user"
                and json.loads(p).get("scheduledTaskId") is None
            ]
        return wrote[rid]

    def sees(r, hops=0):
        if r is None or hops > 12:
            return False
        v = r.get("nukoVisibility")
        if v is not None:
            return v != "private"
        if owner_wrote(r["id"]):
            return True
        for k in (
            "restartContinuationOfRunId",
            "usageLimitContinuationOfRunId",
            "manualContinuationOfRunId",
            "backgroundContinuationOfRunId",
        ):
            if r.get(k) and not (
                k == "restartContinuationOfRunId" and r.get("restartBackgroundWorkOnly")
            ):
                return sees(byid.get(r[k]), hops + 1)
        return False

    def his(r, w):
        r = byid.get(w.get("runId")) or None
        if not sees(r):
            return False
        j = r.get("nukoOwnerJoinedItemId")
        if j is None:
            return r.get("nukoVisibility") in (None, "owner")
        o = dict(
            q(
                "select turn_item_id,ordinal from orchestration_v2_projection_turn_items where turn_item_id in (?,?)",
                j,
                w.get("id") or "",
            )
        )
        return j in o and (w.get("id") not in o or o[w["id"]] > o[j])

    items = {}

    def of(rid):
        if rid not in items:
            items[rid] = [
                json.loads(p)
                for (p,) in q(
                    "select payload_json from orchestration_v2_projection_turn_items where run_id=? and type in ('command_execution','dynamic_tool','subagent','assistant_message') order by ordinal",
                    rid,
                )
            ]
        return items[rid]

    for r in runs:
        lost = r.get("restartCancelledBackgroundWork") or []
        if not lost:
            continue
        add("turns with stopped work")
        told = next((x for x in runs if x.get("restartContinuationOfRunId") == r["id"]), None)
        since = at(told["requestedAt"]) if told else at(r.get("completedAt") or r["requestedAt"])
        mine = [w for w in lost if his(r, w)]
        goes_on = told is not None and sees(r) and r["status"] not in ("completed", "waiting")
        if not mine:
            add("- none of it was from a turn the owner sees")
            continue
        if goes_on:
            add("- the owner's own turn went on")
            continue
        add("the owner may have waited")
        end = since + timedelta(minutes=10)
        again = [False] * len(mine)
        wrote_him = None
        texts = []
        new = 0
        for x in runs:
            a = at(x.get("startedAt") or x["requestedAt"])
            if a > end or (at(x.get("completedAt")) or end) < since:
                continue
            for it in of(x["id"]):
                s = at(it.get("startedAt") or it.get("updatedAt"))
                if s is None or s < since or s > end:
                    continue
                if it["type"] in ("command_execution", "subagent", "dynamic_tool"):
                    tool = it.get("toolName") or ""
                    if (
                        tool.endswith(("send_to_user", "t3_bot_ask"))
                        and it.get("status") == "completed"
                    ):
                        wrote_him = wrote_him or ("tool " + tool.split("__")[-1])
                    name = " ".join(str(it.get(k) or "") for k in ("description", "title"))
                    cmd = str(it.get("input") or it.get("prompt") or "")
                    for i, w in enumerate(mine):
                        if (
                            max(
                                like(w["label"], name),
                                like(w["label"], cmd) if len(words(w["label"])) > 3 else 0,
                            )
                            >= 0.6
                        ):
                            again[i] = True
                elif it.get("text"):
                    texts.append(it["text"])
                    if (
                        x["status"] == "completed"
                        and sees(x)
                        and at(x.get("completedAt"))
                        and at(x["completedAt"]) <= end
                    ):
                        wrote_him = wrote_him or "visible turn"
        k = (
            "runs again"
            if all(again)
            else "told the owner: " + wrote_him
            if wrote_him
            else "NEITHER"
        )
        add("  after 10 minutes: " + k)
        print(
            json.dumps(
                {
                    "bot": title,
                    "at": since.isoformat()[:16],
                    "told": told is not None,
                    "result": k,
                    "again": f"{sum(again)}/{len(mine)}",
                    "stopped": [w["kind"] + ": " + w["label"][:90] for w in mine][:4],
                    "first texts": [t.replace("\n", " ")[:170] for t in texts[:3]]
                    if k == "NEITHER"
                    else None,
                },
                ensure_ascii=False,
            )
        )
print()
[print(v, k) for k, v in C.items()]
print("seconds", round(time.time() - t0, 1))
