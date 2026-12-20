# Bots

A Bot is a conversation that coordinates instead of coding. It hands work to worker threads,
follows them, and keeps notes. A Bot belongs to no project: it sends each worker to the project the
work is in, and can reach your linked environments. In Nuko you can give a Bot a
[home project](./nuko-bots.md#home-project) to read from. Bots show at the top of the sidebar; their
workers stay out of the thread list.

## Starting a Bot

- **From scratch:** choose **New Bot** in the sidebar or the command palette, and pick the machine it
  runs on and its model. The Bot opens by asking what to look after. Tell it in the chat, such as
  "Keep track of everything I have going on across my projects and tell me what needs me." It saves
  that as its instructions and names itself; you can edit the instructions later on the Bot's page.
- **From a thread:** in a thread's menu or the command palette, choose **Start a Bot from this
  thread**. The new Bot starts with a summary of the thread, and that thread becomes its first
  worker.

## Working with a Bot

- When a worker finishes or asks something, the Bot is told and follows up. It answers its workers'
  questions itself and asks you only when the decision is yours. Ask it to watch other threads or
  workflow runs too.
- The chat holds what the Bot says to you. Work it does on its own, such as following up on a
  worker, stays out of the chat unless it has something you need to know.
- What the Bot did that you would otherwise ask about shows as one line in its chat: a routine it
  created, changed or paused, work it handed to another Bot, a worker it started, and what it
  saved to memory. Click a line to open the routine, the other Bot's chat or the worker.
- Any thread, a Bot's or a worker's, can ask any of your Bots by name, on this machine or a linked
  one. The Bot's answer comes back to that thread as a message, so nobody has to relay it. A
  message from a thread is never treated as yours.
- Mention a Bot in a message by typing `@` and its name. The message goes to the thread as usual
  and also to that Bot, as your own request with a link to the thread. The Bot answers in the
  thread, or in its own chat when it cannot post there. In a Bot's own chat, mentioning another
  Bot just names it for the Bot you are talking to; start the message with the mention to send
  it to that Bot too.
- When the Bot saves something to memory in a turn you started, the line shows the text and
  **Undo**. Undo removes that save from Hindsight and Graphiti. It cannot take back what the Bot
  already told you or other Bots, and a fact Graphiti marked as no longer true because of the save
  keeps that date.
- If a Bot brings up something that is wrong or no longer true, tell it. It forgets that line in
  its own and the shared memory and saves the right fact. Before each turn it already leaves out
  facts that ended and progress updates more than a day old, and it shows a repeated fact once.
- A Bot can suggest a change to its own instructions. The suggestion shows the lines it would
  remove and add, with **Update** and **Not now**. Nothing changes until you pick **Update**. If you
  changed the instructions after it suggested, the card says it no longer applies.
- When you correct a Bot on the same point a second time, it suggests a lasting rule on that card
  and quotes what you said each time. A rule every Bot should follow says so on the card, and
  **Update** also saves it to the shared memory every Bot reads.
- Tell a Bot when you promise someone something ("I'll send Ana the deck Friday"). Your morning brief lists it, along with promises and unanswered questions it finds in your sent mail, until it is done. Tell the Bot when you have done it. Sent mail is read only when the morning brief runs on a Claude model.
- Every Bot writes mail and messages you send as your own in one voice profile, which starts as short and plain. Once a week your chief compares what Bots drafted with what you actually sent and suggests changes to the profile on a card; nothing changes until you pick **Update**.
- Hover a working Bot in the sidebar to see what it is doing now, and how many of its threads it
  is waiting on.
- Every thread a Bot starts or hands work to, on this machine or a linked one, is open work until
  the Bot tells you how it ended. The **Open work** list on the Bot's page shows each one, and
  below it what the Bot closed without a report and why. If one ends and the Bot stays quiet, the
  Bot is reminded; if it is still quiet after an hour, the item is marked **Report overdue** in
  the Bot's open work. It stays there until the Bot reports or closes it, without a notification
  or a **Needs you** entry. Open the work, open the Bot to ask, or dismiss it.
- **Goals** on the Bot's page are lasting aims it works toward, such as "Keep the release notes
  current", each with a priority and an optional due date. Add, complete, reopen or remove them
  there, or tell the Bot; it can also add its own and complete one once it is met. A goal you set
  can be reworded, rescheduled or dropped only when you ask, though the Bot may mark it done. A
  Bot that others report to sees their open goals too.
- A Bot reads text files and lists folders itself, on its own machine or on a machine linked with
  full access, so it can read a report a worker wrote to a file. It reads a large file in parts. It
  never opens keys, `.env` files, tools' token files or browser profiles, and it hides secrets it
  finds in the text.
- Each routine on the Bot's page lists its last runs with their time and result. A failed or
  skipped run says why; click a run to open its thread.
- The chief sends you a **Morning brief** every day at 8:00 AM, server time: what needs you, what
  finished and what is still running, across all your Bots, your open pull requests as GitHub shows
  them when it runs, plus last night's catch-up and update.
  A day with nothing new gets one line. It is a routine on the chief's page, so change its time
  or pause it there; a brief you delete is not made again.
- A routine can start from outside events: ask the Bot to watch pull requests and issues in a
  GitHub repository, or its Behest agent's mail and approvals. Nuko checks the source about once a
  minute without running a model, and starts the routine only for events that pass the Bot's
  filters, at most a set number of times a day (12 unless you ask for another number) and, unless
  you allow more on the Bot's page, at most hourly. The run treats the event's text as data: it
  never sends, replies or pays because of it. GitHub uses the server's `gh` sign-in. Behest uses
  the agent token saved for Behest's [MCP server](tools.md), or, without one, the `behest`
  command's sign-in on the server.
  Several Bots can each watch Behest; ask each to watch only its own mailbox.
- When you ask a Bot in its chat to do something in your mail, Behest can run it without asking you
  again, even after the Bot read mail from a stranger. Nuko signs each of the Bot's Behest calls
  in a turn your own message started, and never one a routine, watch or heartbeat
  started, even if you steer it, or while the Bot has its own subagents working. Turn it on once per Behest agent: on the server, run
  `cd ~/.nuko/current && node apps/server/dist/bin.mjs behest-key --base-dir ~/.nuko`, then
  `behest agents update <agentId> --owner-instruction-key <key>` with the key it prints. It needs
  Behest's MCP server saved with its agent token; Behest still asks you about permanent deletes,
  first mail to a new address, trusted contacts and forwarding rules.
- A Bot's **heartbeat** is a routine that looks around its area every hour: its open work, its
  workers, its other routines, Nuko's nightly jobs, linked machines and pull requests in the
  projects it looks after. Its job text is the checklist it works from; edit it like any routine.
  The chief's heartbeat is on from the start. Turn one on for another Bot from its Routines
  section, or ask the Bot. What a heartbeat finds goes on your **Needs you** list without a
  notification, unless it is a failure, a decision that is yours, or a result you asked for. A
  check it could not run, such as a worker it could not read, shows as a gap, not as something
  that needs you.
- On Claude with **Compact idle threads** set to **Before the cache expires**, a Bot's chat
  compacts from 100,000 tokens instead of 200,000, because its lasting knowledge is in notes and
  memory. The summary keeps your unanswered questions, its open work, pending approvals and what
  it promised to tell you. Idle compaction runs only on Claude, and Codex's compaction takes no
  instructions.
- If a Bot's provider is signed out or not answering, or no longer offers its model, the Bot stops
  and its chat says so, with **Switch to** another model. The switch continues the turn that
  failed on that model. Nuko never changes a Bot's provider on its own unless you set a **Backup
  model** on the Bot's page: then the failed turn continues once on the backup, the chat says
  which model is answering and why, and the Bot goes back to its main model once that one answers
  again. Workers it already started keep their own models. A routine with its own model that the
  provider removed runs on its Bot's model, and its result says so.
- Bots and their workers run in Auto or Full Access, so they can work without stopping for
  approvals.
- The panel beside a Bot's conversation holds its avatar, instructions and notes, which you can
  edit, and can mute worker notifications other than requests for input. Its workers are listed
  there too. You can also ask the Bot to pick its own avatar.
- A Bot's avatar shows what it is doing, in the way of what it is: a cat kneads while it works, a
  rocket burns its engine, a mug steams. Three dots on its corner mean it is thinking, a "!" means
  it stopped, and an amber dot or a raised paw, leaf or hand means it needs you. Now and then an
  avatar at rest does something of its own, and it greets your pointer. With your system's Reduce
  Motion setting on, avatars hold still poses that show the same states.
- Archive a Bot when you are done: its workers go back to the thread list and it stops being
  woken. Unarchive it to take them back.
