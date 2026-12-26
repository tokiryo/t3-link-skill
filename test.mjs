// Self-check in throwaway HOMEs: node test.mjs (or node --test test.mjs)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const linkScript = fileURLToPath(new URL("link.mjs", import.meta.url));

function write(p, s) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
}

function createFixture(t, { settings, claudeJson, withSettings = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-link-skill-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  write(path.join(home, "src/demo/SKILL.md"), "---\nname: demo\n---\n");

  if (withSettings) {
    const defaultSettings = {
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true },
        pi: { driver: "pi", enabled: true },
        "pi-zai": { driver: "pi", enabled: true, environment: [{ name: "PI_CODING_AGENT_DIR", value: path.join(home, ".pi/agent-zai") }] },
        "pi-shared": { driver: "pi", enabled: true },
        opencode: { driver: "opencode", enabled: false },
        kiro: { driver: "kiro", enabled: true },
      },
    };
    write(path.join(home, ".t3/userdata/settings.json"), JSON.stringify(settings ?? defaultSettings));
  }

  // Stand-ins for the harness CLIs: log the call, then write the entry where the real CLI would.
  const log = path.join(home, "calls.log");
  write(path.join(home, "bin/fake.mjs"), `#!${process.execPath}
import fs from "node:fs"; import path from "node:path";
const tool = path.basename(process.argv[1]), args = process.argv.slice(2), name = args.find((a, i) => i > 1 && !a.startsWith("-") && !args[i - 1].startsWith("--"));
fs.appendFileSync(${JSON.stringify(log)}, [tool, process.env.PI_CODING_AGENT_DIR ?? "-", ...args].join(" ") + "\\n");
const H = process.env.HOME, json = (f) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ mcpServers: { [name]: {} } })); };
if (tool === "pi") json(path.join(process.env.PI_CODING_AGENT_DIR ?? H + "/.pi/agent", "mcp.json"));
if (tool === "agy") json(H + "/.gemini/config/mcp_config.json");
if (tool === "codex") { fs.mkdirSync(H + "/.codex", { recursive: true }); fs.appendFileSync(H + "/.codex/config.toml", "[mcp_servers." + name + "]\\n"); }
`);
  for (const bin of ["claude", "codex", "pi", "agy"]) {
    const dst = path.join(home, "bin", bin);
    fs.copyFileSync(path.join(home, "bin/fake.mjs"), dst);
    fs.chmodSync(dst, 0o755);
  }

  const defaultClaude = {
    mcpServers: {
      tool: { type: "stdio", command: "node", args: ["/x/server.mjs", "--flag"], env: { A: "1" } },
    },
  };
  write(path.join(home, ".claude.json"), JSON.stringify(claudeJson ?? defaultClaude));

  const runRaw = (args, envOverrides = {}) => spawnSync(process.execPath, [linkScript, ...args], {
    env: {
      ...process.env,
      HOME: home,
      PATH: `${path.join(home, "bin")}:${process.env.PATH}`,
      T3CODE_HOME: path.join(home, ".t3"),
      T3_LINK_SKILL_CONFIG: path.join(home, "config.json"),
      PI_CODING_AGENT_DIR: "/must/not/be/used",
      ...envOverrides,
    },
    encoding: "utf8",
  });

  const run = (mode, instances, ...extra) => {
    write(path.join(home, "config.json"), JSON.stringify({ mode, instances }));
    const skill = extra.includes("--no-skill") ? [] : [path.join(home, "src/demo")];
    const r = runRaw([...skill, ...extra.filter((e) => e !== "--no-skill")]);
    if (r.status !== 0) {
      throw new Error(`link.mjs exited with ${r.status}: ${r.stderr || r.stdout}`);
    }
    return r.stdout;
  };

  const linked = (p) => fs.existsSync(path.join(home, p, "demo/SKILL.md"));
  return { home, log, run, runRaw, linked };
}

test("links skills, respects allow/deny shared exclusions, and copies --mcp entries", (t) => {
  const { home, log, run, linked } = createFixture(t);

  let out = run("deny", ["pi"], "--dry-run");
  assert.match(out, /claudeAgent \(claudeAgent\): would link/);
  assert.ok(!linked(".claude/skills"));

  out = run("deny", ["pi"]);
  assert.ok(linked(".claude/skills") && linked(".codex/skills") && linked(".pi/agent-zai/skills"));
  assert.match(out, /pi \(pi\): excluded/);
  assert.match(out, /pi-shared \(pi\): skill skipped, .* shared with an excluded instance/); // same ~/.pi/agent as pi
  assert.ok(!linked(".pi/agent/skills"));
  assert.match(out, /kiro \(kiro\): skill skipped, no known skills folder/);
  assert.doesNotMatch(out, /opencode/); // disabled
  assert.match(run("deny", ["pi"]), /claudeAgent \(claudeAgent\): skill already there/);

  assert.match(run("allow", ["pi"]), /pi \(pi\): skill skipped, .* shared/); // pi-shared would see it too
  out = run("allow", ["pi", "pi-shared"]);
  assert.match(out, /pi \(pi\): linked/);
  assert.match(out, /codex \(codex\): excluded/);
  assert.ok(linked(".pi/agent/skills"));

  assert.throws(() => run("some", []));

  // --mcp copies the Claude Code entry with each CLI; nothing runs without the option.
  assert.ok(!fs.existsSync(log));
  out = run("deny", ["pi"], "--no-skill", "--mcp=tool");
  assert.match(out, /claudeAgent \(claudeAgent\): mcp tool already in/);
  assert.match(out, /pi-shared \(pi\): mcp skipped, .* shared with an excluded instance/);
  const calls = fs.readFileSync(log, "utf8");
  assert.match(calls, /^codex \S+ mcp add tool --env A=1 -- node \/x\/server\.mjs --flag$/m);
  assert.match(calls, new RegExp(`^pi ${home}/\\.pi/agent-zai mcp add tool --env A=1 -- node /x/server\\.mjs --flag$`, "m"));
  assert.match(calls, /^agy \S+ mcp add --env A=1 tool -- node \/x\/server\.mjs --flag$/m);
  assert.doesNotMatch(calls, /^pi (-|\/must)/m); // never the excluded default folder, never this process's variable
  assert.match(run("deny", ["pi"], "--no-skill", "--mcp=tool"), /codex \(codex\): mcp tool already in/);
  assert.throws(() => run("all", [], "--no-skill", "--mcp=missing"));
});

test("Issue #1: rejects unknown flags, malformed --mcp, extra positional args, and missing skill folder cleanly", (t) => {
  const { home, log, runRaw, linked } = createFixture(t);
  write(path.join(home, "config.json"), JSON.stringify({ mode: "all" }));
  const skill = path.join(home, "src/demo");

  // Misspelled --dry-run (--dryrun) must fail without linking anything.
  let r = runRaw(["--dryrun", skill]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^t3-link-skill: unknown option: --dryrun/);
  assert.ok(!linked(".codex/skills") && !linked(".claude/skills"));

  // Unknown short flag (-n) must fail without linking anything.
  r = runRaw(["-n", skill]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^t3-link-skill: unknown option: -n/);
  assert.ok(!linked(".codex/skills") && !linked(".claude/skills"));

  // Space-separated --mcp tool must fail cleanly via fail() instead of treating tool as a path.
  r = runRaw(["--mcp", "tool"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^t3-link-skill: --mcp requires =<server>/);
  assert.doesNotMatch(r.stderr, /ENOENT|at Object\.realpathSync/);
  assert.ok(!fs.existsSync(log));

  // Empty --mcp= must fail with a specific message (both alone and with a skill folder).
  r = runRaw(["--mcp="]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^t3-link-skill: --mcp requires a non-empty server name/);

  r = runRaw([skill, "--mcp="]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^t3-link-skill: --mcp requires a non-empty server name/);
  assert.ok(!linked(".codex/skills") && !linked(".claude/skills"));

  // Duplicate --mcp options must be rejected.
  r = runRaw(["--mcp=tool", "--mcp=other"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^t3-link-skill: only one --mcp=<server> option is allowed/);

  // Two positional arguments must be rejected without writing.
  r = runRaw([skill, skill]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^t3-link-skill: unexpected extra argument:/);
  assert.ok(!linked(".codex/skills") && !linked(".claude/skills"));

  // Nonexistent skill folder must fail cleanly via fail() without an uncaught stack trace.
  const missing = path.join(home, "src/does-not-exist");
  r = runRaw([missing]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^t3-link-skill: skill folder not found:/);
  assert.ok(r.stderr.includes(missing));
  assert.doesNotMatch(r.stderr, /at Object\.realpathSync|Error: ENOENT/);
});

test("Issue #1: Codex config.toml detects single-quoted, double-quoted, spaced, and commented table headers", (t) => {
  const srv = { type: "stdio", command: "node", args: ["/x/server.mjs"] };
  const servers = Object.fromEntries(
    ["foo", "foo-bar", "foo#bar", "foo.bar", "crlf-tool", "bar", "baz", "qux"].map((n) => [n, srv]),
  );
  const { home, log, run } = createFixture(t, { claudeJson: { mcpServers: servers } });

  write(path.join(home, ".codex/config.toml"), [
    "[mcp_servers.foo] # trailing note",
    "[mcp_servers.'foo-bar']",
    `[ mcp_servers . "foo#bar" ] # comment with ]`,
    "[mcp_servers.'foo.bar'] # dotted server name",
    "[ mcp_servers . 'crlf-tool' ] # crlf\r",
    "# [mcp_servers.bar]",
    "[mcp_servers.baz.env]",
    "[[mcp_servers.qux]]",
    "",
  ].join("\n"));

  for (const present of ["foo", "foo-bar", "foo#bar", "foo.bar", "crlf-tool"]) {
    const out = run("allow", ["codex"], "--no-skill", `--mcp=${present}`, "--dry-run");
    assert.match(out, new RegExp(`codex \\(codex\\): mcp ${present.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} already in`));
  }

  // Non-dry-run must not invoke codex CLI when already registered via single-quoted key.
  const realOut = run("allow", ["codex"], "--no-skill", "--mcp=foo-bar");
  assert.match(realOut, /codex \(codex\): mcp foo-bar already in/);
  assert.ok(!fs.existsSync(log));

  // Commented-out headers, subtables, and array-of-tables headers must not falsely match.
  for (const absent of ["bar", "baz", "qux"]) {
    const out = run("allow", ["codex"], "--no-skill", `--mcp=${absent}`, "--dry-run");
    assert.match(out, /codex \(codex\): would add to .*config\.toml/);
  }
});

test("Issue #2: blocks shared skills and MCP paths via symlinks, relative paths, and dangling symlinks", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-link-skill-sym-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // Create real ~/.pi/agent (without skills/ or mcp.json yet), a symlink alias, and a dangling mcp.json symlink.
  fs.mkdirSync(path.join(home, ".pi/agent"), { recursive: true });
  fs.mkdirSync(path.join(home, ".pi/other"), { recursive: true });
  fs.symlinkSync(path.join(home, ".pi/agent"), path.join(home, ".pi/agent-link"));
  fs.mkdirSync(path.join(home, ".pi/agent-dangling"), { recursive: true });
  fs.symlinkSync("../agent/mcp.json", path.join(home, ".pi/agent-dangling/mcp.json"));
  fs.mkdirSync(path.join(home, ".pi/agent-isolated"), { recursive: true });

  // Also test claudeAgent sharing ~/.claude.json via a symlinked CLAUDE_CONFIG_DIR -> HOME.
  fs.symlinkSync(home, path.join(home, ".claude-home-link"));

  const settings = {
    providerInstances: {
      pi: { driver: "pi", enabled: true },
      "pi-symlink": { driver: "pi", enabled: true, environment: [{ name: "PI_CODING_AGENT_DIR", value: path.join(home, ".pi/agent-link") }] },
      "pi-relative": { driver: "pi", enabled: true, environment: [{ name: "PI_CODING_AGENT_DIR", value: path.join(home, ".pi/other/../agent") }] },
      "pi-dangling": { driver: "pi", enabled: true, environment: [{ name: "PI_CODING_AGENT_DIR", value: path.join(home, ".pi/agent-dangling") }] },
      "pi-isolated": { driver: "pi", enabled: true, environment: [{ name: "PI_CODING_AGENT_DIR", value: path.join(home, ".pi/agent-isolated") }] },
      "claude-home": { driver: "claudeAgent", enabled: true, environment: [{ name: "CLAUDE_CONFIG_DIR", value: path.join(home, ".claude-home-link") }] },
    },
  };

  write(path.join(home, "src/demo/SKILL.md"), "---\nname: demo\n---\n");
  write(path.join(home, ".t3/userdata/settings.json"), JSON.stringify(settings));
  write(path.join(home, ".claude.json"), JSON.stringify({
    mcpServers: { tool: { type: "stdio", command: "node", args: ["/x/server.mjs"] } },
  }));

  const log = path.join(home, "calls.log");
  write(path.join(home, "bin/fake.mjs"), `#!${process.execPath}
import fs from "node:fs"; import path from "node:path";
const tool = path.basename(process.argv[1]), args = process.argv.slice(2), name = args.find((a, i) => i > 1 && !a.startsWith("-") && !args[i - 1].startsWith("--"));
fs.appendFileSync(${JSON.stringify(log)}, [tool, process.env.PI_CODING_AGENT_DIR ?? "-", ...args].join(" ") + "\\n");
const H = process.env.HOME;
if (tool === "pi") {
  const f = path.join(process.env.PI_CODING_AGENT_DIR ?? H + "/.pi/agent", "mcp.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ mcpServers: { [name]: {} } }));
}
if (tool === "codex") { fs.mkdirSync(H + "/.codex", { recursive: true }); fs.appendFileSync(H + "/.codex/config.toml", "[mcp_servers." + name + "]\\n"); }
`);
  for (const bin of ["claude", "codex", "pi", "agy"]) {
    const dst = path.join(home, "bin", bin);
    fs.copyFileSync(path.join(home, "bin/fake.mjs"), dst);
    fs.chmodSync(dst, 0o755);
  }

  const runWith = (config, ...args) => {
    write(path.join(home, "config.json"), JSON.stringify(config));
    return spawnSync(process.execPath, [linkScript, ...args], {
      env: {
        ...process.env,
        HOME: home,
        PATH: `${path.join(home, "bin")}:${process.env.PATH}`,
        T3CODE_HOME: path.join(home, ".t3"),
        T3_LINK_SKILL_CONFIG: path.join(home, "config.json"),
      },
      encoding: "utf8",
    });
  };

  // Exclude pi and claude-home; symlink/relative/dangling aliases sharing their targets must be blocked.
  let r = runWith({ mode: "deny", instances: ["pi", "claude-home"] }, path.join(home, "src/demo"), "--mcp=tool");
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /pi-symlink \(pi\): skill skipped, .* shared with an excluded instance/);
  assert.match(r.stdout, /pi-symlink \(pi\): mcp skipped, .* shared with an excluded instance/);
  assert.match(r.stdout, /pi-relative \(pi\): skill skipped, .* shared with an excluded instance/);
  assert.match(r.stdout, /pi-relative \(pi\): mcp skipped, .* shared with an excluded instance/);
  assert.match(r.stdout, /pi-dangling \(pi\): linked /);
  assert.match(r.stdout, /pi-dangling \(pi\): mcp skipped, .* shared with an excluded instance/);
  assert.match(r.stdout, /pi-isolated \(pi\): linked /);
  assert.match(r.stdout, /pi-isolated \(pi\): mcp tool added to /);
  assert.match(r.stdout, /claudeAgent \(claudeAgent\): mcp skipped, .* shared with an excluded instance/);
  assert.ok(!fs.existsSync(path.join(home, ".pi/agent/skills")));
  assert.ok(!fs.existsSync(path.join(home, ".pi/agent/mcp.json")));
  assert.ok(fs.existsSync(path.join(home, ".pi/agent-isolated/skills/demo/SKILL.md")));

  // Reverse direction: excluding pi-symlink must block default pi as well.
  r = runWith({ mode: "deny", instances: ["pi-symlink"] }, path.join(home, "src/demo"), "--mcp=tool", "--dry-run");
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /^pi \(pi\): skill skipped, .* shared with an excluded instance/m);
  assert.match(r.stdout, /^pi \(pi\): mcp skipped, .* shared with an excluded instance/m);
});

test("Issue #2: reports file paths cleanly via fail() for missing settings.json and broken JSON configs", (t) => {
  // 1. Missing settings.json
  {
    const { home, runRaw } = createFixture(t, { withSettings: false });
    const settingsPath = path.join(home, ".t3/userdata/settings.json");
    const r = runRaw([path.join(home, "src/demo")]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^t3-link-skill: file not found:/);
    assert.ok(r.stderr.includes(settingsPath));
    assert.doesNotMatch(r.stderr, /at Object\.readFileSync|Error: ENOENT/);
  }

  // 2. Broken JSON in settings.json
  {
    const { home, runRaw } = createFixture(t);
    const settingsPath = path.join(home, ".t3/userdata/settings.json");
    write(settingsPath, "{not valid json");
    const r = runRaw([path.join(home, "src/demo")]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^t3-link-skill: invalid JSON in /);
    assert.ok(r.stderr.includes(settingsPath));
    assert.doesNotMatch(r.stderr, /at JSON\.parse|SyntaxError:/);
  }

  // 3. Broken JSON in config.json
  {
    const { home, runRaw } = createFixture(t);
    const cfgPath = path.join(home, "config.json");
    write(cfgPath, "{broken");
    const r = runRaw([path.join(home, "src/demo")]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^t3-link-skill: invalid JSON in /);
    assert.ok(r.stderr.includes(cfgPath));
    assert.doesNotMatch(r.stderr, /at JSON\.parse|SyntaxError:/);
  }

  // 4. Broken JSON in ~/.claude.json when --mcp is used
  {
    const { home, runRaw } = createFixture(t);
    const claudePath = path.join(home, ".claude.json");
    write(claudePath, "[1, 2, 3]");
    const r = runRaw(["--mcp=tool"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^t3-link-skill: invalid JSON in /);
    assert.ok(r.stderr.includes(claudePath));
    assert.doesNotMatch(r.stderr, /at JSON\.parse|SyntaxError:/);
  }

  // 5. Broken JSON in harness MCP config (e.g. ~/.pi/agent/mcp.json)
  {
    const { home, runRaw } = createFixture(t);
    const piMcpPath = path.join(home, ".pi/agent/mcp.json");
    write(piMcpPath, "{broken");
    write(path.join(home, "config.json"), JSON.stringify({ mode: "allow", instances: ["pi", "pi-shared"] }));
    const r = runRaw(["--mcp=tool", "--dry-run"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^t3-link-skill: invalid JSON in /);
    assert.ok(r.stderr.includes(piMcpPath));
    assert.doesNotMatch(r.stderr, /at JSON\.parse|SyntaxError:/);
  }
});

test("uses the adjacent allow list when the install path contains spaces and Japanese", (t) => {
  const { home, linked } = createFixture(t, { settings: {} });
  const install = path.join(home, "技能 tools");
  write(path.join(install, "config.json"), JSON.stringify({ mode: "allow", instances: ["codex"] }));
  fs.copyFileSync(linkScript, path.join(install, "link.mjs"));
  const env = { ...process.env, HOME: home, T3CODE_HOME: path.join(home, ".t3") };
  delete env.T3_LINK_SKILL_CONFIG;
  const result = spawnSync(process.execPath, [path.join(install, "link.mjs"), path.join(home, "src/demo")],
    { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(linked(".codex/skills"));
  assert.ok(!linked(".claude/skills"));
});
