// MCP tool handlers. SSH tools call the ssh host functions directly: the
// host runs each operation asynchronously and holds this instance only for
// the call (the old `Defer` round trip through core is gone). Each tool then
// updates the host's status, records activity, and formats the agent-facing
// result. Registry tools (add/update/remove/list) are document-store
// operations. Full command output goes to the agent; only a capped preview
// is persisted to the activity log.
//
// Every handler receives the `Actor` (calling session + the agent's `reason`),
// stamped onto each activity entry so the dashboard can show who ran what, and
// why. Command/write tools require a reason; it is validated before anything
// touches a host.

import { getSetting, sshProbe, sshExec, sshReadFile, sshWriteFile } from "./host";
import {
  HostRecord,
  redact,
  keyNameMap,
  toConn,
  listHosts,
  getHost,
  deleteHost,
  resolveHost,
  saveHostFromInput,
  updateHostStatus,
  nowIso,
  buildRecord,
} from "./hosts";
import { Actor, logActivity, preview, diffPreview } from "./activity";
import { errMsg } from "./verdict";
import { utf8ToBase64, base64ToUtf8 } from "./b64";

/// Tools whose call must carry a non-empty `reason` (they run commands or
/// change remote files). Read/probe tools accept an optional one.
export const REASON_REQUIRED_TOOLS: Record<string, boolean> = {
  ssh_run: true,
  ssh_run_many: true,
  ssh_write_file: true,
  ssh_edit_file: true,
  ssh_read_file: false,
  ssh_probe: false,
};

function reqStr(v: unknown, name: string): string {
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error("`" + name + "` (non-empty string) is required");
  }
  return v;
}

function numOpt(v: unknown): number | undefined {
  return typeof v === "number" && isFinite(v) ? v : undefined;
}

/// Short summary for the activity log (never dump a whole command line).
function sm(s: string): string {
  return s.length > 200 ? s.slice(0, 200) + " …" : s;
}

/// Global default connect timeout from the plugin settings, if configured.
/// An operator who did not grant `settings` gets core's default instead of
/// a failing tool.
function defTimeout(): number | undefined {
  try {
    const v = getSetting("connect_timeout_secs");
    return typeof v === "number" ? v : undefined;
  } catch (_e) {
    return undefined;
  }
}

/// The connection fields the ssh host functions need, carrying the
/// per-plugin connect-timeout setting.
function connFields(rec: HostRecord): any {
  return toConn(rec, defTimeout());
}

/// Run one SSH host call. A failure (connect, auth, remote error, or a
/// denial because the operator's grant does not cover the host or the vault
/// key) comes back as `{error}` so the caller records it against the host.
function attempt(f: () => unknown): any {
  try {
    return f();
  } catch (e) {
    return { error: errMsg(e) };
  }
}

/// Record a failed op against a host (status + activity) in the finalize phase.
/// Callers decide whether to surface the error (single-host tools) or collect
/// it (ssh_run_many).
function recordFailure(id: string, label: string, tool: string, summary: string, error: string, actor: Actor): void {
  updateHostStatus(id, { ok: false, error });
  logActivity(
    {
      ts: nowIso() ?? null,
      host_id: id,
      host_label: label,
      tool,
      summary: sm(summary),
      ok: false,
      error,
    },
    actor,
  );
}

// ── registry tools (synchronous — pure document-store operations) ────────────

export function sshHostAdd(args: any, actor: Actor): any {
  const host = saveHostFromInput({ ...args, id: undefined });
  logActivity(
    {
      ts: nowIso() ?? null,
      host_id: host.id,
      host_label: host.label,
      tool: "ssh_host_add",
      summary: sm(`added ${host.label} (${host.username}@${host.hostname}:${host.port})`),
      ok: true,
    },
    actor,
  );
  return { host };
}

export function sshHostUpdate(args: any, _actor: Actor): any {
  const id = reqStr(args?.id, "id");
  if (!getHost(id)) throw new Error(`no host with id '${id}'`);
  return { host: saveHostFromInput({ ...args, id }, true) };
}

export function sshHostRemove(args: any, actor: Actor): any {
  const rec = resolveHost(args?.host);
  deleteHost(rec.id);
  logActivity(
    {
      ts: nowIso() ?? null,
      host_id: rec.id,
      host_label: rec.label,
      tool: "ssh_host_remove",
      summary: sm(`removed ${rec.label}`),
      ok: true,
    },
    actor,
  );
  return { removed: rec.id, label: rec.label };
}

export function sshHostList(args: any, _actor: Actor): any {
  let hosts = listHosts();
  const tag = typeof args?.tag === "string" ? args.tag.trim().toLowerCase() : "";
  if (tag) {
    hosts = hosts.filter((h) => (h.tags || []).some((x) => x.toLowerCase() === tag));
  }
  const names = keyNameMap(hosts);
  return { count: hosts.length, hosts: hosts.map((h) => redact(h, names)) };
}

// ── ssh_probe ───────────────────────────────────────────────────────

export function sshProbeTool(args: any, actor: Actor): any {
  const rec = resolveHost(args?.host);
  const res = attempt(() => sshProbe(connFields(rec)));
  return sshProbeFinalize(args, { id: rec.id, label: rec.label, hostname: rec.hostname, port: rec.port }, res, actor);
}

function sshProbeFinalize(_args: any, resume: any, res: any, actor: Actor): any {
  const summary = `probe ${resume.hostname}:${resume.port}`;
  if (res && res.error) {
    recordFailure(resume.id, resume.label, "ssh_probe", summary, String(res.error), actor);
    throw new Error(String(res.error));
  }
  updateHostStatus(resume.id, { ok: true, fingerprint: res.server_fingerprint, at: res.finished_at });
  logActivity(
    {
      ts: res.finished_at ?? null,
      host_id: resume.id,
      host_label: resume.label,
      tool: "ssh_probe",
      summary: sm(summary),
      ok: true,
      duration_ms: res.latency_ms,
    },
    actor,
  );
  return { host: resume.label, ok: true, server_fingerprint: res.server_fingerprint, latency_ms: res.latency_ms };
}

// ── ssh_run / ssh_run_many ──────────────────────────────────────────

/// Turn one `ssh_exec` result into activity + the ssh_run result body.
/// Throws on an error result (the caller maps that to a tool error, or
/// collects it for ssh_run_many).
function finalizeExec(tool: string, id: string, label: string, command: string, res: any, actor: Actor): any {
  if (res && res.error) {
    recordFailure(id, label, tool, command, String(res.error), actor);
    throw new Error(String(res.error));
  }
  updateHostStatus(id, { ok: true, fingerprint: res.server_fingerprint, at: res.finished_at });
  logActivity(
    {
      ts: res.finished_at ?? null,
      host_id: id,
      host_label: label,
      tool,
      summary: sm(command),
      ok: res.exit_code === 0 && !res.timed_out,
      exit_code: res.exit_code,
      duration_ms: res.duration_ms,
      stdout_preview: preview(res.stdout),
      stderr_preview: preview(res.stderr),
    },
    actor,
  );
  return {
    exit_code: res.exit_code,
    stdout: res.stdout,
    stderr: res.stderr,
    stdout_truncated: res.stdout_truncated,
    stderr_truncated: res.stderr_truncated,
    timed_out: res.timed_out,
    duration_ms: res.duration_ms,
  };
}

export function sshRun(args: any, actor: Actor): any {
  const rec = resolveHost(args?.host);
  const command = reqStr(args?.command, "command");
  const t = numOpt(args?.timeout_secs);
  const res = attempt(() => sshExec(connFields(rec), command, t));
  return sshRunFinalize(args, { id: rec.id, label: rec.label, command }, res, actor);
}

function sshRunFinalize(_args: any, resume: any, res: any, actor: Actor): any {
  const r = finalizeExec("ssh_run", resume.id, resume.label, resume.command, res, actor);
  return { host: resume.label, host_id: resume.id, ...r };
}

/// Resolve the target set for ssh_run_many: explicit hosts[], a tag, or all.
function resolveTargets(args: any): HostRecord[] {
  const out: HostRecord[] = [];
  const seen: Record<string, boolean> = {};
  const push = (r: HostRecord) => {
    if (!seen[r.id]) {
      seen[r.id] = true;
      out.push(r);
    }
  };
  if (args?.all === true) {
    listHosts().forEach(push);
  }
  if (Array.isArray(args?.hosts)) {
    for (const ref of args.hosts) push(resolveHost(ref));
  }
  const tag = typeof args?.tag === "string" ? args.tag.trim().toLowerCase() : "";
  if (tag) {
    listHosts()
      .filter((h) => (h.tags || []).some((x) => x.toLowerCase() === tag))
      .forEach(push);
  }
  if (out.length === 0) {
    throw new Error("no target hosts — pass `hosts` (array), `tag`, or `all: true`");
  }
  return out;
}

/// Time a plugin call may use before the 610 s deadline kills the instance,
/// minus a margin for the store writes after the last host.
export const RUN_MANY_BUDGET_MS = 600_000;
/// Worst case of one host when the caller gives no timeout: core's default
/// command timeout (30 s) and connect timeout (15 s).
const DEFAULT_CMD_SECS = 30;
const DEFAULT_CONNECT_SECS = 15;

/// Runs on one host after another: a plugin call is synchronous, so the old
/// parallel batch op is now a sequence. A failing host does not stop the
/// others. Each host's result is audited as soon as it is back, so a command
/// that ran is in the activity log even if a later host fails. A host whose
/// worst case (connect + command timeout) would cross the call's deadline is
/// not started: it comes back as skipped instead of the instance being
/// killed with every result lost.
export function sshRunMany(args: any, actor: Actor): any {
  const command = reqStr(args?.command, "command");
  const t = numOpt(args?.timeout_secs);
  const targets = resolveTargets(args);
  const started = Date.now();
  const results: any[] = [];
  for (const rec of targets) {
    const conn = connFields(rec);
    const connectSecs = typeof conn?.connect_timeout_secs === "number" ? conn.connect_timeout_secs : DEFAULT_CONNECT_SECS;
    const worstMs = (connectSecs + (t ?? DEFAULT_CMD_SECS)) * 1000;
    if (Date.now() - started + worstMs > RUN_MANY_BUDGET_MS) {
      results.push({
        host: rec.label,
        host_id: rec.id,
        ok: false,
        skipped: true,
        error: "skipped: not started because it could run past the call's 610 s limit — run the command again on the remaining hosts",
      });
      continue;
    }
    const res = attempt(() => sshExec(conn, command, t));
    try {
      const r = finalizeExec("ssh_run_many", rec.id, rec.label, command, res, actor);
      results.push({
        host: rec.label,
        host_id: rec.id,
        ok: r.exit_code === 0 && !r.timed_out,
        exit_code: r.exit_code,
        stdout: r.stdout,
        stderr: r.stderr,
        timed_out: r.timed_out,
      });
    } catch (e) {
      results.push({ host: rec.label, host_id: rec.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { count: results.length, ok_count: results.filter((r) => r.ok).length, results };
}

// ── ssh_read_file / ssh_write_file ────────────────────────────────────

export function sshReadFileTool(args: any, actor: Actor): any {
  const rec = resolveHost(args?.host);
  const path = reqStr(args?.path, "path");
  const res = attempt(() => sshReadFile(connFields(rec), path));
  return sshReadFileFinalize(args, { id: rec.id, label: rec.label, path }, res, actor);
}

function sshReadFileFinalize(_args: any, resume: any, res: any, actor: Actor): any {
  if (res && res.error) {
    recordFailure(resume.id, resume.label, "ssh_read_file", `read ${resume.path}`, String(res.error), actor);
    throw new Error(String(res.error));
  }
  updateHostStatus(resume.id, { ok: true, fingerprint: res.server_fingerprint, at: res.finished_at });
  logActivity(
    {
      ts: res.finished_at ?? null,
      host_id: resume.id,
      host_label: resume.label,
      tool: "ssh_read_file",
      summary: sm(`read ${resume.path}`),
      ok: true,
      bytes: res.size,
      stdout_preview: preview(base64ToUtf8(res.content_base64 ?? "")),
    },
    actor,
  );
  return {
    host: resume.label,
    path: resume.path,
    size: res.size,
    truncated: res.truncated,
    content: base64ToUtf8(res.content_base64),
    content_base64: res.content_base64,
  };
}

export function sshWriteFileTool(args: any, actor: Actor): any {
  const rec = resolveHost(args?.host);
  const path = reqStr(args?.path, "path");
  let b64: string;
  if (typeof args?.content_base64 === "string") {
    b64 = args.content_base64;
  } else if (typeof args?.content === "string") {
    b64 = utf8ToBase64(args.content);
  } else {
    throw new Error("provide `content` (text) or `content_base64` (binary)");
  }
  const res = attempt(() => sshWriteFile(connFields(rec), path, b64));
  // The written text (capped) shows as an all-added diff on the dashboard.
  const diff = typeof args?.content === "string" ? diffPreview("", args.content) : undefined;
  return sshWriteFileFinalize(args, { id: rec.id, label: rec.label, path, diff }, res, actor);
}

function sshWriteFileFinalize(_args: any, resume: any, res: any, actor: Actor): any {
  if (res && res.error) {
    recordFailure(resume.id, resume.label, "ssh_write_file", `write ${resume.path}`, String(res.error), actor);
    throw new Error(String(res.error));
  }
  updateHostStatus(resume.id, { ok: true, fingerprint: res.server_fingerprint, at: res.finished_at });
  logActivity(
    {
      ts: res.finished_at ?? null,
      host_id: resume.id,
      host_label: resume.label,
      tool: "ssh_write_file",
      summary: sm(`write ${resume.path}`),
      ok: true,
      bytes: res.bytes,
      diff_preview: resume.diff,
    },
    actor,
  );
  return { host: resume.label, path: resume.path, bytes: res.bytes };
}

// ── ssh_edit_file (read-modify-write) ────────────────────────────────────────

export function sshEditFileTool(args: any, actor: Actor): any {
  const rec = resolveHost(args?.host);
  const path = reqStr(args?.path, "path");
  const content = typeof args?.content === "string" ? args.content : undefined;
  const find = typeof args?.find === "string" ? args.find : undefined;
  const replace = typeof args?.replace === "string" ? args.replace : "";
  const expectCount = numOpt(args?.expect_count);
  if (content === undefined && !(typeof find === "string" && find !== "")) {
    throw new Error("provide `content` (full replacement) or `find` (+ optional `replace`)");
  }
  const conn = connFields(rec);

  // Read the current contents. A full-content edit may target a new file, so
  // a read error is tolerated when `content` is given.
  const read = attempt(() => sshReadFile(conn, path));
  let current = "";
  if (read && read.error) {
    if (content === undefined) {
      recordFailure(rec.id, rec.label, "ssh_edit_file", `edit ${path}`, String(read.error), actor);
      throw new Error(String(read.error));
    }
  } else {
    current = base64ToUtf8(read.content_base64);
  }

  let next: string;
  let replacements: number | undefined;
  if (content !== undefined) {
    next = content; // full replacement / create
  } else {
    const parts = current.split(find as string);
    replacements = parts.length - 1;
    if (replacements === 0) {
      throw new Error(`find string not found in ${path}`);
    }
    if (expectCount !== undefined && expectCount !== replacements) {
      throw new Error(`expected ${expectCount} replacement(s) but found ${replacements}`);
    }
    next = parts.join(replace);
  }
  const diff = diffPreview(current, next);

  const res = attempt(() => sshWriteFile(conn, path, utf8ToBase64(next)));
  if (res && res.error) {
    recordFailure(rec.id, rec.label, "ssh_edit_file", `edit ${path}`, String(res.error), actor);
    throw new Error(String(res.error));
  }
  updateHostStatus(rec.id, { ok: true, fingerprint: res.server_fingerprint, at: res.finished_at });
  logActivity(
    {
      ts: res.finished_at ?? null,
      host_id: rec.id,
      host_label: rec.label,
      tool: "ssh_edit_file",
      summary: sm(`edit ${path}`),
      ok: true,
      bytes: res.bytes,
      diff_preview: diff,
    },
    actor,
  );
  const out: any = { host: rec.label, path, bytes: res.bytes };
  if (replacements !== undefined) out.replacements = replacements;
  return out;
}

// ── dashboard connectivity test ─────────────────────────────────────────────
//
// The dashboard's per-host "Test" button. It only connects + authenticates (no
// command, nothing user-supplied reaches the host) — the page deliberately has
// no way to run commands; that is the agents' job, under an audited reason.
// Plain request/response, synchronous like every other call.

export function probeSync(args: any, actor: Actor): any {
  const rec = resolveHost(args?.host);
  const conn = toConn(rec, defTimeout());
  const summary = `probe ${rec.hostname}:${rec.port}`;
  try {
    const r = sshProbe(conn);
    updateHostStatus(rec.id, { ok: true, fingerprint: r.server_fingerprint, at: r.finished_at });
    logActivity(
      {
        ts: r.finished_at ?? null,
        host_id: rec.id,
        host_label: rec.label,
        tool: "ssh_probe",
        summary: sm(summary),
        ok: true,
        duration_ms: r.latency_ms,
      },
      actor,
    );
    return { host: rec.label, ok: true, server_fingerprint: r.server_fingerprint, latency_ms: r.latency_ms };
  } catch (e) {
    recordFailure(rec.id, rec.label, "ssh_probe", summary, e instanceof Error ? e.message : String(e), actor);
    throw e;
  }
}

/// The add/edit form's "Test connection": probe the connection the form
/// describes WITHOUT saving it (an edit's omitted credential falls back to the
/// stored one). Connect + authenticate only; no status or activity is written.
export function probeDraft(input: any): any {
  const id = typeof input?.id === "string" && input.id ? input.id : null;
  const existing = id ? getHost(id) : null;
  const rec = buildRecord(input, existing, () => "draft");
  const r = sshProbe(toConn(rec, defTimeout()));
  return { ok: true, server_fingerprint: r.server_fingerprint, latency_ms: r.latency_ms };
}