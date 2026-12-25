import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import {
  NukoBotRun,
  NukoPeerRun,
  NukoPeerSecretRun,
  nukoBotRunHandler,
  nukoPeerRunHandler,
  nukoPeerSecretRunHandler,
} from "./linkedCommandTool.ts";
import {
  NukoBotApproval,
  nukoBotApprovalHandler,
  NukoPeerWorkerApproval,
  nukoPeerWorkerApprovalHandler,
} from "./botApprovalTool.ts";
import {
  NukoBotAsk,
  NukoBotQuestionAnswer,
  NukoBotQuestionClose,
  nukoBotAskHandler,
  nukoBotQuestionAnswerHandler,
  nukoBotQuestionCloseHandler,
} from "./botChat/askTool.ts";
import { NukoPeerSharedAsk, nukoPeerSharedAskHandler } from "./botChat/sharedAskPeer.ts";
import { NukoPeerUserActivity, nukoPeerUserActivityHandler } from "./alreadyHandled/peerTool.ts";
import { NukoBotAlreadyHandled, nukoBotAlreadyHandledHandler } from "./alreadyHandled/tool.ts";
import {
  NukoBotList,
  NukoBotMessage,
  nukoBotListHandler,
  nukoBotMessageHandler,
} from "./botMessage.ts";
import { NukoPeerBotRelay, nukoPeerBotRelayHandler } from "./botRelay.ts";
import {
  NukoBotGroupMessage,
  NukoPeerGroupCasCommit,
  NukoPeerGroupDeliver,
  nukoBotGroupMessageHandler,
  nukoPeerGroupCasCommitHandler,
  nukoPeerGroupDeliverHandler,
} from "./botGroupMessage.ts";
import { NukoBotCreate, nukoBotCreateHandler } from "./botCreateTool.ts";
import { NukoBotFileWrite, nukoBotFileWriteHandler } from "./fileWrite/tool.ts";
import { NukoBotGoalsUpdate, nukoBotGoalsUpdateHandler } from "./botGoalsTool.ts";
import { NukoBotFileRead, nukoBotFileReadHandler } from "./fileRead/tool.ts";
import {
  NukoBotMcpCall,
  NukoBotMcpList,
  nukoBotMcpCallHandler,
  nukoBotMcpListHandler,
} from "./machineMcp/tool.ts";
import { NukoBotInstructions, nukoBotInstructionsHandler } from "./botInstructionsTool.ts";
import {
  NukoBotProjectLookup,
  NukoBotProjectsUpdate,
  nukoBotProjectLookupHandler,
  nukoBotProjectsUpdateHandler,
} from "./botProjectsTool.ts";
import { NukoBotSkill, nukoBotSkillHandler } from "./botTools/skillTool.ts";
import { NukoBotToolsUpdate, nukoBotToolsUpdateHandler } from "./botTools/tool.ts";
import { NukoBotNotificationsTool, nukoBotNotificationsHandler } from "./notifications/tools.ts";
import { NukoBotPromises, nukoBotPromisesHandler } from "./promises/tool.ts";
import {
  NukoBotMergeCheck,
  NukoBotMergeRecheck,
  NukoBotOpenPullRequests,
  nukoBotMergeCheckHandler,
  nukoBotMergeRecheckHandler,
  nukoBotOpenPullRequestsHandler,
} from "./pullRequests/tools.ts";
import { NukoBotVoice, nukoBotVoiceHandler } from "./voice/tool.ts";
import {
  NukoBotOpenWorkClose,
  NukoBotOrderName,
  NukoBotOpenWorkReported,
  NukoBotOpenWorkTaskClaim,
  NukoBotOpenWorkTaskClaimUpdate,
  NukoBotOpenWorkTaskCreate,
  NukoBotOpenWorkTaskManage,
  nukoBotOpenWorkCloseHandler,
  nukoBotOrderNameHandler,
  nukoBotOpenWorkReportedHandler,
  nukoBotOpenWorkTaskClaimHandler,
  nukoBotOpenWorkTaskClaimUpdateHandler,
  nukoBotOpenWorkTaskCreateHandler,
  nukoBotOpenWorkTaskManageHandler,
} from "./openWork/tool.ts";

import {
  NukoPeerBoxAttach,
  NukoPeerBoxChild,
  NukoPeerBoxRequests,
  nukoPeerBoxAttachHandler,
  nukoPeerBoxChildHandler,
  nukoPeerBoxRequestsHandler,
} from "./boxes/peer.ts";
import { NukoBoxSwitch, nukoBoxSwitchHandler } from "./boxes/switchTool.ts";
import {
  NukoBotWorkerMove,
  NukoPeerWorkerMove,
  nukoBotWorkerMoveHandler,
  nukoPeerWorkerMoveHandler,
} from "./workerMove/tool.ts";

/** Nuko's tools in upstream's Bot toolkit. Most are listed to Bots only; each says who sees it. */
export const NukoBotTools = [
  NukoBotCreate,
  NukoBotRun,
  NukoPeerRun,
  NukoPeerSecretRun,
  NukoBotApproval,
  NukoPeerWorkerApproval,
  NukoBotProjectsUpdate,
  NukoBotProjectLookup,
  NukoBotToolsUpdate,
  NukoBotSkill,
  NukoBotGoalsUpdate,
  NukoBotNotificationsTool,
  NukoBotInstructions,
  NukoBotOpenWorkClose,
  NukoBotOrderName,
  NukoBotOpenWorkReported,
  NukoBotOpenWorkTaskCreate,
  NukoBotOpenWorkTaskClaim,
  NukoBotOpenWorkTaskClaimUpdate,
  NukoBotOpenWorkTaskManage,
  NukoBotFileRead,
  NukoBotFileWrite,
  NukoBotMcpList,
  NukoBotMcpCall,
  NukoBotWorkerMove,
  NukoPeerWorkerMove,
  NukoBotMergeCheck,
  NukoBotMergeRecheck,
  NukoBotOpenPullRequests,
  NukoBotPromises,
  NukoBotVoice,
  NukoBotAsk,
  NukoPeerSharedAsk,
  NukoPeerUserActivity,
  NukoBotAlreadyHandled,
  NukoBotQuestionAnswer,
  NukoBotQuestionClose,
  NukoBotList,
  NukoBotMessage,
  NukoPeerBotRelay,
  NukoBotGroupMessage,
  NukoPeerGroupDeliver,
  NukoPeerGroupCasCommit,
  NukoBoxSwitch,
  NukoPeerBoxRequests,
  NukoPeerBoxAttach,
  NukoPeerBoxChild,
] as const;

export const nukoBotHandlers = {
  t3_bot_run: McpToolAccess.actsAsCaller(nukoBotRunHandler),
  t3_bot_linked_run: McpToolAccess.writes(nukoPeerRunHandler, { linkedCallers: "allowed" }),
  t3_bot_linked_secret_run: McpToolAccess.writes(nukoPeerSecretRunHandler, {
    linkedCallers: "allowed",
  }),
  t3_bot_create: nukoBotCreateHandler,
  t3_bot_approval: nukoBotApprovalHandler,
  t3_bot_linked_worker_approval: nukoPeerWorkerApprovalHandler,
  t3_bot_linked_shared_ask: nukoPeerSharedAskHandler,
  t3_bot_linked_user_activity: nukoPeerUserActivityHandler,
  t3_bot_already_handled: nukoBotAlreadyHandledHandler,
  t3_bot_projects_update: nukoBotProjectsUpdateHandler,
  t3_bot_project_lookup: nukoBotProjectLookupHandler,
  t3_bot_tools_update: nukoBotToolsUpdateHandler,
  t3_bot_skill: nukoBotSkillHandler,
  t3_bot_goals_update: nukoBotGoalsUpdateHandler,
  t3_bot_notifications: nukoBotNotificationsHandler,
  t3_bot_instructions: nukoBotInstructionsHandler,
  t3_bot_open_work_close: nukoBotOpenWorkCloseHandler,
  t3_bot_order_name: nukoBotOrderNameHandler,
  t3_bot_open_work_reported: nukoBotOpenWorkReportedHandler,
  t3_bot_open_work_task_create: nukoBotOpenWorkTaskCreateHandler,
  t3_bot_open_work_task_claim: nukoBotOpenWorkTaskClaimHandler,
  t3_bot_open_work_task_claim_update: nukoBotOpenWorkTaskClaimUpdateHandler,
  t3_bot_open_work_task_manage: nukoBotOpenWorkTaskManageHandler,
  t3_bot_file_read: nukoBotFileReadHandler,
  t3_bot_file_write: nukoBotFileWriteHandler,
  t3_bot_mcp_list: nukoBotMcpListHandler,
  t3_bot_mcp_call: nukoBotMcpCallHandler,
  t3_bot_worker_move: nukoBotWorkerMoveHandler,
  t3_peer_worker_move: nukoPeerWorkerMoveHandler,
  t3_bot_merge_check: nukoBotMergeCheckHandler,
  t3_bot_merge_recheck: nukoBotMergeRecheckHandler,
  t3_bot_open_prs: nukoBotOpenPullRequestsHandler,
  t3_bot_promises: nukoBotPromisesHandler,
  t3_bot_voice: nukoBotVoiceHandler,
  t3_bot_ask: nukoBotAskHandler,
  t3_bot_question_answer: nukoBotQuestionAnswerHandler,
  t3_bot_question_close: nukoBotQuestionCloseHandler,
  t3_bot_list: nukoBotListHandler,
  t3_bot_message: nukoBotMessageHandler,
  t3_peer_bot_relay: nukoPeerBotRelayHandler,
  t3_bot_group_message: nukoBotGroupMessageHandler,
  t3_peer_group_deliver: nukoPeerGroupDeliverHandler,
  t3_peer_group_cas_commit: nukoPeerGroupCasCommitHandler,
  t3_box_switch: nukoBoxSwitchHandler,
  t3_peer_box_requests: nukoPeerBoxRequestsHandler,
  t3_peer_box_attach: nukoPeerBoxAttachHandler,
  t3_peer_box_child: nukoPeerBoxChildHandler,
};
