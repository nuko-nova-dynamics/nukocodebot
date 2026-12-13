# Draft card research: how AI assistants let a person review an AI-drafted email or message

Researched 2026-12-11 for the Nuko draft card redesign (Bot drafts an email or WhatsApp/text, the owner approves from their phone). Every claim below links to the official page it came from. Where an official page did not cover a point, the claim is listed under Gaps instead.

## Summary

- "grokbot" is **Grok Bot**, xAI's agent app (docs at docs.grok.com, launched in beta 11 Aug 2026 on desktop and iOS, Android followed). It is the closest match to Nuko: Bots draft email, Slack and X messages as cards in the chat with **Send** and **Discard**, and the owner approves from desktop or phone.
- The owner's recollection was mostly right. Grok Bot's email draft card has a **From picker** for Gmail send-as addresses, an editable **Bcc row**, recipients you review before sending, a list of **attached files** the Bot prepared, your Gmail **signature** with a **Remove signature** control, and an **In reply to** line that shows the mail being answered. Pasting images is documented for the chat composer (talking to the Bot). I found no source that says you can paste an image into the draft card itself.
- Grok Bot defaults to "drafts need approval" per Bot. A **Needs approval** menu on the card lets the owner switch a Bot to send directly. Mail the owner did not ask for in chat (routines, incoming mail) always waits as a draft.
- Grok Bot's mobile apps added the details a phone approval flow needs: a Send menu with sending choices, **Send all** for a batch of drafts, **Copy draft** on a long press, and "Couldn't send this draft" with Send kept available. A card that loses its attachment collapses to a "Discarded Email Draft" pill.
- Gemini app shows a drafted Gmail message as an **editable card** with **Send** and an **Edit in Gmail** handoff that opens full Gmail compose with subject, body and recipient filled in. That is a useful escape hatch for anything the card cannot do.
- The agent products ask before sending by default, and some let the person loosen that: Claude's Auto mode lets a check approve, and Grok Bot can be set to send directly. ChatGPT's approval card has "Allow low-risk actions" and "Always allow", but OpenAI lists sending email as a higher-risk action and does not say whether those options cover it. Gemini agent asks "each time" for sending communications. None of OpenAI's or Anthropic's pages describe what fields their approval card lets you edit.
- Claude on iPhone hands the draft to the native composer (Mail, Messages, WhatsApp) with content pre-filled, and the person presses Send there. Apple's MessageUI APIs work the same way: an app can pre-fill To, Cc, Bcc, subject, body, attachments and preferred From, but only the person can send.
- Apple Mail on iPhone hides Cc, Bcc and From behind one **"Cc/Bcc, From"** row. Mail on Mac hides Bcc until you turn it on. This is the standard pattern for keeping a phone compose view short.
- Undo windows: Gmail 5/10/20/30 s; Apple Mail 10 s default, up to 30 s on iPhone; Superhuman 10 s; Shortwave 10 s default; iMessage unsend up to 2 minutes.
- In the mail clients, scheduling sits on or beside the Send button: Gmail's Send arrow, Apple's long-press on Send (iPhone) and Send Later button (Mac), Shortwave's right side of Send. Grok Bot's Send menu is documented only with "Needs approval" as an example; I found no scheduling in it.
- Superhuman's Auto Drafts can be sent as they are or edited first, and an edited one becomes a regular draft. Shortwave's Tasklet drafts are reviewed and tweaked before sending, and its built-in assistant offers an "Insert draft" action into the composer. Superhuman shows version **chips** at the top of the draft, leaves **placeholders** for facts the AI could not infer, and warns at send time if one remains.
- For texts, Gemini on Android drafts and sends SMS or WhatsApp in conversation; the help pages do not say whether it shows a confirm card. Apple's Siri confirms before sending a text unless the person turns on "Automatically Send Messages".

## xAI Grok (Grok Bot, Grok connectors)

**What "grokbot" is.** Grok Bot is an xAI product: "Grok Bot is your team of always-on agents. They have their own computer, work inside tools and apps like you do" ([launch post, 11 Aug 2026](https://grok.com/news/introducing-grok-bot)). The post says it is in beta for SuperGrok and Cursor subscribers "on desktop and iOS", and the download links point to Cursor's update server ([same](https://grok.com/news/introducing-grok-bot)). Its own mail domain is `mail.grokbot.com` ([docs](https://docs.grok.com/grok-bot/computer-and-apps)). The subreddit r/GrokBot and third-party reviews (builder.io, mindstudio.ai) use "GrokBot" for the same app; I did not use them as sources.

**The draft card (desktop and phone)**

- "When a Bot prepares an email or Slack message for you, the conversation can show an editable draft. Review the recipients and body, then choose **Send** ... Choose **Discard** to drop the draft." ([Message and collaborate](https://docs.grok.com/grok-bot/chat-and-collaboration))
- On the phone: "the conversation can show a draft you can edit. Choose **Send** or **Discard**." ([Grok Bot for mobile](https://docs.grok.com/grok-bot/mobile))
- First shipped in 0.45.0, 8 Sep 2026: "Your Bot can write an email or Slack message as a draft for you to review, then Send or Discard it." ([changelog](https://grok.com/product/bot/changelog#v0.45.0))
- Outlook support (0.60.0): "review a Bot's new email in chat, then choose Send email to send it from your Outlook account." ([changelog](https://grok.com/product/bot/changelog#v0.60.0))
- Formatted bodies (0.68.1): "recipients see headings, bold text, and lists." ([changelog](https://grok.com/product/bot/changelog#v0.68.1))
- Discard was missing for a while and came back in 0.77.0: "Email draft cards have a Discard button again" ([changelog](https://grok.com/product/bot/changelog#v0.77.0)).

**Fields**

- From: "Email drafts can go out from a verified Gmail send-as address, with a From picker when you have more than one." (0.68.0, [changelog](https://grok.com/product/bot/changelog#v0.68.0))
- Choosing an account: when the Bot's own address and Gmail or Outlook could both work, "the Bot asks which account to send from" ([docs](https://docs.grok.com/grok-bot/computer-and-apps)). Gmail connects "one mailbox at a time" ([same](https://docs.grok.com/grok-bot/computer-and-apps)).
- Bcc: "An email draft that has a Bcc shows a Bcc row, and you can edit it." (iPhone and Android 1.27.0, [changelog](https://grok.com/product/bot/changelog#ios-v1.27.0)). Desktop 1.3.0: "An email draft can carry a Bcc, on the draft card and in Mac Mail." ([changelog](https://grok.com/product/bot/changelog#v1.3.0))
- To: the docs say "Review the recipients" ([docs](https://docs.grok.com/grok-bot/chat-and-collaboration)). A Slack draft "shows the other person's name on its To row" ([1.3.0](https://grok.com/product/bot/changelog#v1.3.0)).
- Signature: "A Gmail draft card shows your Gmail signature under the message" ([docs](https://docs.grok.com/grok-bot/computer-and-apps)), and "An editable Gmail draft that shows a signature has a Remove signature control, and the mail goes out without it." ([1.3.0](https://grok.com/product/bot/changelog#v1.3.0))
- Sending limits for the Bot's own address: "Up to 50 recipients per email, across To, Cc, and Bcc" and "Up to 10 attachments, up to 10 MB each and 25 MB in total" ([docs](https://docs.grok.com/grok-bot/computer-and-apps)).

**Attachments and images**

- "A Gmail or Outlook draft can include files the Bot prepared. The card lists them, and they're sent with the message. If a file changed after the draft was prepared, nothing is sent and the card opens again so you can review it." ([docs](https://docs.grok.com/grok-bot/chat-and-collaboration))
- Drafts from the Bot's own address "show attachments as file cards, marked when they can't be sent, changed since attached, are too large, or weren't scanned." ([0.71.2](https://grok.com/product/bot/changelog#v0.71.2))
- "An email draft whose attached file the Bot can no longer read collapses to a Discarded Email Draft pill" ([iPhone 1.29.0](https://grok.com/product/bot/changelog#ios-v1.29.0)).
- Pasting images is documented for messages to the Bot: "Paste text, links, and images" and "drag files into the composer. You can also paste images and links." ([chat](https://docs.grok.com/grok-bot/chat-and-collaboration), [files](https://docs.grok.com/grok-bot/files-and-results)). Phone: "Take or attach a photo" ([mobile](https://docs.grok.com/grok-bot/mobile)).

**Reply, forward, thread context**

- "an email reply's In reply to line opens the thread in Gmail or Outlook, and a Gmail reply draft shows the mail it answers." ([1.4.0, 30 Nov 2026](https://grok.com/product/bot/changelog#v1.4.0))
- Gmail can "attach files to drafts and sends, reply all, add a note when forwarding" ([0.75.2](https://grok.com/product/bot/changelog#v0.75.2)). On iPhone, "a forward can be sent from the phone when its original is shown." ([1.28.0](https://grok.com/product/bot/changelog#ios-v1.28.0))
- "A forward, or an email with an attachment Auto Review can't fully read, always waits for your OK." ([Approvals](https://docs.grok.com/grok-bot/approvals-security-and-privacy))

**Approve, edit, reject on phone and desktop**

- Default and opt-out: "Bots draft outgoing messages for your review by default. A draft card shows **Needs approval**." Choosing **Disable drafts for Bot** makes that Bot send directly, subject to Auto Review; it is per Bot and owner-only ([docs](https://docs.grok.com/grok-bot/chat-and-collaboration)).
- Send menu: "On an email or Slack draft card, Send opens a menu of sending choices, such as Needs approval." ([iPhone 1.27.0](https://grok.com/product/bot/changelog#ios-v1.27.0))
- Batches: "When the Bot drafts several messages at once, Send all sends the whole batch." ([iPhone 1.28.0](https://grok.com/product/bot/changelog#ios-v1.28.0)). "Approval cards that belong together show as one stack you can approve at once." ([1.4.0](https://grok.com/product/bot/changelog#v1.4.0))
- After the fact: "A long press on a sent or discarded draft card offers Copy draft." Failure: "A draft whose send failed says Couldn't send this draft and keeps Send available." ([iPhone 1.30.0, 4 Dec 2026](https://grok.com/product/bot/changelog#ios-v1.30.0))
- Long drafts on phone: "a long email draft scrolls to its end" and dragging keeps the keyboard up ([iPhone 1.27.0](https://grok.com/product/bot/changelog#ios-v1.27.0)).
- Who triggered it matters: "Email from a routine, an incoming message, or other work you didn't start with that request waits as a draft until you press **Send**" ([Approvals](https://docs.grok.com/grok-bot/approvals-security-and-privacy)). There is "no option for unattended sending" from the Bot's own address ([docs](https://docs.grok.com/grok-bot/computer-and-apps)).
- Expiry: a card from chat "doesn't expire on a timer"; a card from background work "expires after 30 minutes", then shows **Expired** ([Approvals](https://docs.grok.com/grok-bot/approvals-security-and-privacy)).
- Generic approval cards (not drafts) use **Allow once / Always allow / Deny**. "On the phone, tap a card to see the full request and all of its buttons." ([Approvals](https://docs.grok.com/grok-bot/approvals-security-and-privacy))
- Drafts and approval cards "do not appear in a group" chat ([docs](https://docs.grok.com/grok-bot/chat-and-collaboration)).
- Phone notifications: "Enable notifications if you want to know when a Bot has a result, question, or approval request." ([mobile](https://docs.grok.com/grok-bot/mobile))

**Other message types.** X Chat messages and X posts get draft cards "with Send, Discard, Post, and Reply, and publish only after you confirm" ([1.1.0](https://grok.com/product/bot/changelog#v1.1.0)); several show as a sideways carousel ([1.3.0](https://grok.com/product/bot/changelog#v1.3.0)). "Slack draft cards look like a Slack message" ([iPhone 1.28.0](https://grok.com/product/bot/changelog#ios-v1.28.0)). Phone calls show a card with "who you are calling, the number, and Call" ([iPhone 1.24.1](https://grok.com/product/bot/changelog#ios-v1.24.1)). I found no WhatsApp, SMS or iMessage sending in Grok Bot's docs; the phone apps it can use are Calendar, Contacts, Location, Alarms, Reminders and Home ([mobile](https://docs.grok.com/grok-bot/mobile)).

**Grok (chat) Gmail connector.** Grok's Gmail connector can "Compose and manage drafts so you can review before sending" and "Send messages, reply, and forward when write permissions are enabled" ([Gmail connector](https://docs.grok.com/grok/connectors/gmail-google-calendar)). The page does not describe a draft UI.

## OpenAI ChatGPT

- Sending from chat, 8 Jun 2026: "ChatGPT will create a draft and you can choose to send it without leaving ChatGPT. Sending emails is available on the web" ([release notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)).
- Approval: "ChatGPT may show an approval card describing the app and the proposed action", with Deny, Allow once, Allow low-risk actions and Always allow. Sending "an email, message, comment, or invitation" is listed as a higher-risk action ([app permissions](https://help.openai.com/en/articles/20001495)).
- Outlook: "Confirm the intended mailbox and recipients before approving a send." Sends are plain text ([Outlook apps](https://help.openai.com/en/articles/12512241-outlook-email-and-calendar-apps-in-chatgpt)).
- Agent mode is retired: "ChatGPT agent mode is no longer available." Approvals in Work and Voice use on-screen controls: "Spoken approval is not supported." ([ChatGPT Work](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex))
- Scheduled tasks: "An action that sends a message or changes external data may require approval ... the task pauses until you review it." ([scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt))
- Dots (proactive assistant) do not always show a draft first: "Not always. Auto-review checks what your dot plans to send and whether the recipients match" ([dots email](https://help.openai.com/en/articles/20001732-set-up-and-use-your-dots-email)). "A new recipient needs fresh authorization." ([dots security](https://learn.chatgpt.com/docs/enterprise/dots-security))
- Texts: the Apple Messages plugin runs in the Mac desktop app only. "ChatGPT sends messages only after you approve the message and its recipients", and persistent approval "removes your final chance to review" ([plugins](https://learn.chatgpt.com/docs/plugins?surface=app)).

## Google Gemini and Gmail

**Gemini app drafting Gmail**

- The draft is an editable card: "Edit the email directly, or Select **Help me write** or highlight text in the email body, and describe your changes." Then "To send the email, select **Send**." ([Gemini help](https://support.google.com/gemini/answer/18741629?hl=en&co=GENIE.Platform%3DDesktop))
- Handoff: "select **Edit in Gmail**. A new Gmail compose window opens with the drafted email content, subject, and recipient" ([same](https://support.google.com/gemini/answer/18741629?hl=en&co=GENIE.Platform%3DDesktop)). On iPhone: "tap the email to edit it" ([iOS version](https://support.google.com/gemini/answer/18741629?hl=en&co=GENIE.Platform%3DiOS)).
- Gemini agent: "very sensitive actions require your permission each time", including "Sending communications" ([Gemini agent](https://support.google.com/gemini/answer/17094507?hl=en&co=GENIE.Platform%3DiOS)). The Workspace agent "drafts the outreach, and pauses at a clear confirmation gate. You review the draft and click 'approve.'" ([Workspace blog, 9 Dec 2026](https://workspace.google.com/blog/product-announcements/introducing-the-gemini-agent-and-minis-in-google-workspace))
- Gemini side panel in Gmail, for the inbox actions it takes (not for sending mail): "When an action is confirmed, you have 60 seconds to undo it." ([Gmail help](https://support.google.com/mail/answer/14355636?hl=en&co=GENIE.Platform%3DDesktop))

**Help me write and suggested replies**

- Works on new mail, replies and drafts; on iPhone the flow is Create, edit ("Tap the generated text and make your changes"), then **Insert**; refining an existing draft ends in **Replace**. Recreate discards the previous version ([Help me write, iOS](https://support.google.com/mail/answer/13955415?hl=en&co=GENIE.Platform%3DiOS)).
- On the web, Undo and Redo switch between versions, and **Sources** shows which emails were used ([Help me write, web](https://support.google.com/mail/answer/13955415?hl=en&co=GENIE.Platform%3DDesktop)).
- Suggested replies: "Before you send a response, you can edit it." ([suggested replies](https://support.google.com/mail/answer/15464729?hl=en&co=GENIE.Platform%3DDesktop))

**Gmail compose**

- To, Cc, Bcc fields; autocomplete: "A list of matching addresses appears as you type." ([compose](https://support.google.com/mail/answer/2819488?hl=en&co=GENIE.Platform%3DDesktop), [autocomplete](https://support.google.com/mail/answer/9259768?hl=en))
- From: "click the "From" line ... Select the address to send from", up to 99 addresses ([send as](https://support.google.com/mail/answer/22370?hl=en)).
- Images: drag into compose on the web. On iPhone a single photo goes inline, with a per-photo **Send as attachment** / **Send inline** toggle ([attachments iOS](https://support.google.com/mail/answer/6584?hl=en&co=GENIE.Platform%3DiOS)). Over 25 MB, Gmail swaps in a Drive link ([attachments web](https://support.google.com/mail/answer/6584?hl=en&co=GENIE.Platform%3DDesktop)).
- Thread context: "click Show trimmed content"; the reply type (reply, reply all, forward) and subject change from a menu inside compose ([reply help](https://support.google.com/mail/answer/9259856?hl=en)).
- Schedule send from the arrow next to Send; a cancelled scheduled email "becomes a draft" ([schedule](https://support.google.com/mail/answer/9214606?hl=en&co=GENIE.Platform%3DDesktop)). Undo: "a Send cancellation period of 5, 10, 20, or 30 seconds" ([compose](https://support.google.com/mail/answer/2819488?hl=en&co=GENIE.Platform%3DDesktop)).

**Gemini sending texts (Android)**

- Draft, refine, then "Send it to [contact name]" through the default SMS app or WhatsApp; it "uses the last app it used to message the same contact" ([Messages](https://support.google.com/gemini/answer/15574940?hl=en), [WhatsApp](https://support.google.com/gemini/answer/15574928?hl=en)). On Android Auto, it "will repeat your message and confirm if you are ready to send it. You can ask to send, cancel, or refine." ([Android Auto](https://support.google.com/androidauto/answer/6348317?hl=en))

## Anthropic Claude

- Gmail connector: "**Send, reply to, and forward emails** from Gmail. By default, outside Auto mode, Claude asks for your approval before each" ([Google Workspace connectors](https://support.claude.com/en/articles/10166901-use-google-workspace-connectors)). It can read attachments up to about 12 MB; I found nothing on attaching files to a sent email.
- Microsoft 365: "Claude can't send, forward, or draft emails with attachments", and sent mail "includes a message header identifying it as agent-initiated" ([Microsoft 365](https://support.claude.com/en/articles/15183774-connect-to-microsoft-365)).
- Permission modes: Manual asks each time; Auto lets a check approve; a single tool "such as one that sends email" can be set to "Always ask" ([Cowork](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork)). Claude in Chrome's Manual mode approves a plan up front: "Make changes" or "Approve plan" ([Chrome permissions](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide)).
- iPhone handoff to native apps: "Compose emails that open directly in the Mail app ... with the subject and content pre-filled." Then "Review the pre-filled content and make any changes if needed. Send the message as you normally would." Texts can go "through the Messages app or any messaging platform like WhatsApp" ([iOS apps](https://support.claude.com/en/articles/11869619-use-claude-with-ios-apps)). "Claude does not read existing messages or emails, only creates new content." ([same](https://support.claude.com/en/articles/11869619-use-claude-with-ios-apps))
- Phone and watch approval: the Apple Watch card says "Tap 'Show details' ... Tap 'Allow once,' 'Always allow,' or 'Decline.'" ([Apple Watch](https://support.claude.com/en/articles/18637277))
- Claude Duet "may make small changes without asking, like saving an email draft", and "If you can't approve right away, Claude Duet finishes other parts of the task and brings the approval back to you later." ([Duet](https://support.claude.com/en/articles/17631495))

## Superhuman

- Auto Drafts: "Open your inbox to find every reply already drafted for you". Each one can be sent "with one click", or edited and then sent. (Business and Enterprise only.) ([Auto Drafts](https://help.superhuman.com/hc/en-us/articles/46005658551053-Auto-Reminders-Auto-Drafts))
- Versions: "click a chip to switch between versions"; the chips sit at the top of the draft. Placeholders: "If a placeholder is still present when you hit send, Mail will alert you before the email goes out." Editing ends auto-refresh ([same](https://help.superhuman.com/hc/en-us/articles/46005658551053-Auto-Reminders-Auto-Drafts)).
- Email Assistant drafts in Gmail "are never sent automatically" ([Email Assistant](https://help.superhuman.com/hc/en-us/articles/46005854346893-Email-Assistant-by-Superhuman-Mail-Gmail)).
- Instant Reply: three drafts at the bottom of the message; Enter (Reply All), R (Reply) or F (Forward) inserts it; on mobile "Tap a chip to switch between replies. To edit the reply, tap the draft." ([Instant Reply](https://help.superhuman.com/hc/en-us/articles/46005583725709-Instant-Reply))
- Voice drafting on mobile: "Accepting the draft doesn't send it", and "Mail will fill in the To and Subject for you." ([Write with AI](https://help.superhuman.com/hc/en-us/articles/46005557122957-Write-with-AI))
- MCP: "Keep send_draft on Needs approval so a message never goes out without your sign-off." "Attached files appear on the draft card with a paperclip icon and the file name." ([MCP server](https://help.superhuman.com/hc/en-us/articles/46005696690317-Superhuman-Mail-MCP-Server))
- From alias: Cmd+Shift+F on desktop; on mobile "expand your draft to full screen ... tap the From: address" ([Alias](https://help.superhuman.com/hc/en-us/articles/46005743269901-Alias)).
- Attachments: drag and drop; "Attached files appear beneath the composer as chips". Replies drop original attachments, forwards keep them ([Attachments](https://help.superhuman.com/hc/en-us/articles/46005568142989-Attachments)).
- Undo: "hit Z within 10 seconds" ([Undo](https://help.superhuman.com/hc/en-us/articles/46005666743309-Undo)).

## Shortwave

- AI assistant in the right sidebar (Cmd-J) or the ✨ icon on mobile; one click gives "a complete, contextual draft", and follow-up instructions refine it ([AI assistant](https://www.shortwave.com/docs/guides/ai-assistant/)).
- Placeholder check: "Added warning before sending emails that contain `{placeholder_text}`" (1 Nov 2024). The assistant "waits for action confirmation while organizing your inbox" (21 Jan 2025) ([changelog](https://www.shortwave.com/changelog/)).
- Background drafts come from Tasklet: "Review it, tweak it, and send it" ([blog, 6 Jan 2026](https://www.shortwave.com/blog/shortwave-tasklet-integration/)). As of 20 Nov 2026 Tasklet can "choose which address to send from, change recipients, and send when you ask it to", and iOS can "Paste files, including PDFs, directly into the composer" ([changelog](https://www.shortwave.com/changelog/)).
- Schedule send from the right side of Send; "Undo send is set to 10 seconds by default"; "click 'Edit' on the banner to revert the message to a draft" ([blog, Jan 2023](https://www.shortwave.com/blog/announcing-scheduled-send-and-undo-send/)).
- Alias: "change the sending alias by clicking the reply arrow in the top left of the compose box" ([migration guide](https://www.shortwave.com/docs/migrations/migrating-from-superhuman/)).

## Apple Mail, Messages, and system APIs

**Mail on iPhone (iOS 27)**

- "In your message draft, tap the Cc/Bcc, From field. Tap the From field, then choose an account." "As you type, Mail automatically suggests people from your Contacts." Recipients can be dragged between address fields ([send email](https://support.apple.com/guide/iphone/send-email-iph742b6abb1/27/ios/27)).
- Send Later: "touch and hold the Send button, then choose when you want to send the message." ([same](https://support.apple.com/guide/iphone/send-email-iph742b6abb1/27/ios/27))
- Undo: "You have 10 seconds to change your mind" by default, adjustable "up to 30 seconds" ([Undo Send](https://support.apple.com/guide/iphone/unsend-email-with-undo-send-iph0e7288015/27/ios/27), [settings](https://support.apple.com/guide/iphone/change-mail-settings-iph80dabb18b/27/ios/27)). Mark Addresses shows outside-domain recipients in red ([settings](https://support.apple.com/guide/iphone/change-mail-settings-iph80dabb18b/27/ios/27)).
- Attachments from a button above the keyboard (Attach File, Photo Library, Take Photo or Video, Scan Document); small files may appear inline; large files offer Mail Drop ([attachments](https://support.apple.com/guide/iphone/add-email-attachments-iph8580f163b/27/ios/27)).
- Forward asks "Include or Don't Include" for attachments; selecting text before Reply quotes only that text ([reply and forward](https://support.apple.com/guide/iphone/reply-to-and-forward-emails-iph3caef30a/27/ios/27)).
- Minimize: "swipe down on the title bar of a message you're writing to save it for later" ([drafts](https://support.apple.com/guide/iphone/save-an-email-draft-iph37c056e7/27/ios/27)).
- Writing Tools: Rewrite with Friendly, Professional or Concise; Proofread; Compose. You can "revert to the original version of your text" ([Writing Tools](https://support.apple.com/guide/iphone/writing-tools-write-improve-summarize-iph6f08da1d2/27/ios/27)).

**Mail on Mac (macOS 27)**

- Bcc is hidden by default: "click the Header Fields button in the toolbar ... then choose Bcc Address Field." Undo Send "within 10 seconds"; Send Later offers presets and a custom date ([send email](https://support.apple.com/guide/mail/send-email-messages-mlhlp1098/mac)).
- Aliases "appear in the From pop-up menu when you write a new message" ([account settings](https://support.apple.com/guide/mail/change-account-information-settings-cpmlprefacctinfo/mac)). Mail can pick the From address "based on the email address of the first recipient" ([composing settings](https://support.apple.com/guide/mail/change-composing-settings-cpmlprefcomp/16.0/mac/27)).
- Drag files from the desktop, Finder or an app into the message; images go inline at actual size, with a size menu ([attachments](https://support.apple.com/guide/mail/send-attachments-mlhlp1050/16.0/mac/27)).

**Messages and APIs**

- iMessage: schedule "up to 14 days into the future"; a scheduled message shows a dashed border and stays editable ([Send Later](https://support.apple.com/guide/iphone/schedule-text-messages-to-send-later-iph5ae9a7be6/27/ios/27)). Unsend "for up to 2 minutes", edit up to five times within 15 minutes; "You can't edit or unsend SMS, MMS, or RCS text messages." ([unsend](https://support.apple.com/guide/iphone/unsend-or-edit-messages-iphe67195653/27/ios/27))
- Siri confirms texts unless "Automatically Send Messages" is on ([Siri settings](https://support.apple.com/guide/iphone/change-siri-settings-iphc28624b81abc/27/ios/27)).
- `MFMailComposeViewController` "only lets you construct the initial message and present it for user approval"; after presentation "The user can still edit the content of the email, but your app can't." It sets To, Cc, Bcc, subject, body, attachments and a preferred From ([Apple docs](https://developer.apple.com/documentation/messageui/mfmailcomposeviewcontroller)). `MFMessageComposeViewController` follows the same rule for texts ([Apple docs](https://developer.apple.com/documentation/messageui/mfmessagecomposeviewcontroller)). Neither runs on native macOS.
- HIG: "ask for confirmation before performing a significant action on someone's behalf" and put "controls like Edit, Undo, Retry, or Adjust near generated content" ([HIG Generative AI](https://developer.apple.com/design/human-interface-guidelines/generative-ai)).

## Patterns to adopt for Nuko

1. **One card, two densities.** Collapsed card in the chat: channel icon, From account, To chips (first two names plus "+N"), subject, first lines of the body, attachment count, and Send / Discard. Tapping opens the full editor (sheet on iPhone, inline expand on desktop). This is a Nuko proposal; the nearest documented behavior is Grok Bot's generic approval cards ("tap a card to see the full request") and Apple's compose view.
2. **Field order (Nuko's choice):** From, To, Cc, Bcc, Subject, body, attachments tray, signature, quoted context. The controls come from Gmail (From line, To/Cc/Bcc), Apple Mail (one "Cc/Bcc, From" row on iPhone) and Grok Bot (From picker, Bcc row, file list, In reply to); none of the sources documents this exact order.
3. **Collapsed Cc/Bcc/From row on the phone.** Copy Apple's "Cc/Bcc, From" row. Show it expanded automatically when the Bot filled Cc or Bcc, or when the From account differs from the default. A Cc or Bcc the Bot added must never be hidden (Grok Bot shows a Bcc row whenever the draft has a Bcc).
4. **From picker.** List every connected send-as identity (Gmail send-as aliases, other accounts). Show the picker only when there is more than one choice, as Grok Bot does. For WhatsApp or text, the "From" is the channel (WhatsApp, iMessage, SMS), and it should be visible and switchable.
5. **Recipient chips with autocomplete** from the owner's contacts. Chips can be dragged between To, Cc and Bcc (Apple). Mark outside or first-time recipients (Apple shows outside-domain names in red; ChatGPT requires fresh approval for a new recipient).
6. **Attachment tray** under the body. Files the Bot attached show as file chips with name, size and a remove (x) control. Paste and drop add images and files; on iPhone use an attach button with Photos, Camera and Files. Mark chips that cannot be sent (too large, unreadable) and block Send until resolved; this hard block is Nuko's proposal. Grok Bot documents narrower cases: a Gmail or Outlook file that changed after the draft was prepared stops the send and reopens the card, and, for mail from the Bot's own address, an attachment Auto Review cannot fully read waits for approval. Offer an inline vs attachment toggle for a single image (Gmail iOS).
7. **Quoted thread context.** A reply or forward shows an "In reply to" line (sender, subject, date) that expands to the original message, trimmed by default ("Show trimmed content" in Gmail). Show Reply / Reply all / Forward as a label the person can change.
8. **Signature** shown under the body with a Remove control (Grok Bot), so the Bot does not write its own sign-off.
9. **Placeholders.** Have the Bot leave a visible placeholder for any fact it could not confirm, and warn before sending while one remains (Superhuman, Shortwave).
10. **Send with a menu (Nuko proposal).** Primary tap sends. A menu or long-press on Send offers Send later and "Always ask for this Bot / Let this Bot send directly". Scheduling on Send comes from Gmail and Apple; the per-Bot approval switch comes from Grok Bot's Needs approval control.
11. **Undo window.** After Send, show a toast with Undo for 10 s by default (configurable to 5, 20 or 30 s), and send only after the window closes. Gmail, Apple Mail, Superhuman and Shortwave all use 10 s as a default or option. Undo turns the message back into a draft card.
12. **Phone approve flow.** Push notification names the Bot, recipient and subject. Tapping it opens the card, never sends from the notification. Support "Send all" for a batch, and a long-press "Copy draft". On failure, keep the card open with "Couldn't send this draft" and Send still available.
13. **"Open in Mail / Gmail / WhatsApp" escape hatch** in the overflow menu: hand the draft to the real composer pre-filled (Gemini's Edit in Gmail; Apple's MFMailComposeViewController and MFMessageComposeViewController on iPhone; Claude's iOS handoff).
14. **Origin rules.** Drafts the Bot made on its own (routines, incoming mail) always wait for approval and could expire after a set time (a Nuko policy choice; Grok Bot documents 30 minutes for approval cards from background work, and says chat-triggered approval cards also close when the person sends a new message or changes Auto Review settings); drafts the owner asked for in chat stay open until answered. Forwards, and attachments the system cannot scan, always need approval.
15. **Discarded and sent states.** The card stays in the chat after Send or Discard, collapsed to a status line ("Sent 9:41", "Discarded"), and can still be copied.

## What Nuko took from this

The redesigned card (Nuko PRs after this one) follows patterns 2 to 7 and 12: From, To, Cc, Bcc, Subject, body and a file tray in that order; Cc and Bcc behind one row unless the Bot filled them; a From picker only when the Bot's Behest agent can send from more than one mailbox; recipient chips with contact suggestions from the sending mailbox; paste, drop and pick for files; and an "In reply to" or "Forwarding" line the person can expand. The requirement for the build: the edited fields on the card are exactly what goes out. The planned implementation has Nuko's server, not the Bot, send the approved email through Behest, so the Bot cannot change it after the person's Send. Scheduling, undo-send and Send all are left for later.

## Gaps (could not verify from a primary source)

- **Grok Bot:** editable To and Cc fields on the email draft card (docs say "Review the recipients" and Bcc is editable; nothing says To or Cc can be edited in place); editing the subject on the card; pasting or dropping an image into the draft card itself (paste is documented only for the chat composer); recipient chips or contact autocomplete on the card; inline images in a Bot draft; Send later or undo-send on draft cards (the Send menu's choices are named only as "such as Needs approval"); any WhatsApp, SMS or iMessage sending.
- **Grok Tasks:** I found no current official page for Grok Tasks or "Automations" on docs.grok.com. A third-party page (twitterapi.io) says Tasks were renamed Automations at grok.com/automations; not confirmed from xAI.
- **xAI ownership of Cursor:** reported by third parties (mindstudio.ai). The official pages only show Grok Bot downloads on Cursor's servers and Grok Bot docs linking Cursor's privacy policy.
- **ChatGPT:** what fields the email draft card shows or allows to edit (From, To, Cc, Bcc, subject, attachments); whether sending from chat works in the iOS app; scheduling or undo for AI-sent email.
- **Claude:** what the Gmail send approval card shows or lets you edit; whether "Draft emails" creates a real Gmail draft; scheduling or undo.
- **Gemini:** whether Android SMS/WhatsApp sending shows a confirm card or sends straight away; what the Gemini agent's approval screen lets you edit; whether the Gemini app's Gmail card supports Cc, Bcc, attachments or a From picker; Cc/Bcc collapsed behind a toggle on Gmail web (community posts only); Undo Send period on Gmail iOS.
- **Superhuman:** how To/Cc/Bcc rows look and whether Cc/Bcc are collapsed; recipient autocomplete UI; pasting inline images; a current Send Later help article.
- **Shortwave:** whether the assistant inserts its draft into the composer or shows a card; whether the built-in assistant (not Tasklet) can send or schedule and asks first; current undo-send settings.
- **Apple:** exact Undo Send options on Mac; a "Delete Draft" option on iPhone; pasting images into Mail compose.
