import { NukoBotApproval, nukoBotApprovalHandler } from "./botApprovalTool.ts";
import { NukoBotCreate, nukoBotCreateHandler } from "./botCreateTool.ts";
import {
  NukoBotProjectLookup,
  NukoBotProjectsUpdate,
  nukoBotProjectLookupHandler,
  nukoBotProjectsUpdateHandler,
} from "./botProjectsTool.ts";

/** Nuko's tools in upstream's Bot toolkit, listed to Bots only. */
export const NukoBotTools = [
  NukoBotCreate,
  NukoBotApproval,
  NukoBotProjectsUpdate,
  NukoBotProjectLookup,
] as const;

export const nukoBotHandlers = {
  t3_bot_create: nukoBotCreateHandler,
  t3_bot_approval: nukoBotApprovalHandler,
  t3_bot_projects_update: nukoBotProjectsUpdateHandler,
  t3_bot_project_lookup: nukoBotProjectLookupHandler,
};
