import { describe, expect, it } from "vitest";
import manifest from "../manifest.json";
import pkg from "../package.json";
import { TOOL_NAMES } from "../src/lib";

// The registry compares its version against what the packed component's
// manifest reports; `manifest.json` and `package.json` must agree.
describe("manifest.json", () => {
  it("version matches package.json", () => {
    expect(manifest.version).toBe(pkg.version);
  });

  it("declares exactly the tools the dispatcher answers", () => {
    expect(manifest.mcp_tools.map((t: any) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
  });

  it("keeps the plugin id, setting id and the 0.x call budget", () => {
    expect(manifest.id).toBe("ssh-fleet");
    expect(manifest.settings.map((s: any) => s.id)).toEqual(["connect_timeout_secs"]);
    expect(manifest.deadline_secs).toBe(610);
  });

  it("asks for SSH to any host and nothing it does not call", () => {
    expect([...manifest.capabilities].sort()).toEqual(["settings", "ssh", "ssh-keys", "store", "user-authority"]);
    expect(manifest.ssh.hosts).toEqual(["*"]);
    expect((manifest as any).network).toBeUndefined();
    expect((manifest as any).exec).toBeUndefined();
  });

  it("serves the page and data routes the page calls", () => {
    expect(manifest.routes.public).toEqual([{ method: "GET", path: "/plugin-api/v1/ssh-fleet" }]);
    for (const r of manifest.routes.authed) expect(r.path.startsWith("/api/plugin-ui/ssh-fleet/")).toBe(true);
  });
});
