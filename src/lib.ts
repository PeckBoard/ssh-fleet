// Hook + tool dispatch: routes each call to its handler. The component entry
// point lives in `index.ts`.
//
// SSH tools call the ssh host functions directly: the host runs each SSH
// operation asynchronously and holds this instance only for the call, and
// the manifest's `concurrency` lets other calls (the dashboard, terminal
// resolution, other agents) run on further instances meanwhile. The old
// `Defer` round trip (phase 1 → core op → finalizer) is gone.

import { skip, allow, cancel, errMsg } from "./verdict";
import { serveHttp, serveAuthed } from "./http";
import { terminalHosts, resolveTerminalHost } from "./terminals";
import { Actor, actorFrom, checkReason } from "./activity";
import {
  sshHostAdd,
  sshHostUpdate,
  sshHostRemove,
  sshHostList,
  sshProbeTool,
  sshRun,
  sshRunMany,
  sshReadFileTool,
  sshWriteFileTool,
  sshEditFileTool,
  REASON_REQUIRED_TOOLS,
} from "./tools";

const TOOLS: Record<string, (args: any, actor: Actor) => any> = {
  ssh_host_add: sshHostAdd,
  ssh_host_update: sshHostUpdate,
  ssh_host_remove: sshHostRemove,
  ssh_host_list: sshHostList,
  ssh_probe: sshProbeTool,
  ssh_run: sshRun,
  ssh_run_many: sshRunMany,
  ssh_read_file: sshReadFileTool,
  ssh_write_file: sshWriteFileTool,
  ssh_edit_file: sshEditFileTool,
};

/// The tool names this plugin answers (the manifest test keeps
/// `manifest.json` in step with this list).
export const TOOL_NAMES = Object.keys(TOOLS);

export function dispatch(hook: string, payload: any): string {
  switch (hook) {
    case "mcp.tool.invoke":
      return handleInvoke(payload);
    case "http.request.before":
      return serveHttp(payload);
    case "http.request.authed":
      return serveAuthed(payload);
    // Core's interactive terminals ask us for hosts / a host's connection.
    case "terminal.hosts.list":
      return allow(terminalHosts());
    case "terminal.host.resolve":
      try {
        return allow(resolveTerminalHost(payload));
      } catch (e) {
        return cancel(errMsg(e));
      }
    default:
      return skip();
  }
}

function handleInvoke(payload: any): string {
  if (payload === null || payload === undefined || typeof payload !== "object") {
    return cancel("malformed invoke payload: not an object");
  }
  const tool: string = typeof payload.tool === "string" ? payload.tool : "";
  const args = payload.arguments ?? {};
  const fn = TOOLS[tool];
  if (!fn) {
    return cancel(`ssh-fleet does not provide tool '${tool}'`);
  }
  try {
    // Validate the reason before touching any host.
    const actor = actorFrom(payload, checkReason(args.reason, REASON_REQUIRED_TOOLS[tool] === true));
    return allow(fn(args, actor));
  } catch (e) {
    // A handler error is a normal tool result (the agent sees the message),
    // not a plugin cancel.
    return allow({ error: errMsg(e) });
  }
}
