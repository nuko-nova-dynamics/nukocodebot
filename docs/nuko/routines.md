# Routines

A routine is a standing job that belongs to a Bot and starts by itself: on a clock, on a webhook, or once. Each run happens in a fresh worker thread under the Bot, out of the thread list and never in the Bot's chat. The Bot hears about a run only when the run says something needs attention.

## Using routines

- **On the Bot's page** (web and desktop: the Routines section of the Bot's panel; mobile: the Routines section of the Bot's page), each routine shows its trigger, its last run, its last result and a switch to pause or resume it. You can add, change, run now and delete routines there, at any frequency.
- **From the Bot**: ask it in its chat, for example "every morning at 8, check whether CI on main is green and tell me only if it is red." It saves the routine with `t3_bot_routine_save` and lists its routines with `t3_bot_routine_list`. It can pause and resume them.
- **Projects**: a routine's runs work in the project it names, or in No project.
- **Model**: each run uses the Bot's provider and model as they are when the run starts, so changing the Bot's model carries its routines along. Ask the Bot to run one routine on another model ("run the morning brief on Haiku") and that routine keeps it; the Bot sets a model only in a turn your own message started, because a model is a cost. Its row then says "set for this routine", with **Use the Bot's model** to undo it. A heartbeat always runs on the heartbeat model from Settings. Routines made before this keep their model unless it was the Bot's at the upgrade.
- **Skills and tools**: each run gets its Bot's skills, MCP servers and secrets, looked up on the machine and provider the run uses. A webhook routine's runs start from outside text, so they get only the skills until you turn on **Use the Bot's servers and secrets** on its row. The Bot cannot turn that on. A change applies to sessions that open after it: a run's session still open keeps what it opened with until it closes, a few idle minutes after its last turn.
- **Settings → Scheduled tasks** lists routines too, read-only, with a link to their Bot's page. A routine's task can be changed only on the Bot's page or by the Bot.

## How often a routine runs

- A new routine runs every hour unless you or the Bot pick another trigger.
- **A webhook routine starts at most once an hour** unless you allow more. A request that comes sooner is skipped, and the page shows that it was skipped and why. A Bot can ask for a faster start limit, down to once a minute.
- **When you ask a Bot for something faster, it applies at once.** If your own message started the Bot's turn, a faster clock or webhook limit the Bot saves takes effect right away. The routine records that your message allowed it.
- **Otherwise a faster change waits for you.** When a turn you did not start (a routine result, a watch update, another thread) asks for a faster rate, the change is stored and nothing runs faster yet. A new clock routine stays off and a new webhook routine starts at most hourly; a changed one keeps its current settings, and the Bot's later edits apply now while the faster rate keeps waiting. The Bot's chat shows a card with Allow and Not now; the Bot's page and the Needs you list show the same change. Your approval covers that rate or slower; a later change to a faster rate waits again. A Bot can always slow a routine down.
- The routine's row shows how often a webhook routine may start, and, for a routine that runs faster than hourly, whether you allowed it in a message, on the chat card or on the page.
- Nothing a Bot asks for runs more than once a minute. On the Bot's page you can pick any clock the form allows, and a webhook routine you save there has no start limit.

## How a run reports

Every run receives the routine's own prompt followed by the routine run text ([`routineRunText.ts`](../../apps/server/src/nuko/routines/routineRunText.ts)). It tells the run that its final reply is the result, and that **if nothing needs attention, the last line of its final reply is exactly `NOTHING TO REPORT`**, alone and outside any quote or code block.

When the run's turn ends:

- **Nothing to report.** The final reply's last line, after trimming spaces, is exactly `NOTHING TO REPORT` and is not inside a code block. The result is recorded and nobody is woken. Decorated, quoted, lowercased or punctuated variants do not count.
- **Needs attention.** Any other reply, or no reply. The Bot is woken with the routine's name, a link to the run's thread and the reply.
- **Failed.** The turn failed, was interrupted or was cancelled. The Bot is woken.

A routine's worker never raises a thread-finished notification, an unread mark or a phone push, whatever the Bot's mute setting. Only the Bot tells you about a routine.

## One run at a time

While a routine's run is still working, its next occurrence is skipped and recorded as skipped ("The last run was still working."). If an older run ends after a newer one, the newer run's result stays the one shown.

## When a Bot or project goes away

- Archiving a Bot pauses its routines. Restoring the Bot resumes the ones that archiving paused.
- When the Bot or the routine's project is deleted, the routine is turned off for good, and the page shows why: "The routine's Bot was deleted." or "The routine's project was deleted."

## How it fits upstream

These are the choices a maintainer would otherwise have to rediscover.

- **Ownership lives beside the task.** A routine is an upstream scheduled task plus one row in `nuko_routines`, which holds the owning Bot, the last result, a pending change, what the user approved (`interval:<ms>`, `webhook` for no limit, or `webhook:<ms>`, never the schedule, which can carry a webhook secret), who approved it, and why it was turned off. Each time the routine comes due there is a row in `nuko_routine_runs`, written before its worker launches, with the worker's thread id chosen up front. Nuko's code creates both tables (`CREATE TABLE IF NOT EXISTS`, plus any columns added since), not a numbered migration, so upstream's migration numbers never collide with Nuko's.
- **Bot in No project, routine in any project.** A Bot runs in the scratch project and a scheduled task needs a project, so a routine stores the project it names. "No project" is stored as the scratch project's id. The Bot itself never moves.
- **One decorator around upstream's scheduled tasks** ([`routineTasks.ts`](../../apps/server/src/nuko/routines/routineTasks.ts)). It does three things:
  - It decorates the scheduled tasks' `ThreadLaunchService`, so a routine's launch records its occurrence, runs under the Bot, and is refused with a recorded reason when it must not run. The reasons are another run still working, a webhook's start limit, or the Bot or project being gone.
  - It decorates `upsert`, so only the routine service may change a routine's task, and always in "new thread" mode. Settings, `schedule_task` and any other caller get an error that points to the Bot's page.
  - The routine service marks its own saves with `RoutineSaveScope`.
- **Wakes go through the Bot service.** A worker's turn ending normally wakes its Bot. A decorated `BotService` ([`routineWakes.ts`](../../apps/server/src/nuko/routines/routineWakes.ts)) hands the one milestone that ends a routine's own run to the routine service. Later turns in that thread, such as the Bot following up, wake the Bot as upstream does.
- **Restarts.** At startup, after the server is up, the routine service reconciles:
  - An occurrence whose worker never launched runs now if the routine is one-time, with the same ids. A recurring routine's lost occurrence is marked as not run, since its next occurrence comes anyway.
  - A worker that settled while the server was down has its result read now.
  - A wake recorded but not yet in the Bot's thread is sent again under the same deterministic id (`routine-wake:<occurrence>`) until the Bot's thread has it.
- **Quiet workers.** The routine list carries the worker threads of the last week's runs. Clients mute those, and the push relay skips any thread with an occurrence row.
- **Clients** read every routine through `nuko.routines.subscribe`, save through `nuko.routines.save`, and approve or decline a pending change through `nuko.routines.decide`. Pause, resume, run now and delete use upstream's scheduled-task RPCs on the routine's task id.
