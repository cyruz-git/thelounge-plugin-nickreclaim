"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const {tmpdir} = require("node:os");
const path = require("node:path");
const {test} = require("node:test");
const {openStore} = require("../config");
const {registerCommands} = require("../commands");

function fixture(t, {users = ["Owner"], bootstrap, publicMode = false, original} = {}) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "nickreclaim-settings-"));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, "config.json");
  if (original !== undefined) {
    fs.writeFileSync(file, JSON.stringify(original));
  }

  const config = {getPersistentStorageDir: () => dir, getConfig: () => ({public: publicMode})};
  const logs = [];
  const logger = {warn: (message) => logs.push(message), error: (message) => logs.push(message)};
  const store = openStore(config, logger);
  const updates = [];
  const native = [];
  let command;
  const api = {Commands: {add(name, implementation) {
    assert.equal(name, "nickreclaim");
    command = implementation;
  }}, Config: config};

  const previous = process.env.NICKRECLAIM_ADMIN;
  if (bootstrap === undefined) {
    delete process.env.NICKRECLAIM_ADMIN;
  } else {
    process.env.NICKRECLAIM_ADMIN = bootstrap;
  }
  try {
    registerCommands(api, store, (client, network) => updates.push([client.name, network.uuid]),
      () => ({preferred: "Main", current: "Fallback"}));
  } finally {
    if (previous === undefined) {
      delete process.env.NICKRECLAIM_ADMIN;
    } else {
      process.env.NICKRECLAIM_ADMIN = previous;
    }
  }

  assert.equal(command.allowDisconnected, true);
  const manager = {getUsers: () => users};
  manager.clients = users.map((name) => ({
    name,
    manager,
    networks: [{uuid: "shared-id", name: "Example", nick: "Main"}],
  }));
  const anonymous = {manager, networks: [{uuid: "anonymous", name: "Guest", nick: "Guest"}]};
  function run(name, words) {
    const client = name ? manager.clients.find((member) => member.name === name) : anonymous;
    const lines = [];
    command.input({
      client,
      runAsUser: (...args) => native.push(args),
      sendMessage: (line) => lines.push(line),
    }, {network: client.networks[0], chan: {id: 17}}, "nickreclaim", words.split(" "));
    return lines.join("\n");
  }

  return {run, store, file, updates, native, logs, reopen: () => openStore(config, logger)};
}

test("global settings and network overrides can all be set, shown, unset and reset", (t) => {
  const f = fixture(t);
  const fields = {
    enabled: "on",
    alternate: "Alt",
    "nickserv.enabled": "on",
    "nickserv.host": "irc.example",
    "nickserv.account": "account",
    "nickserv.nick": "Main",
    "nickserv.method": "recover",
    "nickserv.target": "Services",
  };
  for (const [field, value] of Object.entries(fields)) {
    assert.match(f.run("Owner", `global set ${field} ${value}`), /Saved global settings/u);
    assert.ok(f.run("Owner", "global status").includes(`${field}=${value}`));
    assert.match(f.run("Owner", `network set ${field} ${value}`), /Saved network settings/u);
    assert.ok(f.run("Owner", "status").includes(`${field}=${value} (network)`));
  }

  assert.match(f.run("Owner", "status"), /preferred=Main \| current=Fallback/u);
  assert.deepEqual(f.reopen().network("OWNER", "shared-id").profile.nickServ.commands, ["RECOVER"]);
  f.run("Owner", "network unset alternate");
  assert.match(f.run("Owner", "status"), /alternate=Alt \(inherited\)/u);
  f.run("Owner", "global unset alternate");
  assert.match(f.run("Owner", "status"), /alternate=\(unset\) \(inherited\)/u);
  f.run("Owner", "global off");
  assert.match(f.run("Owner", "status"), /recovery=on/u);
  assert.ok(f.reopen().network("Owner", "shared-id").profile.nickServ);
  f.run("Owner", "network unset enabled");
  assert.match(f.run("Owner", "status"), /recovery=off/u);
  f.run("Owner", "global reset");
  assert.match(f.run("Owner", "status"), /recovery=on/u);
  assert.match(f.run("Owner", "status"), /nickserv.enabled=on \(network\)/u);
  f.run("Owner", "network reset");
  assert.match(f.run("Owner", "status"), /nickserv.enabled=off \(inherited\)/u);
  assert.deepEqual(f.reopen().admins(), ["owner"]);
});

test("commands namespace network settings by account and restrict instance-wide settings to administrators", (t) => {
  const f = fixture(t, {users: ["Owner", "Visitor"], bootstrap: "OWNER"});
  assert.match(f.run("Visitor", "global off"), /available to Nick Reclaim administrators/u);
  assert.ok(!fs.existsSync(f.file));
  assert.match(f.run("Visitor", "set alternate VisitorAlt"), /Saved network settings/u);
  assert.deepEqual(f.updates, [["Visitor", "shared-id"]]);
  assert.match(f.run("Owner", "status"), /alternate=\(unset\) \(inherited\)/u);
  assert.match(f.run("Owner", "global set alternate GlobalAlt"), /Saved global settings/u);
  assert.deepEqual(f.updates.slice(1), [["Owner", "shared-id"], ["Visitor", "shared-id"]]);
  assert.match(f.run("Owner", "status"), /alternate=GlobalAlt \(inherited\)/u);
  assert.match(f.run("Visitor", "status"), /alternate=VisitorAlt \(network\)/u);
  assert.match(f.run("Owner", "global admin remove Owner"), /Keep at least one administrator/u);
  assert.match(f.run("Owner", "global admin add Missing"), /existing private The Lounge account/u);
  assert.match(f.run("Owner", "global admin add Visitor"), /owner, visitor/u);
  assert.match(f.run("Visitor", "global admin remove Owner"), /Administrators visitor/u);
  assert.match(f.run("Owner", "global status"), /available to Nick Reclaim administrators/u);
  assert.deepEqual(f.reopen().admins(), ["visitor"]);
});

test("a multi-user installation has no implicit administrator and public guests cannot write", (t) => {
  const multiple = fixture(t, {users: ["Owner", "Visitor"]});
  assert.match(multiple.run("Owner", "global reset"), /available to Nick Reclaim administrators/u);
  assert.ok(!fs.existsSync(multiple.file));
  const guest = fixture(t, {publicMode: true});
  assert.match(guest.run(null, "off"), /Sign in/u);
  assert.match(guest.run("Owner", "global set enabled off"), /available to Nick Reclaim administrators/u);
  assert.match(guest.run(null, "status"), /Network Guest/u);
  assert.ok(!fs.existsSync(guest.file));
});

test("invalid settings never reach disk and preferred changes go through the native nick command", (t) => {
  const f = fixture(t);
  for (const words of ["set enabled yes", "set nickserv.method unknown", "set alternate Bad,Nick", "set nickserv.password secret"]) {
    assert.match(f.run("Owner", words), /(?:Unknown setting|Invalid value)/u);
  }
  assert.match(f.run("Owner", "set preferred Bad,Nick"), /valid preferred nickname/u);
  f.run("Owner", "set preferred Main2");
  assert.deepEqual(f.native, [["/nick Main2", 17]]);
  assert.ok(!fs.existsSync(f.file));
});

test("the ghost method can be selected and persisted", (t) => {
  const f = fixture(t);
  for (const [key, value] of Object.entries({
    enabled: "on", host: "irc.example", account: "owner", nick: "Main", method: "ghost",
  })) {
    assert.match(f.run("Owner", `set nickserv.${key} ${value}`), /Saved network settings/u);
  }
  assert.deepEqual(f.reopen().network("Owner", "shared-id").profile.nickServ.commands, ["GHOST"]);
});

test("migration retains pending legacy profiles and gives settings only to the saved owner", (t) => {
  const original = {
    networks: {
      "first-id": {alternate: "OldAlt"},
      "second-id": {nickServ: {host: "irc.example", account: "owner", nick: "Main", method: "regain"}},
    },
  };
  const f = fixture(t, {original});
  assert.equal(f.store.network("Owner", "first-id").profile.alternate, undefined);
  f.store.migrate("Owner", "first-id");
  f.run("Owner", "global set alternate DefaultAlt");
  const reopened = f.reopen();
  reopened.migrate("Visitor", "second-id");
  assert.equal(reopened.network("Owner", "first-id").profile.alternate, "OldAlt");
  assert.equal(reopened.network("Visitor", "first-id").profile.alternate, "DefaultAlt");
  assert.deepEqual(reopened.network("Visitor", "second-id").profile.nickServ.commands, ["REGAIN"]);
  assert.equal(reopened.network("Owner", "second-id").profile.nickServ, undefined);
});

test("a failed atomic write leaves the previous disk and live settings intact", (t) => {
  const f = fixture(t);
  f.run("Owner", "set alternate Before");
  const before = fs.readFileSync(f.file, "utf8");
  const rename = t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("Simulated write failure"), {code: "EACCES"});
  });
  try {
    assert.match(f.run("Owner", "set alternate After"), /previous configuration is still active/u);
    assert.match(f.run("Owner", "status"), /alternate=Before \(network\)/u);
    assert.equal(fs.readFileSync(f.file, "utf8"), before);
    assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ["config.json"]);
    assert.equal(f.updates.length, 1);
  } finally {
    rename.mock.restore();
  }
});

test("post-recovery commands round-trip in order and can be removed or cleared", (t) => {
  const f = fixture(t);
  f.run("Owner", "post add /msg Sauron knock #ant account example");
  f.run("Owner", "network post add /join #example");
  assert.match(f.run("Owner", "post list"), /1\. \/msg Sauron.*\n2\. \/join #example/u);
  assert.equal(f.reopen().network("Owner", "shared-id").profile.postCommands.length, 2);
  f.run("Owner", "post remove 1");
  assert.deepEqual(f.store.network("Owner", "shared-id").profile.postCommands, ["/join #example"]);
  f.run("Owner", "post clear");
  assert.deepEqual(f.store.network("Owner", "shared-id").profile.postCommands, []);
});
