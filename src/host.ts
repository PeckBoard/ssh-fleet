// The Peckboard host functions this plugin calls, on the component SDK.
// `hostCall` throws `HostError` on a capability denial (`denied: …`), a
// failed operation, or an `{"error": …}` reply. SSH operations are plain
// host calls: the host runs them asynchronously and this instance is held
// only for the call (the old `Defer` round trip is gone).

import { hostCall } from "peckboard-plugin-sdk";

export { hostCall };

// ── Settings ────────────────────────────────────────────────────────────────

export function getSetting(key: string): any {
  const result = hostCall("get_plugin_setting", { key });
  return result?.value ?? null;
}

// ── Plugin document store (capability `store`) ──────────────────────────────

export function storePut(collection: string, key: string, data: unknown): void {
  hostCall("store_put", { collection, key, data });
}

export function storeGet(collection: string, key: string): any {
  const result = hostCall("store_get", { collection, key });
  return result?.value ?? null;
}

export function storeList(collection: string): Array<{ key: string; value: any }> {
  const result = hostCall("store_list", { collection });
  return result?.items ?? [];
}

export function storeDelete(collection: string, key: string): void {
  hostCall("store_delete", { collection, key });
}

/// Atomic put-if-absent: `true` when this call wrote the key. With
/// `ttlSecs > 0` an existing row older than that is taken over (a lease).
export function storePutIfAbsent(collection: string, key: string, data: unknown, ttlSecs = 0): boolean {
  const result = hostCall("store_put_if_absent", { collection, key, data, ttl_secs: ttlSecs });
  return result?.acquired === true;
}

// ── SSH (capability `ssh`) ──────────────────────────────────────────────────

/// Credentials passed to the ssh host functions: an inline password, inline
/// private-key text, or a REFERENCE to a key in core's SSH key vault. The
/// `key_id` form carries no key material at all — core resolves it (and
/// requires the `ssh-keys` capability to do so).
export type SshAuth = { password: string } | { private_key: string; passphrase?: string } | { key_id: string };

/// The connection-shaped fields every ssh host function needs.
export interface SshConn {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  known_host?: string;
  connect_timeout_secs?: number;
}

export interface SshExecResult {
  ok: boolean;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  timed_out: boolean;
  server_fingerprint: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
}

export interface SshProbeResult {
  ok: boolean;
  server_fingerprint: string;
  latency_ms: number;
  finished_at: string;
}

export interface SshReadResult {
  ok: boolean;
  content_base64: string;
  size: number;
  truncated: boolean;
  server_fingerprint: string;
  finished_at: string;
}

export interface SshWriteResult {
  ok: boolean;
  bytes: number;
  server_fingerprint: string;
  finished_at: string;
}

/// Connect + authenticate, returning the server-key fingerprint (for pinning)
/// and round-trip latency.
export function sshProbe(conn: SshConn): SshProbeResult {
  return hostCall("ssh_probe", conn);
}

/// Run a command on the host; captures stdout/stderr (1 MiB/stream) + exit code.
export function sshExec(conn: SshConn, command: string, timeoutSecs?: number): SshExecResult {
  const input: Record<string, unknown> = { ...conn, command };
  if (typeof timeoutSecs === "number") {
    input.timeout_secs = timeoutSecs;
  }
  return hostCall("ssh_exec", input) as SshExecResult;
}

/// Read a remote file over SFTP; returns base64 content (1 MiB cap).
export function sshReadFile(conn: SshConn, path: string): SshReadResult {
  return hostCall("ssh_read_file", { ...conn, path });
}

/// Write bytes (base64) to a remote file over SFTP (create/truncate).
export function sshWriteFile(conn: SshConn, path: string, contentBase64: string): SshWriteResult {
  return hostCall("ssh_write_file", { ...conn, path, content_base64: contentBase64 });
}

// ── SSH key vault (capability `ssh-keys`) ───────────────────────────────────

/// Metadata about one vault key. Core NEVER hands the plugin the private key,
/// its ciphertext/nonce, or the passphrase — only this view.
export interface SshKeyInfo {
  id: string;
  name: string;
  key_type: string;
  fingerprint: string;
  has_passphrase: boolean;
  created_at: string;
}

/// List the keys held in core's SSH key vault (metadata only).
export function sshKeyList(): SshKeyInfo[] {
  const result = hostCall("ssh_key_list", {});
  return result?.keys ?? [];
}
