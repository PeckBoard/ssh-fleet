import { describe, it, expect, beforeEach, vi } from "vitest";
import { setHostFunctionsForTesting } from "peckboard-plugin-sdk";
import { dispatch } from "../src/lib";
import { handle } from "../src/index";
import { serveAuthed } from "../src/http";

// ── Fake host ────────────────────────────────────────────────────────────────
//
// The real dispatch runs against fake host functions (the SDK's test hook):
// an in-memory store with an atomic put-if-absent, settings, and SSH
// functions the test scripts. A function listed in `deny` throws the way the
// host's capability guard does (`denied: …`).

type Store = Record<string, Record<string, any>>;

interface SshFakes {
  exec?: (input: any) => any;
  probe?: (input: any) => any;
  read?: (input: any) => any;
  write?: (input: any) => any;
  keys?: () => any[];
}

interface Fake {
  store: Store;
  calls: Array<[string, any]>;
  callsTo(name: string): any[];
}

function installHost(store: Store, opts: { settings?: Record<string, any>; ssh?: SshFakes; deny?: Record<string, string> } = {}): Fake {
  const settings = opts.settings ?? {};
  const ssh = opts.ssh ?? {};
  const deny = opts.deny ?? {};
  const calls: Array<[string, any]> = [];
  const fn =
    (name: string, f: (input: any) => any) =>
    (raw: string): string => {
      const input = JSON.parse(raw);
      calls.push([name, input]);
      if (deny[name]) throw `denied: ${deny[name]}`;
      return JSON.stringify(f(input));
    };
  const sshFn = (name: string, f?: (input: any) => any) =>
    fn(name, (input) => {
      if (!f) throw `no ${name} fake`;
      return f(input);
    });
  setHostFunctionsForTesting({
    get_plugin_setting: fn("get_plugin_setting", ({ key }) => ({ value: settings[key] ?? null })),
    store_get: fn("store_get", ({ collection, key }) => ({ value: store[collection]?.[key] ?? null })),
    store_put: fn("store_put", ({ collection, key, data }) => {
      (store[collection] ||= {})[key] = data;
      return { ok: true };
    }),
    store_put_if_absent: fn("store_put_if_absent", ({ collection, key, data }) => {
      if (store[collection] && key in store[collection]) return { acquired: false };
      (store[collection] ||= {})[key] = data;
      return { acquired: true };
    }),
    store_list: fn("store_list", ({ collection }) => ({
      items: Object.entries(store[collection] ?? {}).map(([key, value]) => ({ key, value })),
    })),
    store_delete: fn("store_delete", ({ collection, key }) => {
      if (store[collection]) delete store[collection][key];
      return { ok: true };
    }),
    ssh_exec: sshFn("ssh_exec", ssh.exec),
    ssh_probe: sshFn("ssh_probe", ssh.probe),
    ssh_read_file: sshFn("ssh_read_file", ssh.read),
    ssh_write_file: sshFn("ssh_write_file", ssh.write),
    ssh_key_list: fn("ssh_key_list", () => ({ keys: ssh.keys ? ssh.keys() : [] })),
  });
  return { store, calls, callsTo: (name) => calls.filter(([n]) => n === name).map(([, i]) => i) };
}

const pwHost = (id: string, label: string, host: string, secret: string) => ({
  id,
  label,
  hostname: host,
  port: 22,
  username: "root",
  auth_kind: "password",
  password: secret,
  last_status: "unknown",
});

const execOk = (stdout: string, extra: any = {}) => ({
  ok: true,
  exit_code: 0,
  stdout,
  stderr: "",
  stdout_truncated: false,
  stderr_truncated: false,
  timed_out: false,
  server_fingerprint: "SHA256:aaa",
  started_at: "2026-12-13T00:00:00Z",
  finished_at: "2026-12-13T00:00:01Z",
  duration_ms: 12,
  ...extra,
});

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

const invoke = (payload: any) => JSON.parse(dispatch("mcp.tool.invoke", payload));
const activity = (f: Fake) => Object.values(f.store.activity ?? {}) as any[];

// ── Entry point ──────────────────────────────────────────────────────────────

describe("component entry", () => {
  it("handle parses the payload string and returns the verdict JSON", () => {
    installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "s") } });
    const v = JSON.parse(handle("mcp.tool.invoke", JSON.stringify({ tool: "ssh_host_list", arguments: {} })));
    expect(v.verdict).toBe("allow");
    expect(v.payload.count).toBe(1);
    expect(JSON.parse(handle("schedule.fire", ""))).toEqual({ verdict: "skip" });
  });
});

// ── ssh_run ──────────────────────────────────────────────────────────────────

describe("ssh_run calls ssh_exec directly", () => {
  let f: Fake;
  beforeEach(() => {
    f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "s3cret") } },
      { settings: { connect_timeout_secs: 7 }, ssh: { exec: () => execOk("up 3 days") } },
    );
  });

  it("sends the connection, command and timeout; returns output; records status and activity", () => {
    const v = invoke({
      tool: "ssh_run",
      arguments: { host: "web1", command: "uptime", timeout_secs: 5, reason: "check load" },
    });
    expect(v.verdict).toBe("allow");
    expect(f.callsTo("ssh_exec")).toEqual([
      {
        host: "10.0.0.1",
        port: 22,
        username: "root",
        auth: { password: "s3cret" },
        connect_timeout_secs: 7,
        command: "uptime",
        timeout_secs: 5,
      },
    ]);
    expect(v.payload).toMatchObject({ host: "web1", host_id: "h1", exit_code: 0, stdout: "up 3 days", timed_out: false });
    expect(f.store.hosts.h1.last_status).toBe("ok");
    expect(f.store.hosts.h1.last_fingerprint).toBe("SHA256:aaa");
    const [entry] = activity(f);
    expect(entry).toMatchObject({ id: 1, tool: "ssh_run", host_id: "h1", ok: true, exit_code: 0, stdout_preview: "up 3 days" });
    // Every lease taken was given back.
    expect(Object.keys(f.store.locks ?? {})).toEqual([]);
  });

  it("a failed operation is a tool error and marks the host", () => {
    f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "s") } },
      {
        ssh: {
          exec: () => {
            throw "connect failed: timed out";
          },
        },
      },
    );
    const v = invoke({ tool: "ssh_run", arguments: { host: "web1", command: "boom", reason: "r" } });
    expect(v.verdict).toBe("allow");
    expect(v.payload.error).toContain("connect failed");
    expect(f.store.hosts.h1.last_status).toBe("error");
    expect(f.store.hosts.h1.last_error).toContain("connect failed");
    expect(activity(f)[0]).toMatchObject({ ok: false, error: "connect failed: timed out" });
  });

  it("a host outside the operator's grant is DENIED, reported and recorded", () => {
    f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "s") } },
      { deny: { ssh_exec: "ssh host '10.0.0.1:22' is outside the granted host patterns" } },
    );
    const v = invoke({ tool: "ssh_run", arguments: { host: "web1", command: "uptime", reason: "r" } });
    expect(v.payload.error).toMatch(/^denied: ssh host '10\.0\.0\.1:22' is outside the granted host patterns/);
    expect(f.store.hosts.h1.last_status).toBe("error");
    expect(activity(f)[0]).toMatchObject({ tool: "ssh_run", ok: false });
  });

  it("works without the `settings` grant (core's connect timeout applies)", () => {
    f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "s") } },
      { ssh: { exec: () => execOk("ok") }, deny: { get_plugin_setting: "capability 'settings' is not granted" } },
    );
    const v = invoke({ tool: "ssh_run", arguments: { host: "web1", command: "true", reason: "r" } });
    expect(v.payload.exit_code).toBe(0);
    expect(f.callsTo("ssh_exec")[0].connect_timeout_secs).toBeUndefined();
  });

  it("a vault-key host sends only the key id", () => {
    f = installHost(
      {
        hosts: {
          h1: { id: "h1", label: "k", hostname: "k.example", port: 2222, username: "u", auth_kind: "key_ref", key_id: "key-1" },
        },
      },
      { ssh: { exec: () => execOk("") } },
    );
    invoke({ tool: "ssh_run", arguments: { host: "k", command: "id", reason: "r" } });
    expect(f.callsTo("ssh_exec")[0]).toMatchObject({ host: "k.example", port: 2222, auth: { key_id: "key-1" } });
  });
});

// ── ssh_run_many ─────────────────────────────────────────────────────────────

describe("ssh_run_many", () => {
  it("runs every target in order and collects a failure without stopping", () => {
    const f = installHost(
      {
        hosts: {
          h1: pwHost("h1", "web1", "10.0.0.1", "a"),
          h2: pwHost("h2", "web2", "10.0.0.2", "b"),
          h3: pwHost("h3", "web3", "10.0.0.3", "c"),
        },
      },
      {
        ssh: {
          exec: (i) => {
            if (i.host === "10.0.0.2") throw "auth failed";
            return execOk(i.host);
          },
        },
      },
    );
    const v = invoke({ tool: "ssh_run_many", arguments: { all: true, command: "hostname", reason: "inventory" } });
    expect(f.callsTo("ssh_exec").map((i) => i.host)).toEqual(["10.0.0.1", "10.0.0.2", "10.0.0.3"]);
    expect(v.payload.count).toBe(3);
    expect(v.payload.ok_count).toBe(2);
    expect(v.payload.results[0]).toMatchObject({ host: "web1", ok: true, stdout: "10.0.0.1" });
    expect(v.payload.results[1]).toMatchObject({ host: "web2", ok: false, error: "auth failed" });
    expect(v.payload.results[2]).toMatchObject({ host: "web3", ok: true });
    expect(activity(f).map((a) => a.id).sort()).toEqual([1, 2, 3]);
  });
  it("does not start a host that could run past the call's deadline, and audits the ones that ran", () => {
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const f = installHost(
        {
          hosts: {
            h1: pwHost("h1", "web1", "10.0.0.1", "a"),
            h2: pwHost("h2", "web2", "10.0.0.2", "b"),
            h3: pwHost("h3", "web3", "10.0.0.3", "c"),
          },
        },
        {
          ssh: {
            exec: (i) => {
              clock += 290_000;
              return execOk(i.host);
            },
          },
        },
      );
      // worst case per host: 15 s connect + 280 s command = 295 s
      const v = invoke({ tool: "ssh_run_many", arguments: { all: true, command: "sleep 280", reason: "r", timeout_secs: 280 } });
      expect(f.callsTo("ssh_exec").map((i) => i.host)).toEqual(["10.0.0.1", "10.0.0.2"]);
      expect(v.payload.count).toBe(3);
      expect(v.payload.ok_count).toBe(2);
      expect(v.payload.results[2]).toMatchObject({ host: "web3", ok: false, skipped: true });
      expect(v.payload.results[2].error).toMatch(/610 s/);
      expect(activity(f)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });
});

// ── files ────────────────────────────────────────────────────────────────────

describe("file tools", () => {
  it("ssh_read_file returns text and base64", () => {
    const f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } },
      { ssh: { read: () => ({ ok: true, content_base64: b64("hello"), size: 5, truncated: false, server_fingerprint: "x", finished_at: "t" }) } },
    );
    const v = invoke({ tool: "ssh_read_file", arguments: { host: "web1", path: "/etc/motd" } });
    expect(f.callsTo("ssh_read_file")[0]).toMatchObject({ host: "10.0.0.1", path: "/etc/motd" });
    expect(v.payload).toMatchObject({ host: "web1", path: "/etc/motd", size: 5, content: "hello" });
  });

  it("ssh_write_file sends base64 and logs an all-added diff", () => {
    const f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } },
      { ssh: { write: (i) => ({ ok: true, bytes: unb64(i.content_base64).length, server_fingerprint: "x", finished_at: "t" }) } },
    );
    const v = invoke({ tool: "ssh_write_file", arguments: { host: "web1", path: "/tmp/x", content: "a\nb", reason: "r" } });
    expect(unb64(f.callsTo("ssh_write_file")[0].content_base64)).toBe("a\nb");
    expect(v.payload).toEqual({ host: "web1", path: "/tmp/x", bytes: 3 });
    expect(activity(f)[0].diff_preview).toBe("+ a\n+ b");
  });

  it("ssh_edit_file reads, replaces and writes back", () => {
    const f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } },
      {
        ssh: {
          read: () => ({ ok: true, content_base64: b64("hello old world"), size: 15, truncated: false, server_fingerprint: "x", finished_at: "t" }),
          write: () => ({ ok: true, bytes: 15, server_fingerprint: "x", finished_at: "t" }),
        },
      },
    );
    const v = invoke({
      tool: "ssh_edit_file",
      arguments: { host: "web1", path: "/etc/motd", find: "old", replace: "new", reason: "refresh banner" },
    });
    expect(unb64(f.callsTo("ssh_write_file")[0].content_base64)).toBe("hello new world");
    expect(v.payload).toMatchObject({ host: "web1", path: "/etc/motd", bytes: 15, replacements: 1 });
    expect(activity(f)[0].diff_preview).toBe("- hello old world\n+ hello new world");
  });

  it("ssh_edit_file with full content creates a file the read could not find", () => {
    const f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } },
      {
        ssh: {
          read: () => {
            throw "no such file";
          },
          write: () => ({ ok: true, bytes: 3, server_fingerprint: "x", finished_at: "t" }),
        },
      },
    );
    const v = invoke({ tool: "ssh_edit_file", arguments: { host: "web1", path: "/tmp/n", content: "new", reason: "r" } });
    expect(v.payload).toMatchObject({ bytes: 3 });
    expect(f.callsTo("ssh_write_file")).toHaveLength(1);
  });

  it("ssh_edit_file refuses before connecting when neither content nor find is given", () => {
    const f = installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } });
    const v = invoke({ tool: "ssh_edit_file", arguments: { host: "web1", path: "/tmp/n", reason: "r" } });
    expect(v.payload.error).toMatch(/provide `content`/);
    expect(f.callsTo("ssh_read_file")).toHaveLength(0);
  });

  it("ssh_edit_file: an expect_count mismatch writes nothing", () => {
    const f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } },
      { ssh: { read: () => ({ ok: true, content_base64: b64("a a"), size: 3, truncated: false, server_fingerprint: "x", finished_at: "t" }) } },
    );
    const v = invoke({ tool: "ssh_edit_file", arguments: { host: "web1", path: "/x", find: "a", expect_count: 1, reason: "r" } });
    expect(v.payload.error).toContain("expected 1 replacement(s) but found 2");
    expect(f.callsTo("ssh_write_file")).toHaveLength(0);
  });
});

// ── Required reason + session attribution ───────────────────────────────────

describe("reason is required on command/write tools", () => {
  const calls: Array<[string, any]> = [
    ["ssh_run", { host: "web1", command: "uptime" }],
    ["ssh_run_many", { all: true, command: "uptime" }],
    ["ssh_write_file", { host: "web1", path: "/tmp/x", content: "x" }],
    ["ssh_edit_file", { host: "web1", path: "/tmp/x", content: "x" }],
  ];
  const fakes: SshFakes = {
    exec: () => execOk(""),
    read: () => ({ ok: true, content_base64: "", size: 0, truncated: false, server_fingerprint: "x", finished_at: "t" }),
    write: () => ({ ok: true, bytes: 1, server_fingerprint: "x", finished_at: "t" }),
    probe: () => ({ ok: true, server_fingerprint: "x", latency_ms: 1, finished_at: "t" }),
  };

  for (const [tool, args] of calls) {
    it(`${tool}: missing / blank / oversized reason is rejected before any SSH call`, () => {
      const f = installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } }, { ssh: fakes });
      for (const reason of [undefined, "", "   ", "x".repeat(301)]) {
        const v = invoke({ tool, arguments: reason === undefined ? args : { ...args, reason } });
        expect(v.verdict).toBe("allow");
        expect(v.payload.error).toMatch(/reason/);
      }
      expect(f.calls.filter(([n]) => n.startsWith("ssh_"))).toHaveLength(0);
      const ok = invoke({ tool, arguments: { ...args, reason: "  verify the deploy  " } });
      expect(ok.payload.error).toBeUndefined();
    });
  }

  it("read / probe accept a call without a reason", () => {
    installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } }, { ssh: fakes });
    expect(invoke({ tool: "ssh_read_file", arguments: { host: "web1", path: "/etc/hosts" } }).payload.error).toBeUndefined();
    expect(invoke({ tool: "ssh_probe", arguments: { host: "web1" } }).payload).toMatchObject({ ok: true, host: "web1" });
  });
});

describe("activity attribution", () => {
  it("an ssh_run entry stores the calling session and the trimmed reason", () => {
    const f = installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } }, { ssh: { exec: () => execOk("ok") } });
    invoke({
      tool: "ssh_run",
      arguments: { host: "web1", command: "df -h", reason: "  check disk before deploy " },
      context: { sessionId: "sess-123", sessionName: "Deploy bot", folderId: "f1" },
    });
    expect(activity(f)[0]).toMatchObject({
      tool: "ssh_run",
      summary: "df -h",
      session_id: "sess-123",
      session_name: "Deploy bot",
      reason: "check disk before deploy",
      source: "agent",
    });
  });
});

// ── Store state shared by concurrent instances ──────────────────────────────

describe("allocation and leases (concurrency 4)", () => {
  it("an activity entry never overwrites one another instance just wrote", () => {
    // Another instance claimed #6 but had not raised the counter yet.
    const f = installHost(
      {
        hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") },
        _meta: { activity_seq: 5 },
        activity: { "000000000006": { id: 6, tool: "ssh_run", summary: "theirs", ok: true } },
      },
      { ssh: { exec: () => execOk("mine") } },
    );
    invoke({ tool: "ssh_run", arguments: { host: "web1", command: "mine", reason: "r" } });
    expect(f.store.activity["000000000006"].summary).toBe("theirs");
    expect(f.store.activity["000000000007"]).toMatchObject({ id: 7, summary: "mine" });
    expect(f.store._meta.activity_seq).toBe(7);
  });

  it("a new host claims a free id even when the counter lags", () => {
    const f = installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") }, _meta: { host_seq: 0 } });
    const v = invoke({ tool: "ssh_host_add", arguments: { hostname: "db", username: "u", password: "p" } });
    expect(v.payload.host.id).toBe("h2");
    expect(f.store.hosts.h1.hostname).toBe("10.0.0.1");
    expect(f.store.hosts.h2).toMatchObject({ hostname: "db", password: "p" });
    expect(v.payload.host.password).toBeUndefined();
  });

  it("an invalid new host takes no id", () => {
    const f = installHost({});
    const v = invoke({ tool: "ssh_host_add", arguments: { hostname: "db" } });
    expect(v.payload.error).toMatch(/username is required/);
    expect(f.store.hosts ?? {}).toEqual({});
  });

  it("while another instance holds a host's lease, its status update is skipped and an edit answers busy", () => {
    const f = installHost(
      { hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") }, locks: { "host:h1": { at: 1 } } },
      { ssh: { exec: () => execOk("ok") } },
    );
    const run = invoke({ tool: "ssh_run", arguments: { host: "web1", command: "true", reason: "r" } });
    expect(run.payload.exit_code).toBe(0);
    expect(f.store.hosts.h1.last_status).toBe("unknown");
    const upd = invoke({ tool: "ssh_host_update", arguments: { id: "h1", label: "renamed" } });
    expect(upd.payload.error).toMatch(/in flight/);
    expect(f.store.hosts.h1.label).toBe("web1");
    expect(f.store.locks["host:h1"]).toEqual({ at: 1 });
  });

  it("an update of a host removed meanwhile does not bring it back", () => {
    const f = installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "a") } });
    invoke({ tool: "ssh_host_remove", arguments: { host: "web1" } });
    const v = invoke({ tool: "ssh_host_update", arguments: { id: "h1", hostname: "x", username: "y", password: "z" } });
    expect(v.payload.error).toMatch(/no host with id 'h1'/);
    expect(f.store.hosts.h1).toBeUndefined();
  });
});

// ── Dashboard routes ─────────────────────────────────────────────────────────

const authed = (method: string, path: string, body: any = "", query = "") =>
  JSON.parse(serveAuthed({ method, path: `/api/plugin-ui/ssh-fleet${path}`, query, body: body ? JSON.stringify(body) : "" }));

describe("dashboard routes", () => {
  it("there is no POST /run: the page cannot run commands", () => {
    installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "s3cret") } }, {
      ssh: {
        exec: () => {
          throw "must not exec";
        },
      },
    });
    expect(authed("POST", "/run", { host: "web1", command: "echo hi" }).payload.status).toBe(404);
  });

  it("POST /probe returns a real probe result, logged as a dashboard test", () => {
    const f = installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "s3cret") } }, {
      ssh: { probe: () => ({ ok: true, server_fingerprint: "SHA256:y", latency_ms: 12, finished_at: "t" }) },
    });
    const resp = authed("POST", "/probe", { host: "web1" });
    expect(JSON.parse(resp.payload.body)).toMatchObject({ host: "web1", ok: true, server_fingerprint: "SHA256:y", latency_ms: 12 });
    const [entry] = activity(f);
    expect(entry).toMatchObject({ tool: "ssh_probe", source: "dashboard" });
    expect(entry.session_id).toBeUndefined();
  });

  it("GET /hosts never returns credentials; vault-key names come from ssh_key_list", () => {
    installHost(
      {
        hosts: {
          h1: pwHost("h1", "web1", "10.0.0.1", "s3cret"),
          h2: { id: "h2", label: "k", hostname: "k", port: 22, username: "u", auth_kind: "key_ref", key_id: "key-1" },
        },
      },
      { ssh: { keys: () => [{ id: "key-1", name: "deploy key" }] } },
    );
    const body = authed("GET", "/hosts").payload.body;
    expect(body).not.toContain("s3cret");
    const hosts = JSON.parse(body).hosts;
    expect(hosts.find((h: any) => h.id === "h2").key_name).toBe("deploy key");
  });

  it("without `ssh-keys` the hosts list still works and the key picker reports the denial", () => {
    installHost(
      { hosts: { h2: { id: "h2", label: "k", hostname: "k", port: 22, username: "u", auth_kind: "key_ref", key_id: "key-1" } } },
      { deny: { ssh_key_list: "capability 'ssh-keys' is not granted" } },
    );
    const hosts = JSON.parse(authed("GET", "/hosts").payload.body).hosts;
    expect(hosts[0]).toMatchObject({ id: "h2", key_id: "key-1", key_name: null });
    const keys = authed("GET", "/ssh-keys");
    expect(keys.payload.status).toBe(400);
    expect(JSON.parse(keys.payload.body).error).toMatch(/^denied: /);
  });

  it("activity paging: the newest page, then older pages via `before`", () => {
    const act: Record<string, any> = {};
    for (let i = 1; i <= 5; i++) act[String(i).padStart(12, "0")] = { id: i, tool: "ssh_run", ok: true };
    installHost({ activity: act });
    const get = (q: string) => JSON.parse(authed("GET", "/activity", "", q).payload.body);
    const first = get("host=all&since=0&limit=2");
    expect(first.items.map((a: any) => a.id)).toEqual([4, 5]);
    expect(first).toMatchObject({ cursor: 5, has_more: true });
    const older = get("host=all&before=4&limit=2");
    expect(older.items.map((a: any) => a.id)).toEqual([2, 3]);
    expect(older.has_more).toBe(true);
    expect(get("host=all&before=2&limit=2")).toMatchObject({ has_more: false });
  });
});

// ── Terminal hooks ───────────────────────────────────────────────────────────

describe("terminal hooks", () => {
  it("lists hosts without credentials and resolves one host's connection for core", () => {
    const f = installHost({ hosts: { h1: pwHost("h1", "web1", "10.0.0.1", "s3cret") } });
    const list = JSON.parse(dispatch("terminal.hosts.list", {}));
    expect(list.payload.hosts).toEqual([{ id: "h1", label: "web1", hostname: "10.0.0.1", username: "root", port: 22, tags: [] }]);
    expect(JSON.stringify(list)).not.toContain("s3cret");
    const res = JSON.parse(dispatch("terminal.host.resolve", { host_id: "h1" }));
    expect(res.payload).toMatchObject({ label: "web1", conn: { host: "10.0.0.1", auth: { password: "s3cret" } } });
    expect(activity(f)[0]).toMatchObject({ tool: "ssh_terminal", ok: true });
  });

  it("an unknown host is a cancel", () => {
    installHost({});
    const res = JSON.parse(dispatch("terminal.host.resolve", { host_id: "nope" }));
    expect(res.verdict).toBe("cancel");
  });
});
