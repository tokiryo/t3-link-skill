#!/usr/bin/env node
// Link a skill folder, and optionally an MCP server, into every harness registered in T3 Code,
// filtered by config.json (mode all | allow | deny, plus instance ids).
//   node link.mjs [<skill-folder>] [--mcp=<server>] [--dry-run]
// --mcp copies the server's user-level entry from Claude Code (~/.claude.json) with each harness's own CLI.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HOME = os.homedir();
const here = path.dirname(fileURLToPath(import.meta.url));
const t3Home = process.env.T3CODE_HOME ?? path.join(HOME, ".t3");
const configPath = process.env.T3_LINK_SKILL_CONFIG ?? path.join(here, "config.json");
const expand = (p) => (p === "~" ? HOME : p.startsWith("~/") ? path.join(HOME, p.slice(2)) : p);
const pairs = (o = {}, flag, sep = "=") => Object.entries(o).flatMap(([k, v]) => [flag, `${k}${sep}${v}`]);

function fail(message) {
  console.error(`t3-link-skill: ${message}`);
  process.exit(1);
}

function readText(f, { required = false } = {}) {
  try {
    return fs.readFileSync(f, "utf8");
  } catch (err) {
    if (!required && err?.code === "ENOENT") return "";
    if (err?.code === "ENOENT") fail(`file not found: ${f}`);
    fail(`failed to read ${f}: ${err.message}`);
  }
}

function readJson(f, { required = false } = {}) {
  const text = readText(f, { required }).trim();
  if (!text) {
    if (required) fail(`invalid JSON in ${f}: file is empty`);
    return {};
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    fail(`invalid JSON in ${f}: ${err.message}`);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    fail(`invalid JSON in ${f}: expected a JSON object`);
  }
  return data;
}

function runMcpCli(command, args, env) {
  let cwd;
  try {
    if (command === "codex") {
      if (env.CODEX_HOME) env = { ...env, CODEX_HOME: path.resolve(env.CODEX_HOME) };
      cwd = fs.mkdtempSync(path.join(os.tmpdir(), "t3-link-skill-codex-"));
    }
    return spawnSync(command, args, { cwd, env, encoding: "utf8" });
  } finally {
    if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// Let the same CLI that writes config.toml interpret inline tables, dotted keys
// and multiline strings. Never echo the list: it may contain server secrets.
function hasCodexMcpServer(file, name, env) {
  try {
    fs.lstatSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    fail(`cannot inspect ${file}: ${err.message}`);
  }
  const result = runMcpCli("codex", ["mcp", "list", "--json"], env);
  if (result.status !== 0) fail(`cannot list Codex MCP servers for ${file}`);
  let servers;
  try {
    servers = JSON.parse(result.stdout);
  } catch {
    fail(`invalid Codex MCP list for ${file}`);
  }
  if (!Array.isArray(servers) || !servers.every((s) => typeof s?.name === "string")) {
    fail(`unexpected Codex MCP list for ${file}`);
  }
  return servers.some((s) => s.name === name);
}

function canonicalPath(p) {
  if (!p) return p;
  try {
    return fs.realpathSync(p);
  } catch {}
  let current = path.resolve(p);
  const tail = [];
  const seen = new Set();
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return path.resolve(p);
      let linkTarget;
      try {
        if (fs.lstatSync(current).isSymbolicLink()) linkTarget = fs.readlinkSync(current);
      } catch {}
      if (linkTarget !== undefined) {
        let base = path.dirname(current);
        try { base = fs.realpathSync(base); } catch {}
        const next = path.resolve(base, linkTarget);
        if (seen.has(next)) return path.resolve(p);
        seen.add(next);
        current = next;
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

// Per T3 driver: its config folder (and the variable that moves it), user skills folder, and MCP config.
// Only the instance's own T3 environment counts, not this process's: a variable like
// PI_CODING_AGENT_DIR here belongs to whichever harness runs the script.
const DRIVERS = {
  claudeAgent: {
    home: "~/.claude", variable: "CLAUDE_CONFIG_DIR",
    mcp: {
      file: (home, env) => (env.CLAUDE_CONFIG_DIR ? path.join(home, ".claude.json") : path.join(HOME, ".claude.json")),
      has: (file, name) => !!readJson(file).mcpServers?.[name],
      add: (name, s) => ["claude", ["mcp", "add-json", "-s", "user", name, JSON.stringify(s)]],
    },
  },
  codex: {
    home: "~/.codex", variable: "CODEX_HOME",
    mcp: {
      file: (home) => path.join(home, "config.toml"),
      has: hasCodexMcpServer,
      add: (name, s) =>
        s.url ? (s.headers && Object.keys(s.headers).length ? null : ["codex", ["mcp", "add", name, "--url", s.url]])
          : ["codex", ["mcp", "add", name, ...pairs(s.env, "--env"), "--", s.command, ...(s.args ?? [])]],
    },
  },
  pi: {
    home: "~/.pi/agent", variable: "PI_CODING_AGENT_DIR",
    mcp: {
      file: (home) => path.join(home, "mcp.json"),
      has: (file, name) => !!readJson(file).mcpServers?.[name],
      add: (name, s) =>
        s.url ? ["pi", ["mcp", "add", name, "--url", s.url, ...pairs(s.headers, "--header")]]
          : ["pi", ["mcp", "add", name, ...pairs(s.env, "--env"), "--", s.command, ...(s.args ?? [])]],
    },
  },
  antigravity: {
    home: "~/.gemini/config",
    mcp: {
      file: (home) => path.join(home, "mcp_config.json"),
      has: (file, name) => !!readJson(file).mcpServers?.[name],
      // agy takes its flags before the name.
      add: (name, s) =>
        s.url ? ["agy", ["mcp", "add", ...pairs(s.headers, "--header", ": "), name, s.url]]
          : ["agy", ["mcp", "add", ...pairs(s.env, "--env"), name, "--", s.command, ...(s.args ?? [])]],
    },
  },
  opencode: { home: "~/.config/opencode" },
  fx: { home: "~/.fx" },
};
// shortcut: T3 enables these built-in instances without a settings entry (others stay off); re-check if T3 changes its defaults.
const DEFAULT_ON = ["claudeAgent", "codex"];

const USAGE = "usage: node link.mjs [<skill-folder>] [--mcp=<server>] [--dry-run]";
let dryRun = false;
let mcpName;
let source;

for (const arg of process.argv.slice(2)) {
  if (arg === "--dry-run") {
    dryRun = true;
  } else if (arg === "--mcp") {
    fail(`--mcp requires =<server> (${USAGE})`);
  } else if (arg.startsWith("--mcp=")) {
    if (mcpName !== undefined) fail("only one --mcp=<server> option is allowed");
    const val = arg.slice(6);
    if (!val.trim()) fail(`--mcp requires a non-empty server name (${USAGE})`);
    mcpName = val;
  } else if (arg.startsWith("-")) {
    fail(`unknown option: ${arg} (${USAGE})`);
  } else {
    if (source !== undefined) fail(`unexpected extra argument: ${arg} (${USAGE})`);
    source = arg;
  }
}

if (source === undefined && mcpName === undefined) fail(USAGE);

let src;
if (source !== undefined) {
  if (!source) fail(`skill folder path cannot be empty (${USAGE})`);
  const expanded = expand(source);
  try {
    src = fs.realpathSync(expanded);
  } catch (err) {
    if (err?.code === "ENOENT") fail(`skill folder not found: ${expanded}`);
    fail(`cannot resolve skill folder ${expanded}: ${err.message}`);
  }
  if (!fs.existsSync(path.join(src, "SKILL.md"))) fail(`${src} has no SKILL.md`);
}

let server;
if (mcpName) {
  server = readJson(path.join(HOME, ".claude.json")).mcpServers?.[mcpName];
  if (!server) fail(`no user-level MCP server named ${mcpName} in ~/.claude.json (claude mcp add --scope user ...)`);
  if (!["stdio", "http", undefined].includes(server.type)) fail(`${mcpName} is a ${server.type} server; only stdio and http are copied`);
}

// No config.json (it is per machine and not in git) means every instance.
const config = fs.existsSync(configPath) ? readJson(configPath, { required: true }) : { mode: "all" };
if (!["all", "allow", "deny"].includes(config.mode)) fail(`${configPath}: mode must be all, allow or deny`);
const listed = new Set(config.instances ?? []);
const wanted = (id) => config.mode === "all" || (config.mode === "allow" ? listed.has(id) : !listed.has(id));

// Every enabled instance T3 knows: its settings entries plus the built-in defaults it has no entry for.
const settingsPath = path.join(t3Home, "userdata/settings.json");
const settings = readJson(settingsPath, { required: true });
const instances = Object.entries(settings.providerInstances ?? {}).map(([id, i]) => ({
  id,
  driver: i.driver ?? id,
  enabled: i.enabled !== false,
  env: Object.fromEntries((i.environment ?? []).map((e) => [e.name, e.value])),
}));
for (const id of DEFAULT_ON) if (!instances.some((i) => i.id === id)) instances.push({ id, driver: id, enabled: true, env: {} });
const active = instances.filter((i) => i.enabled).map((i) => {
  const d = DRIVERS[i.driver];
  const home = d && expand((d.variable && i.env[d.variable]) || d.home);
  const skills = home && path.join(home, "skills");
  const mcpFile = d?.mcp && d.mcp.file(home, i.env);
  return {
    ...i,
    d,
    home,
    skills,
    mcpFile,
    skillsKey: canonicalPath(skills),
    mcpFileKey: canonicalPath(mcpFile),
  };
});
for (const id of listed) if (!active.some((i) => i.id === id)) console.log(`note: ${id} in config.json is not an enabled T3 instance`);

// A folder or file shared with an excluded instance is left alone, or the exclusion would leak.
const excluded = active.filter((i) => !wanted(i.id));
const blockedSkills = new Set(excluded.map((i) => i.skillsKey).filter(Boolean));
const blockedMcp = new Set(excluded.map((i) => i.mcpFileKey).filter(Boolean));
let failed = false;

function linkSkill(i, label) {
  if (!i.skills) return console.log(`${label}: skill skipped, no known skills folder for driver ${i.driver}`);
  if (blockedSkills.has(i.skillsKey)) return console.log(`${label}: skill skipped, ${i.skills} is shared with an excluded instance`);
  const dest = path.join(i.skills, path.basename(src));
  let existing;
  try { existing = fs.lstatSync(dest); } catch {}
  if (existing) {
    const same = (() => { try { return fs.realpathSync(dest) === src; } catch { return false; } })();
    failed ||= !same;
    return console.log(same ? `${label}: skill already there, ${dest}` : `${label}: skill skipped, ${dest} already holds something else`);
  }
  if (dryRun) return console.log(`${label}: would link ${dest}`);
  fs.mkdirSync(i.skills, { recursive: true });
  fs.symlinkSync(src, dest);
  console.log(`${label}: linked ${dest}`);
}

function addMcp(i, label) {
  if (!i.mcpFile) return console.log(`${label}: mcp skipped, no known MCP config for driver ${i.driver}`);
  if (blockedMcp.has(i.mcpFileKey)) return console.log(`${label}: mcp skipped, ${i.mcpFile} is shared with an excluded instance`);
  const env = { ...process.env };
  if (i.d.variable) { delete env[i.d.variable]; if (i.env[i.d.variable]) env[i.d.variable] = i.home; }
  if (i.d.mcp.has(i.mcpFile, mcpName, env)) return console.log(`${label}: mcp ${mcpName} already in ${i.mcpFile}`);
  const cmd = i.d.mcp.add(mcpName, server);
  if (!cmd) { failed = true; return console.log(`${label}: mcp skipped, its CLI cannot take this server's headers`); }
  if (dryRun) return console.log(`${label}: would add to ${i.mcpFile}: ${[cmd[0], ...cmd[1]].join(" ")}`);
  let r;
  try {
    if (i.home) fs.mkdirSync(i.home, { recursive: true });
    r = runMcpCli(cmd[0], cmd[1], env);
  } catch (err) {
    failed = true;
    return console.log(`${label}: mcp failed: ${err.message}`);
  }
  const ok = r.status === 0 && i.d.mcp.has(i.mcpFile, mcpName, env);
  failed ||= !ok;
  console.log(ok ? `${label}: mcp ${mcpName} added to ${i.mcpFile}` : `${label}: mcp failed: ${(r.error?.message ?? r.stderr ?? "").trim() || `not found in ${i.mcpFile}`}`);
}

for (const i of active) {
  const label = `${i.id} (${i.driver})`;
  if (!wanted(i.id)) { console.log(`${label}: excluded`); continue; }
  if (src) linkSkill(i, label);
  if (mcpName) addMcp(i, label);
}
process.exit(failed ? 1 : 0);
