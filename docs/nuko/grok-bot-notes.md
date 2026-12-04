# What xAI has published about Grok Bot, and what Nuko takes from it

Research for P22, read on 2026-11-29. Sources are the Grok Bot posts on [x.ai/news](https://x.ai/news), the pages they link to (the [Grok Bot changelog](https://x.ai/changelog/bot), the [product page](https://x.ai/bot), and the docs at [docs.x.ai/grok-bot](https://docs.x.ai/grok-bot/overview)), the images in those posts, and the three launch videos (frames every 2 seconds and a local Whisper transcript).

Each point is marked:

- **Seen**: stated in the text, or visible in an image or video frame, at the linked source.
- **Inferred**: my reading of what the source implies. Treat it as a hypothesis.

## The posts

| Date   | Post                                                                                        | What it is about                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Aug 11 | [Introducing Grok Bot](https://x.ai/news/introducing-grok-bot)                              | Launch: Bots with their own computer, messaged like teammates, many at once, taught by demonstration. Launch video. |
| Aug 26 | [Included with more plans](https://x.ai/news/grok-bot-more-plans)                           | Plans; a list of jobs Bots do.                                                                                      |
| Aug 29 | [Grok Bot now works with X](https://x.ai/news/grok-bot-and-x)                               | X connector.                                                                                                        |
| Sep 3  | [Designing Grok Bot for a world of persistent agents](https://x.ai/news/designing-grok-bot) | The design essay. The most useful source for UI.                                                                    |
| Sep 3  | [Grok Bot for Enterprise](https://x.ai/news/grok-bot-for-enterprise)                        | Access, audit, templates.                                                                                           |
| Sep 4  | [Setting Grok Bot loose on procurement](https://x.ai/news/grok-bot-procurement)             | Haggle Bot, with its full system prompt.                                                                            |
| Sep 22 | [Scaling customer support](https://x.ai/news/grok-bot-customer-support)                     | Support operation run by Bots.                                                                                      |
| Sep 28 | [Team Bots](https://x.ai/news/team-bots)                                                    | Shared Bots, Slack. Launch video.                                                                                   |
| Oct 20 | [Detect and respond to incidents](https://x.ai/news/incident-sweep)                         | IncidentWatch and IncidentSweep, approved batches.                                                                  |
| Oct 27 | [Sales teammate](https://x.ai/news/grok-bot-sales)                                          | Account Intel, Quote, Deal Bots.                                                                                    |
| Nov 2  | [Data Bot](https://x.ai/news/data-bot)                                                      | Shared skills, memory proposals a manager approves.                                                                 |
| Nov 11 | [Grok Bot 1.0](https://x.ai/news/grok-bot-1-0)                                              | Multiplayer, proactive, meetings. Launch video.                                                                     |
| Nov 16 | [Accounting team](https://x.ai/news/grok-bot-accounting)                                    | Five Bots on an org chart, three-week onboarding.                                                                   |

Also read because they describe the same product family: [Automations in Grok](https://x.ai/news/grok-automations), [Agent Dashboard in Grok Build](https://x.ai/news/agent-dashboard), [Memory in Grok Build](https://x.ai/news/grok-build-memory).

Videos: the [Aug 11 launch film](https://media.x.ai/v1/website/260810_2245_bw_dr_cursor_bot_edit_v8-60724aba.mp4) (106 s, customer interviews over screen shots), the [Team Bots clip](https://media.x.ai/v1/website/grok-bot-team-bots-launch-video-42fbbc12.mp4) (27 s, music only), and the [1.0 film](https://media.x.ai/v1/website/grokbot_generalrelease_v21_1-b154efb9.mp4) (79 s, animated UI). media.x.ai refuses plain downloads; `yt-dlp --impersonate chrome` fetched them.

## What the product is

- **Seen.** "Grok Bot is your team of always-on agents. They have their own computer, work inside tools and apps like you do, and keep working 24/7." ([launch](https://x.ai/news/introducing-grok-bot))
- **Seen.** The design team cut the vocabulary to five objects: Bots, Chats, Prompts (used once, saved as Skills, or run as Routines), Tools, Artifacts. Everything else stays "beneath the interface until the user had a reason to care about it." ([design](https://x.ai/news/designing-grok-bot#rethinking-the-primitives))
- **Seen.** The main object is the Bot, not the conversation: "A Bot has a name. It has an avatar and a title. It remembers its conversations with you... When you come back tomorrow, you are coming back to the same Bot." ([design](https://x.ai/news/designing-grok-bot#from-chat-history-to-a-bot-roster))
- **Seen.** People run a chief of staff Bot over specialists so they are "not the middleman." ([launch](https://x.ai/news/introducing-grok-bot#work-with-many-bots-at-once), [design](https://x.ai/news/designing-grok-bot#organizing-intelligence)). The docs call it the **primary Bot**: "your main point of contact. It checks in with you on its own and coordinates work with your other Bots." ([docs](https://docs.x.ai/grok-bot/bots#your-primary-bot))
- **Seen.** Limits: about 50 Bots per account and six per group chat. ([design](https://x.ai/news/designing-grok-bot#the-disappearing-interface))
- **Seen.** The closing principle: "As agents take on more responsibility, the interface should ask less of the person." Every removal was judged by "Did this help someone delegate, or did it give them one more thing to manage?" ([design](https://x.ai/news/designing-grok-bot#the-disappearing-interface))

## Screens and interactions

### Sidebar: the roster

- **Seen.** Rows read like a messaging app: avatar, Bot name, time of the last message, and one line of the last message ("Need your yes on the Friday all-hands deck.", "8 intros drafted — sitting in the CRM till you send."). A search box and a + button sit on top. (Design post mock-up; launch video at 0:14 and 1:18.)
- **Seen.** The changelog later removed the time: "Sidebar rows no longer show the time of the last message" ([v0.52.0](https://x.ai/changelog/bot)). The design post mock-up still shows times. Both forms are on record.
- **Seen.** Pin Bots to the top, group them in sections that sync across devices, hide a Bot without deleting it (a collapsible **Hidden Bots** section). ([docs](https://docs.x.ai/grok-bot/bots#organize-your-roster), [v0.57.0](https://x.ai/changelog/bot))
- **Seen.** Unread handling: "View Unread" shows only Bots with unread messages ([v0.70.2](https://x.ai/changelog/bot)); the dock badge counts unread conversations, not messages ([v0.77.0](https://x.ai/changelog/bot)); unread Bots appear first in the search palette ([v0.26.0](https://x.ai/changelog/bot)).
- **Seen.** With one Bot the sidebar hides behind a toggle; two to four show as a narrow rail; five or more in full. ([v0.79.2](https://x.ai/changelog/bot))
- **Seen.** The search palette (Cmd/Ctrl+K) shows matching Bots, settings, actions and routines before messages. ([v0.54.0](https://x.ai/changelog/bot))

### The avatar carries identity and state

- **Seen.** Avatars were tuned to be recognized "almost peripherally": simple shapes with expressive eyes, variation through shape, color and accessories. The post shows the explorations (initials, emoji, 3D, blobs, line art, pixel art). ([design](https://x.ai/news/designing-grok-bot#who-is-this))
- **Seen.** The avatar shows state instead of a separate indicator: idle, thinking, working, waiting, blocked, done, each with its own motion. "If someone wants to check what it is doing, they can hover to see its current action." Three animated dots were rejected as too little; a full step list was what people asked for "mainly for reassurance". ([design](https://x.ai/news/designing-grok-bot#what-are-they-doing))
- **Seen.** The status line names the work ("Thinking it through", "Working on your computer") and appears right after you send, even for quick replies. While a Bot works with nothing to report, a 1:1 chat shows just its animated avatar. ([v0.67.0, v0.75.8, v0.70.2, v0.78.4](https://x.ai/changelog/bot); 1.0 video at 0:26 shows "Grok Bot is working" under the user's message.)

### Chat

- **Seen.** Bubbles, a "Today 6:36 PM" separator, and a composer whose placeholder names the Bot: "Message Notion Bot". (Launch video at 0:38.)
- **Seen.** "Your messages in a 1:1 Bot chat take that Bot's color; set Accent to Black in Settings → General to turn it off." ([v0.68.1](https://x.ai/changelog/bot))
- **Seen.** The transcript mixes conversation, system events, interactive objects and charts: "Created Routine Morning Briefing" appears as an event row; "6 messages with Kenny, Tyler and Jenny" is a collapsed exchange with other Bots; an email draft is a card with **Send email** and **Discard**. ([design](https://x.ai/news/designing-grok-bot#the-shape-of-information))
- **Seen.** A "Computer" card in the chat with a status pill (**Done**, **Skipped**) and an **Open computer** button. (Launch video at 0:14.)
- **Seen.** Reply to a specific message, react, mention with @, dictate, voice chat, voice memos, send a new message while work runs. "A direct message from you takes priority over background work and can redirect the current turn." ([docs](https://docs.x.ai/grok-bot/chat-and-collaboration#message-a-bot))
- **Seen.** Question cards for choices, and the Bot no longer repeats the question in a message beside the card ([v0.71.2](https://x.ai/changelog/bot)); a Scroll to bottom button ([v0.19.0](https://x.ai/changelog/bot)); reply quotes jump to the quoted message ([v0.70.2](https://x.ai/changelog/bot)).
- **Seen.** Outgoing email and Slack messages are drafts that need approval by default; a Bot can be switched to send directly, per Bot, by its owner. ([docs](https://docs.x.ai/grok-bot/chat-and-collaboration#review-a-draft-before-it-is-sent))

### The Bot's computer

- **Seen.** Four layouts were tried (floating, side by side, modal, full screen). "The more prominent we made the computer, the more the product encouraged users to supervise it." The result has three levels: **Status** (a title-bar icon turns purple while the computer is active), **Preview** (a pinned side panel), **Takeover** (full screen, take control, hand back). The computer's wallpaper follows the time of day. ([design](https://x.ai/news/designing-grok-bot#their-computer-not-yours))

### The Bot's details pane

- **Seen.** "The Bot details pane is one column, with a profile you click to edit above Media, Computer, and Routines tabs." ([v0.75.2](https://x.ai/changelog/bot)) The Bot's name in the chat header opens it ([v0.58.0](https://x.ai/changelog/bot)); the name reads as plain text until hovered or clicked to rename ([v0.71.2](https://x.ai/changelog/bot)).
- **Seen.** Right-click a routine for Pause, Resume, Test, Edit, Delete. ([v0.68.0](https://x.ai/changelog/bot)) The launch video (1:01) shows an empty Routines tab: "Routines are recurring tasks this agent runs on a schedule" and **Create Routine**.
- **Seen.** The Library filters by Pinned, All, Pages, Media, Links, Files, Apps. ([v0.79.2](https://x.ai/changelog/bot))

### New chat and groups

- **Seen.** The + button opens a "To:" field with a list of Bots, "Add or create another bot", **Tab** to add and **Enter** to open. Two to six Bots make a group chat. (Launch video at 1:18; [docs](https://docs.x.ai/grok-bot/chat-and-collaboration#start-a-group-chat).)
- **Seen.** In a group, each Bot message carries the Bot's avatar and name, and Bots mention each other inline ("Yep — @Copywriter the page shell is ready"). (Launch video at 1:20.)

## Memory

- **Seen.** Memory and Routines belong to the Bot; Tools and Skills belong to the account. "Capabilities can be shared broadly while context remains with the role that needs it." ([design](https://x.ai/news/designing-grok-bot#organizing-intelligence))
- **Seen.** A Bot keeps preferences, rules, facts about you and "a dated log of what it has worked on with you". A few facts (name, time zone) are shared by all your Bots. There is no memory screen for a personal Bot: ask "What do you remember about me?", correct it, or "Forget that...". ([docs](https://docs.x.ai/grok-bot/bots#what-a-bot-remembers))
- **Seen.** Team Bots propose additions to shared memory, and a manager approves or rejects each before others see it (screenshot in [Data Bot](https://x.ai/news/data-bot#data-bot-learns-from-experience)). A Bot suggests changes to how it works: "Suggestion from Account Manager: Default Acme renewals to annual? Update / Not now", with "Saved to memory" shown inline. ([1.0](https://x.ai/news/grok-bot-1-0#bots-learn-and-improve-as-they-work), [product page](https://x.ai/bot))
- **Seen.** "Memory is not a source of truth": keep changing facts in the source system, back safety rules with approvals. ([docs](https://docs.x.ai/grok-bot/bots#memory-is-not-a-source-of-truth))
- **Seen.** In Grok Build, memory is captured after each turn in the background, stored as markdown topic files, folded by `/dream`, and browsable read-only with `/memory`. ([Grok Build memory](https://x.ai/news/grok-build-memory))
- **Inferred.** xAI chose chat as the memory interface for personal Bots and a review queue only where several people feed one Bot. Nuko is one person, so the chat route fits; a review queue fits the shared memory bank.

## Routines

- **Seen.** Routines started as secondary configuration and moved into the Bot's main interface "as they became more important". The transcript shows what ran and gives a place to review the result. ([design](https://x.ai/news/designing-grok-bot#work-that-keeps-moving))
- **Seen.** Triggers in the post's list: schedules (daily, weekdays, weekly, monthly, every 30 minutes) and events (GitHub issue, PR opened or merged, checks failing, Slack messages, Linear status changes, webhooks). ([design](https://x.ai/news/designing-grok-bot#work-that-keeps-moving))
- **Seen.** "Ask it to follow along the next time you do a job. It watches the steps... saves your workflow as a routine." The video shows a **Teach a task** button and "Learn from demonstration", and the Bot replying "Got it — watching the demo and turning it into a skill." ([launch](https://x.ai/news/introducing-grok-bot#show-a-bot-how-its-done); video at 0:33 to 0:38)
- **Seen.** Creating a routine from chat ("can you do this every morning?") produces an inline "Created Routine" event, and after saving the Bot sums up what it does and who receives the result. ([design](https://x.ai/news/designing-grok-bot#the-shape-of-information), [v0.70.2](https://x.ai/changelog/bot))
- **Seen.** Grok's Automations keep a run history: "4 Succeeded, 2 Upcoming", each run a full conversation you can reopen; **Run now** to test. ([Automations](https://x.ai/news/grok-automations#every-run-is-a-full-conversation))
- **Seen.** A routine that loses a connector sign-in skips runs and shows a Reconnect card at most once a day. ([v1.2.3, v0.75.2](https://x.ai/changelog/bot))

## Proactivity

- **Seen.** 1.0: "Bots can recognize work that needs to be done and offer to take it on." Example: Launch Bot posts "New headphones launching in 2 weeks. I created a channel to keep us on track." ([1.0](https://x.ai/news/grok-bot-1-0#bots-take-initiative), video at 0:02)
- **Seen.** The product page opens with a Bot message nobody asked for: "Battery life moved to 40 hours this week, but the product page, retail cards, and press kit still say 32." ([product page](https://x.ai/bot))
- **Seen.** Haggle Bot's prompt: "Internal actions happen before you report, not as offers — never 'I can ping X if you want.'" and every finding opens with TODAY / SAVE / REC / NEXT. ([procurement](https://x.ai/news/grok-bot-procurement#a-simple-expression-of-intent))
- **Seen.** Trust is earned in stages. Accounting: week one observe, week two propose with a person approving, week three run routine work and escalate exceptions. Support: "crawl, walk, run", internal notes only and approval for every write at first. ([accounting](https://x.ai/news/grok-bot-accounting#train-bots-before-letting-them-work-independently), [support](https://x.ai/news/grok-bot-customer-support#establishing-the-foundation))
- **Seen.** Batch approvals: IncidentSweep shows the proposed batch of 204 tickets and the exact message; nothing is added after approval; any failure stops the batch. ([incidents](https://x.ai/news/incident-sweep#clearing-the-incident-backlog))
- **Seen.** "Smarter approvals. Bots better understand when you've already authorized an action and when they need to ask." ([1.0](https://x.ai/news/grok-bot-1-0#bots-are-smarter-faster-and-more-capable))

## Sharing

- **Seen.** A Bot is shared as a template (a copy without the computer, logins or history) or as a Team Bot (one Bot many people talk to, each person's conversation private). ([docs](https://docs.x.ai/grok-bot/bots#share-a-bot), [Team Bots](https://x.ai/news/team-bots))
- **Seen.** Team Bots have their own handle in Slack and Microsoft Teams, and join video calls as a tile that speaks in the call chat. Before sharing a deck it points out "slide 6 has sensitive financials" and offers a version without it. ([1.0](https://x.ai/news/grok-bot-1-0), video at 0:30 and 0:58)
- **Inferred.** Mostly irrelevant to Nuko (one user). The part that carries over is the Bot checking what is safe to post before it posts where others can read.

## The phone

- **Seen.** "Message a Bot from your phone or desktop, the way you would text someone on your team, and pick up the same thread later on either surface." ([launch](https://x.ai/news/introducing-grok-bot#message-it-like-a-teammate))
- **Seen.** The phone skips notifications for a Bot you are viewing on the computer and resumes when the computer locks, sleeps or idles ([v0.65.0](https://x.ai/changelog/bot)); while you use the desktop app, Bot replies and questions notify you there instead of on the phone ([v0.71.2](https://x.ai/changelog/bot)); phone notifications show the Bot's reply ([v0.29.0](https://x.ai/changelog/bot)); notifications say the Bot is waiting for you ([v0.68.0](https://x.ai/changelog/bot)).
- **Seen.** The launch video (1:24) shows the phone home as a list of Bots with avatars and one-line previews, the same shape as the desktop sidebar.

## Nuko today, compared

Looked at on a test server from this worktree (port 6755, data in `~/.nuko/dev-p22`, a copy of the PR #22 test data: Nico as chief, T3 sitter, Dr Egg). Screenshots: `~/.nuko/screenshots/p22/before/`.

**Already there**

- Bots are the sidebar's first object, with avatar, name, title and the start of the last message; the chief is a tile; the tree follows the reporting chain.
- Avatars from `open-bot-avatar` move by state (idle, thinking, working, waiting, blocked) and look happy when a reply is unseen.
- A "Needs you" list at the top of the sidebar ("Sent you a message", questions, approvals).
- Chat bubbles, time separators, a greeting, and a typing row that shows the latest progress line while the Bot works.
- A panel with avatar, name and title, then Activity (routines with run, edit and pause; computer, home and standby; workers), Library and Settings (instructions and notes, projects, notifications).
- A chief over specialists, Bot-to-Bot messages, per-Bot notification rules, three memory engines, routines on a clock or webhook.

**Missing**

- An unread mark on the Bot's own row: the only signals were the avatar's mood and the separate "Needs you" list. (Built in this PR.)
- A composer that says who reads the message: it said "Ask anything. @ files, $ skills, / commands" in every Bot chat. (Built.)
- Per-Bot color in the chat. (Built.)
- Event rows in the transcript for what the Bot did: routine created, work handed to another Bot or a worker, memory saved. Nuko hides tool activity in a Bot's chat, so these actions are invisible unless the reply mentions them.
- A run history per routine with each run openable. The Routines list has a run button and shows the last result only.
- Group chats with several Bots.
- Teaching by demonstration.
- Suggestions from a Bot to change its own instructions, answered with Update / Not now.
- Opening the Bot's panel from its name in the header.

**Worse**

- The Bot's state is shown twice in two forms (avatar motion and a "Working" word on the row) while Grok uses one. Nuko's row word does not say what the work is.
- A white avatar on a white panel nearly disappears in the light theme (Nico in `before/light-chat-sidebar-panel.png`).

## What this PR builds

Ordered by how often it changes daily use.

1. **Unread Bots stand out in the sidebar.** A Bot whose last message Julio has not opened shows its name in bold, its preview in full contrast, and a dot (on the tile's corner for the chief). A chat never opened counts too, as for a Bot another Bot created; the phone home uses the same rule. A Bot waiting on Julio keeps its "Needs you" badge instead. Source: Grok's unread handling ([v0.70.2, v0.77.0, v0.26.0](https://x.ai/changelog/bot)).
2. **The composer names the Bot**: "Message Nico", on one line with "…" when the name is long. Source: launch video at 0:38.
3. **Julio's messages take a tint of the Bot's color** in its chat: up to 22% of the color, less when needed to keep the bubble's text at 4.5:1 in the current theme, and none for white, black or gray Bots. Source: [v0.68.1](https://x.ai/changelog/bot).

Screenshots: `~/.nuko/screenshots/p22/before/` and `~/.nuko/screenshots/p22/after/`, dark and light: Nico's chat with the panel, Dr Egg's chat, and (after only) the composer at 320 px wide.

## Experiments for later

Each needs server work or the phone app. Each says what would show it works.

1. **Action rows in a Bot's chat.** Show one line per routine created or changed, hand-off to another Bot, worker started, and memory saved ("Created routine Morning brief", "Asked Dr Egg to check the build"), each opening its detail. Needs the server to mark which tool results are chat-visible events. Works if Julio stops asking a Bot "did you set that up?" and stops opening the worker list to find what a Bot started.
2. **"What it's doing now" on hover.** Put the running turn's latest progress line on the Bot's shell so the sidebar can show it on hover. Works if hovering a working Bot answers "what is it doing" without opening the chat, measured by fewer chat opens on Bots that are mid-turn.
3. **Routine runs as a list.** Each routine shows its last runs with result and a link to the run's thread; failed or skipped runs say why. Works if a failed night is found from the Routines tab in one click instead of from the chief's message.
4. **A Bot proposes changes to its own instructions** as a card with Update / Not now, built on `t3_bot_instructions` versions. Works if Julio accepts most proposals and the number of corrections he repeats goes down.
5. **Memory saved, shown inline.** When `t3_bot_remember` or `t3_bot_share` runs in a turn Julio started, show "Saved to memory" with the text and an undo. Works if wrong memories are removed the same day instead of discovered later.
6. **Phone notifications follow the desktop.** Skip the phone alert while Julio has that Bot's chat open on a computer, as Grok does. Needs the P6 sender to know where Julio is looking. Works if Julio stops getting duplicate alerts for chats he is reading.
7. **Phone home as a list of Bots** with avatar, unread dot and preview, matching the sidebar. Works if Julio opens Bots from the phone home without scrolling past threads.
8. **Teach by demonstration.** A "Teach a task" mode that records what Julio does in a browser and turns it into a routine. Large; first test whether a recorded browser session plus a prompt produces a routine Julio keeps.
9. **Group chats of two to six Bots** for one shared outcome, with @mentions deciding who answers. Works if a cross-Bot job (for example a release) finishes without Julio relaying messages between Bot chats. _(Note, 2026-12-03: xAI briefly moved Grok Bot group chats to read-only on Nov 30 due to usage burn, rolled that back the same day, and confirmed on Dec 2 that group chats stay.)_
