"use strict";

const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {once} = require("node:events");
const fs = require("node:fs");
const {createServer} = require("node:net");
const {tmpdir} = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const {test} = require("node:test");
const {setTimeout: wait} = require("node:timers/promises");

const preferred = "PrimaryNick";
const firstFallback = "PrimaryNic1";
const secondFallback = "PrimaryNic2";
const legacyNetwork = "00000000-0000-4000-8000-000000000001";
const serviceNetwork = "00000000-0000-4000-8000-000000000005";
const disabledNetwork = "00000000-0000-4000-8000-000000000006";

test("installs and recovers nicknames over simulated IRC sockets", {
  timeout: 75_000,
  skip: !process.env.THELOUNGE_TEST_ROOT && "THELOUNGE_TEST_ROOT is not set",
}, async (t) => {
  const setup = process.env.THELOUNGE_TEST_ROOT;
  assert.ok(setup, "Set THELOUNGE_TEST_ROOT to an installed copy of The Lounge 4.5.2.");
  const root = path.resolve(setup);
  const plugin = path.resolve(__dirname, "..");
  const profile = fs.mkdtempSync(path.join(tmpdir(), "thelounge-nickreclaim-"));
  const userPath = path.join(profile, "users", "test.json");
  const previousDirectory = process.cwd();
  const wire = [];
  const controlWire = [];
  const peers = [];
  let reclaimFree = false;
  let manualBlocked = false;
  let client;
  let packageWatcher;
  let server;

  t.after(() => {
    client?.save.cancel();
    for (const network of client?.networks || []) {
      network.irc.connection.auto_reconnect = false;
    }

    for (const socket of peers) {
      socket.destroy();
    }

    server?.close();
    packageWatcher?.close();
    process.chdir(previousDirectory);
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  });

  async function until(predicate, description, ms = 16_000) {
    const end = Date.now() + ms;

    while (Date.now() < end) {
      if (predicate()) {
        return;
      }

      await wait(20);
    }

    assert.fail(description + " | NICK commands: " + JSON.stringify(wire));
  }

  process.chdir(root);
  fs.mkdirSync(path.dirname(userPath));
  fs.mkdirSync(path.join(profile, "packages"));
  fs.writeFileSync(path.join(profile, "config.js"), "module.exports = {public: false};");
  fs.writeFileSync(path.join(profile, "packages", "package.json"), '{"private":true,"dependencies":{}}');
  execFileSync(process.execPath, ["index.js", "install", "file:" + plugin], {
    cwd: root,
    env: {...process.env, THELOUNGE_HOME: profile},
    stdio: "inherit",
    timeout: 15_000
  });
  const storage = path.join(profile, "packages", "thelounge-plugin-nickreclaim");
  fs.mkdirSync(storage, {recursive: true});
  const configFile = path.join(storage, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({networks: {[legacyNetwork]: {enabled: true}}}));

  const Config = require(path.join(root, "dist/server/config.js")).default;
  const packageLoader = require(path.join(root, "dist/server/plugins/packages/index.js")).default;
  const Manager = require(path.join(root, "dist/server/clientManager.js")).default;
  Config.setHome(profile);
  const watch = fs.watch;
  const captureWatch = t.mock.method(fs, "watch", (...args) => {
    packageWatcher = watch(...args);
    return packageWatcher;
  });

  try {
    packageLoader.loadPackages();
  } finally {
    captureWatch.mock.restore();
  }

  assert.ok(packageLoader.getPackage("thelounge-plugin-nickreclaim"));

  server = createServer((socket) => {
    peers.push(socket);
    const connection = peers.length;
    let active;
    let candidate;
    let hasUser = false;
    const write = (line) => socket.write(line + "\r\n");
    const register = () => {
      if (!hasUser || !candidate || active) return;
      active = candidate;
      write(`:irc.test 001 ${active} :Welcome`);
      const monitor = connection === 5 ? " MONITOR=10" : "";
      write(`:irc.test 005 ${active} NICKLEN=11 CASEMAPPING=rfc1459${monitor} :are supported`);
    };

    readline.createInterface({input: socket}).on("line", (line) => {
      const [command, nick, target] = line.split(" ");
      if (command === "CAP" && nick === "LS") {
        write(":irc.test CAP * LS :");
      } else if (command === "USER") {
        hasUser = true;
        register();
      } else if (command === "PING") {
        write(":irc.test PONG irc.test " + nick);
      } else if (command === "MONITOR" || command === "PRIVMSG" || command === "WHOIS") {
        controlWire.push({connection, line});
        if (command === "MONITOR" && nick === "L") {
          write(`:irc.test 733 ${active} :End of MONITOR list`);
        } else if (command === "MONITOR" && nick === "+") {
          write(`:irc.test 730 ${active} :${target}!other@local`);
        } else if (line === "PRIVMSG NickServ :REGAIN ServiceNick") {
          write(`:NickServ!services@irc.test NOTICE ${active} :Your nickname was recovered`);
        }
      } else if (command === "NICK") {
        wire.push({connection, nick});
        if ((connection > 1 && nick === preferred && !reclaimFree)
            || (nick === "Manual" && manualBlocked)
            || (connection === 5 && nick === "ServiceNick")
            || (connection === 6 && nick === "Disabled")) {
          write(`:irc.test 433 ${active || "*"} ${nick} :Nickname in use`);
        } else if (nick === firstFallback) {
          write(`:irc.test 437 ${active || "*"} ${nick} :Nickname temporarily unavailable`);
        } else if (active) {
          write(`:${active}!test@local NICK :${nick}`);
          active = nick;
        } else {
          candidate = nick;
          register();
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  fs.writeFileSync(userPath, JSON.stringify({
    password: "unused-test-password",
    log: false,
    networks: [{uuid: legacyNetwork, host: "127.0.0.1", port: server.address().port, nick: preferred}]
  }));
  const manager = new Manager();
  manager.sockets = {in: () => ({emit() {}})};
  manager.identHandler = {addSocket() {return 1;}, removeSocket() {}};
  client = manager.loadUser("test");
  const [network] = client.networks;
  const run = (connection, text) => {
    const lobby = connection.getLobby();
    const before = lobby.messages.length;
    client.inputLine({target: lobby.id, text});
    return lobby.messages.slice(before).map((message) => message.text).join("\n");
  };
  assert.match(run(network, "/nickreclaim status"), /enabled=on \(network\)/u);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile)).networks, {});
  await until(() => network.irc.connection.registered, "first registration");
  assert.deepEqual(wire, [{connection: 1, nick: preferred}]);

  // irc-framework only retries sockets that were registered for five seconds.
  network.irc.connection.registered -= 6_000;
  network.irc.connection.calculateExponentialBackoff = () => 50;
  peers[0].destroy();
  await until(() => network.nick === secondFallback, "second fallback registered");
  assert.deepEqual(wire.map(({nick}) => nick), [preferred, preferred, firstFallback, secondFallback]);
  assert.equal(network.export().nick, preferred);
  await until(() => JSON.parse(fs.readFileSync(userPath)).networks[0].nick === preferred, "preferred nick persisted");

  // Disconnect while temporarily renamed. The very next registration must
  // start with the preferred nick again and the same bounded fallback list.
  network.irc.connection.registered -= 6_000;
  peers[1].destroy();
  await until(() => wire.filter(({connection}) => connection === 3).length === 3
    && network.irc.connection.registered, "third registration");
  assert.deepEqual(wire.filter(({connection}) => connection === 3).map(({nick}) => nick),
    [preferred, firstFallback, secondFallback]);

  await until(() => wire.filter(({connection, nick}) => connection === 3 && nick === preferred).length === 2,
    "first reclaim must run while the nick is still busy", 17_000);
  assert.equal(network.nick, secondFallback);
  reclaimFree = true;
  // No QUIT or NICK event for the other user is ever sent by this server.
  await until(() => network.nick === preferred, "automatic reclaim without QUIT", 32_000);
  assert.equal(network.export().nick, preferred);

  client.inputLine({target: network.getLobby().id, text: "/nick Manual"});
  await until(() => network.nick === "Manual", "manual command acknowledged");
  assert.equal(network.export().nick, "Manual");
  await until(() => JSON.parse(fs.readFileSync(userPath)).networks[0].nick === "Manual", "manual nick persisted");

  manualBlocked = true;
  network.irc.connection.registered -= 6_000;
  peers[2].destroy();
  await until(() => network.nick === "Manual1", "manual preference used on reconnect");
  assert.equal(network.export().nick, "Manual");
  manualBlocked = false;
  peers[3].write(":Manual!other@local QUIT :gone\r\n");
  await until(() => network.nick === "Manual", "observed QUIT should expedite reclaim", 3_000);

  network.irc.connection.auto_reconnect = false;
  peers[3].destroy();
  await until(() => !network.irc.connected, "disconnect before offline /nick");
  run(network, "/nickreclaim network set preferred Offline");
  assert.equal(network.export().nick, "Offline");

  client.connectToNetwork({
    uuid: serviceNetwork, host: "127.0.0.1", port: server.address().port, nick: "ServiceNick", userDisconnected: true,
  });
  const assisted = client.networks.at(-1);
  assert.match(run(assisted, "/nickreclaim global status"), /Administrators test/u);
  assert.match(run(assisted, "/nickreclaim global set alternate ServiceAlt"), /Saved global settings/u);
  assert.match(run(assisted, "/nickreclaim status"), /alternate=ServiceAlt \(inherited\)/u);
  assert.match(run(assisted, "/nickreclaim network set alternate LocalAlt"), /Saved network settings/u);
  assert.match(run(assisted, "/nickreclaim status"), /alternate=LocalAlt \(network\)/u);
  run(assisted, "/nickreclaim network unset alternate");
  for (const [key, value] of Object.entries({
    "nickserv.enabled": "on",
    "nickserv.host": "127.0.0.1",
    "nickserv.account": "owner",
    "nickserv.nick": "ServiceNick",
    "nickserv.method": "release-regain",
    "nickserv.target": "NickServ",
  })) {
    assert.match(run(assisted, `/nickreclaim network set ${key} ${value}`), /Saved network settings/u);
  }
  assert.match(run(assisted, "/nickreclaim status"), /NickServ profile is complete/u);
  run(assisted, "/connect");
  const commands = () => controlWire.filter((entry) => entry.connection === 5).map((entry) => entry.line);
  await until(() => commands().includes("MONITOR + ServiceNick"), "MONITOR subscription");
  peers[4].write(":NickServ!fake@other 900 ServiceAlt ServiceAlt!test@local owner :Forged login\r\n");
  await wait(100);
  assert.ok(!commands().some((line) => line.startsWith("PRIVMSG")));
  peers[4].write(":irc.test 900 ServiceAlt ServiceAlt!test@local owner :Logged in\r\n");
  await until(() => commands().includes("PRIVMSG NickServ :REGAIN ServiceNick"), "NickServ procedure");
  assert.deepEqual(commands().filter((line) => line.startsWith("PRIVMSG")), [
    "PRIVMSG NickServ :RELEASE ServiceNick",
    "PRIVMSG NickServ :REGAIN ServiceNick",
  ]);
  peers[4].write(":irc.test 731 ServiceAlt :ServiceNick\r\n");
  await wait(100);
  assert.equal(assisted.nick, "ServiceAlt");
  assert.deepEqual(wire.filter(({connection}) => connection === 5).map(({nick}) => nick), ["ServiceNick", "ServiceAlt"]);
  peers[4].write(":ServiceAlt!test@local NICK :ServiceNick\r\n");
  await until(() => assisted.nick === "ServiceNick" && commands().includes("MONITOR - ServiceNick"),
    "self NICK confirmation and MONITOR cleanup");

  client.connectToNetwork({
    uuid: disabledNetwork, host: "127.0.0.1", port: server.address().port, nick: "Disabled", userDisconnected: true,
  });
  const disabled = client.networks.at(-1);
  assert.match(run(disabled, "/nickreclaim network off"), /Saved network settings/u);
  assert.match(run(disabled, "/nickreclaim status"), /recovery=off/u);
  assert.match(run(assisted, "/nickreclaim status"), /recovery=on/u);
  run(disabled, "/connect");
  await until(() => /^Disabled\d$/u.test(disabled.nick), "native fallback on a disabled network");
  assert.equal(disabled.export().nick, disabled.nick);
  assert.deepEqual(wire.filter(({connection}) => connection === 6).map(({nick}) => nick), ["Disabled", disabled.nick]);
  run(assisted, "/nickreclaim global off");
  assert.match(run(assisted, "/nickreclaim status"), /recovery=off/u);
  run(assisted, "/nickreclaim network on");
  assert.match(run(assisted, "/nickreclaim status"), /recovery=on/u);
  assert.match(run(assisted, "/nickreclaim status"), /NickServ profile is complete/u);
  assert.match(run(disabled, "/nickreclaim status"), /recovery=off/u);
  run(assisted, "/nickreclaim network unset enabled");
  assert.match(run(assisted, "/nickreclaim status"), /recovery=off/u);
  run(assisted, "/nickreclaim global on");
  assert.match(run(assisted, "/nickreclaim status"), /recovery=on/u);
  assert.match(run(disabled, "/nickreclaim status"), /recovery=off/u);
});
