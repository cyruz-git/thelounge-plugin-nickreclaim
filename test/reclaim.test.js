"use strict";

const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {test} = require("node:test");
const {attach} = require("../reclaim");

const host = "irc.example";
const service = {host, account: "owner", nick: "Primary", target: "NickServ", commands: ["RELEASE", "REGAIN"]};

function simulate(t, profile, preferred = "Primary") {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 1_000_000});
  const sent = [];
  const warnings = [];
  const passed = [];
  const irc = Object.assign(new EventEmitter(), {
    connected: false,
    connection: {},
    options: {host},
    network: {options: {}},
    user: {},
    caseCompare(a, b) {
      function fold(value) {
        const ascii = value.toLowerCase();
        return this.network.options.CASEMAPPING === "ascii" ? ascii
          : ascii.replace(/[\x5b-\x5e]/gu, (character) => String.fromCharCode(character.charCodeAt(0) + 32));
      }
      return fold.call(this, a) === fold.call(this, b);
    },
    raw(...words) {
      sent.push(words);
      this.emit("raw", {line: words.join(" "), from_server: false});
    },
    changeNick(nick) {
      this.raw("NICK", nick);
    },
    use(handler) {
      handler(this, {use: (receive) => { this.receive = receive; }});
    },
    resetPingTimeoutTimer() {},
  });
  const network = {
    host,
    irc,
    nick: preferred,
    export() { return {nick: this.nick}; },
    setNick(nick) { this.nick = nick; },
    edit(_client, {nick}) { this.setNick(nick); },
  };
  const executed = [];
  const controller = attach(network, profile, (message) => warnings.push(message), (command) => executed.push(command));

  function connect() {
    irc.connected = true;
    irc.emit("socket connected");
    irc.changeNick(irc.user.nick);
  }

  function disconnect() {
    irc.connected = false;
    irc.emit("socket close");
  }

  function registered(nick) {
    irc.user.nick = nick;
    irc.emit("registered", {nick});
    network.setNick(nick);
  }

  function receive(command, params, prefix = host) {
    const [, nick, ident, hostname] = /^([^!]+)!([^@]+)@(.+)$/u.exec(prefix) || [];
    irc.receive(command, {params, prefix, nick, ident, hostname}, "", irc, () => passed.push({command, params}));
  }

  function nick(from, to) {
    const self = from === irc.user.nick;
    irc.emit("nick", {nick: from, new_nick: to});
    if (self) {
      irc.user.nick = to;
      network.setNick(to);
    }
  }

  function fallback() {
    connect();
    receive("433", ["*", preferred, "In use"]);
    registered(sent.at(-1)[1]);
  }

  return {
    irc, network, sent, warnings, passed, connect, disconnect, registered, receive, nick, fallback, controller, executed,
    nicks: () => sent.filter(([command]) => command === "NICK").map(([, target]) => target),
    serviceMessages: () => sent.filter(([command]) => command === "PRIVMSG"),
    tick: (milliseconds = 1) => t.mock.timers.tick(milliseconds),
  };
}

test("a free preferred nickname needs no recovery traffic", (t) => {
  const sim = simulate(t);
  sim.connect();
  sim.registered("Primary");
  sim.receive("005", ["Primary", "MONITOR=30", "are supported"]);
  sim.tick(300_000);
  assert.deepEqual(sim.sent, [["NICK", "Primary"]]);
  assert.equal(sim.network.export().nick, "Primary");
});

test("post-recovery commands run once in order after the confirmed self nick change", async (t) => {
  const commands = ["/msg Sauron knock #ant account example", "/join #example"];
  const sim = simulate(t, {postCommands: commands});
  sim.fallback();
  sim.tick(15_000);
  sim.nick("Other", "Primary");
  await Promise.resolve();
  assert.deepEqual(sim.executed, []);
  sim.nick("Primary1", "Primary");
  sim.irc.emit("nick", {nick: "Primary1", new_nick: "Primary"});
  await Promise.resolve();
  assert.deepEqual(sim.executed, commands);
});

test("uses a configured alternate and bounds generated candidates despite stale errors", (t) => {
  const sim = simulate(t, {alternate: "Alternate"});
  sim.connect();
  sim.registered("Primary");
  sim.receive("005", ["Primary", "NICKLEN=5", "are supported"]);
  sim.disconnect();
  sim.connect();
  sim.receive("433", ["*", "Primary", "In use"]);
  sim.receive("433", ["*", "Primary", "Duplicate"]);
  assert.deepEqual(sim.nicks(), ["Primary", "Primary", "Alternate"]);
  sim.receive("432", ["*", "Alternate", "Nickname is too long"]);

  for (let index = 1; index <= 8; index++) {
    assert.equal(sim.nicks().at(-1), "Prim" + index);
    sim.receive("433", ["*", "Prim" + index, "In use"]);
  }

  sim.receive("433", ["*", "Prim8", "Still in use"]);
  assert.equal(sim.nicks().length, 11);
  assert.equal(sim.warnings.length, 1);
  assert.match(sim.warnings[0], /No fallback.*In use/u);
  assert.equal(sim.network.export().nick, "Primary");
});

test("an invalid preferred nick during registration still allows a stable fallback", (t) => {
  const sim = simulate(t, {alternate: "Alternate"});
  sim.connect();
  sim.receive("432", ["*", "Primary", "Reserved for operators"]);
  sim.registered("Alternate");
  sim.tick(300_000);
  assert.deepEqual(sim.nicks(), ["Primary", "Alternate"]);
  assert.match(sim.warnings[0], /paused.*Reserved for operators/u);
});

test("a registration throttle is delayed and an old timer cannot act on a new socket", (t) => {
  const sim = simulate(t);
  sim.connect();
  sim.receive("438", ["*", "Primary", "Wait 70 seconds"]);
  sim.tick(69_999);
  assert.deepEqual(sim.nicks(), ["Primary"]);
  sim.tick();
  assert.deepEqual(sim.nicks(), ["Primary", "Primary"]);
  sim.receive("438", ["*", "Primary", "Wait 70 seconds"]);
  sim.disconnect();
  sim.connect();
  sim.registered("Primary");
  sim.tick(70_000);
  assert.deepEqual(sim.nicks(), ["Primary", "Primary", "Primary"]);
});

test("retries at 15, 30, 60, 120, 240 and then 300 seconds without a release event", (t) => {
  const sim = simulate(t);
  sim.fallback();

  for (const delay of [15, 30, 60, 120, 240, 300, 300]) {
    const before = sim.nicks().length;
    sim.tick(delay * 1000 - 1);
    assert.equal(sim.nicks().length, before);
    sim.tick();
    assert.equal(sim.nicks().length, before + 1);
    assert.equal(sim.nicks().at(-1), "Primary");
    sim.receive("433", ["Primary1", "Primary", "Still in use"]);
    assert.equal(sim.network.nick, "Primary1");
    assert.equal(sim.network.export().nick, "Primary");
  }

  sim.nick("Primary1", "Primary");
  const count = sim.sent.length;
  sim.tick(600_000);
  assert.equal(sim.sent.length, count);
});

test("MONITOR matches the preferred nick, throttles duplicate events, and waits for a self NICK", (t) => {
  const sim = simulate(t, {}, "Prime[");
  sim.fallback();
  sim.receive("005", ["Prime[1", "MONITOR=30", "are supported"]);
  assert.deepEqual(sim.sent.at(-1), ["MONITOR", "L"]);
  sim.receive("733", ["Prime[1", "End of list"]);
  assert.deepEqual(sim.sent.at(-1), ["MONITOR", "+", "Prime["]);
  sim.receive("730", ["Prime[1", "Prime{!other@irc.example"]);
  sim.receive("731", ["*", "SomeoneElse"]);
  sim.receive("731", ["WrongRecipient", "Prime{"]);
  sim.tick(60_000);
  assert.deepEqual(sim.nicks(), ["Prime[", "Prime[1"]);
  sim.receive("731", ["*", "SomeoneElse,PRIME{"]);
  sim.receive("731", ["*", "Prime{"]);
  sim.tick();
  assert.deepEqual(sim.nicks(), ["Prime[", "Prime[1", "Prime["]);
  sim.nick("SomeoneElse", "Prime[");
  assert.equal(sim.network.nick, "Prime[1");
  sim.nick("Prime[1", "Prime[");
  assert.deepEqual(sim.sent.at(-1), ["MONITOR", "-", "Prime["]);
});

test("leaves a pre-existing MONITOR subscription in place", (t) => {
  const sim = simulate(t);
  sim.fallback();
  sim.receive("005", ["Primary1", "MONITOR=30", "are supported"]);
  sim.receive("732", ["Primary1", "Other,primary"]);
  sim.receive("733", ["Primary1", "End of list"]);
  assert.deepEqual(sim.sent.at(-1), ["MONITOR", "S"]);
  sim.receive("731", ["Primary1", "Primary"]);
  sim.tick();
  sim.nick("Primary1", "Primary");
  assert.ok(!sim.sent.some(([command, action]) => command === "MONITOR" && action === "-"));
});

test("a full MONITOR list falls back to retries and ignores subsequent stale notifications", (t) => {
  const sim = simulate(t);
  sim.fallback();
  sim.receive("005", ["Primary1", "MONITOR=1", "are supported"]);
  sim.receive("733", ["Primary1", "End of list"]);
  sim.receive("734", ["Primary1", "1", "Unrelated", "List is full"]);
  sim.receive("734", ["Primary1", "1", "Primary", "List is full"]);
  sim.receive("731", ["Primary1", "Primary"]);
  sim.tick(14_999);
  assert.equal(sim.nicks().length, 2);
  sim.tick();
  assert.equal(sim.nicks().at(-1), "Primary");
});

test("an advertised strict casemap distinguishes caret and tilde", (t) => {
  const sim = simulate(t, {}, "Primary^");
  sim.fallback();
  sim.irc.network.options.CASEMAPPING = "rfc1459-strict";
  sim.receive("005", ["Primary^1", "MONITOR=30", "are supported"]);
  sim.receive("733", ["Primary^1", "End of list"]);
  sim.receive("731", ["Primary^1", "Primary~"]);
  sim.tick(1);
  assert.equal(sim.nicks().length, 2);
  sim.receive("731", ["Primary^1", "primary^"]);
  sim.tick();
  assert.equal(sim.nicks().length, 3);
});

test("a change throttle takes priority over MONITOR, QUIT and NICK release hints", (t) => {
  const sim = simulate(t);
  sim.fallback();
  sim.receive("005", ["Primary1", "MONITOR=30", "are supported"]);
  sim.receive("733", ["Primary1", "End of list"]);
  sim.receive("731", ["Primary1", "Primary"]);
  sim.tick();
  sim.receive("438", ["Primary1", "Primary", "Please wait 2 minutes"]);
  sim.irc.emit("quit", {nick: "Primary"});
  sim.nick("Primary", "Other");
  sim.receive("731", ["Primary1", "Primary"]);
  sim.tick(119_999);
  assert.equal(sim.nicks().length, 3);
  sim.tick();
  assert.equal(sim.nicks().length, 4);
});

test("a temporary reservation retries, then an explicit restriction pauses recovery", (t) => {
  const sim = simulate(t);
  sim.fallback();
  sim.tick(15_000);
  sim.receive("437", ["Primary1", "Primary", "Nickname temporarily reserved"]);
  sim.tick(30_000);
  assert.equal(sim.nicks().length, 4);
  sim.receive("447", ["Primary1", "Cannot change nickname while on #restricted (+N)"]);
  sim.irc.emit("quit", {nick: "Primary"});
  sim.tick(600_000);
  assert.equal(sim.nicks().length, 4);
  assert.match(sim.warnings[0], /paused.*#restricted/u);
});

test("NickServ sends one configured sequence after verified login and waits for the real nick change", (t) => {
  const sim = simulate(t, {nickServ: service});
  sim.connect();
  sim.receive("900", ["*", "Primary!user@host", "OWNER", "Logged in"]);
  sim.receive("433", ["*", "Primary", "In use"]);
  sim.registered("Primary1");
  assert.deepEqual(sim.serviceMessages(), [
    ["PRIVMSG", "NickServ", "RELEASE Primary"], ["PRIVMSG", "NickServ", "REGAIN Primary"],
  ]);
  sim.receive("900", ["Primary1", "Primary1!user@host", "owner", "Logged in"]);
  sim.receive("NOTICE", ["Primary1", "Your nick was recovered"], "NickServ!anyone@elsewhere");
  sim.irc.emit("quit", {nick: "Primary"});
  sim.tick(9000);
  assert.equal(sim.nicks().length, 2);
  assert.equal(sim.network.nick, "Primary1");
  sim.nick("Primary1", "Primary");
  sim.tick(60_000);
  assert.equal(sim.nicks().length, 2);
  assert.equal(sim.serviceMessages().length, 2);
});

test("only a self WHOIS for the configured account can unlock NickServ after registration", (t) => {
  const sim = simulate(t, {nickServ: {...service, commands: ["RECOVER"]}});
  sim.fallback();
  assert.deepEqual(sim.sent.at(-1), ["WHOIS", "Primary1"]);
  sim.receive("330", ["Primary1", "SomeoneElse", "owner", "is logged in"]);
  sim.receive("330", ["Primary1", "Primary1", "someoneElse", "is logged in"]);
  sim.receive("900", ["Primary1", "Primary1!user@host", "owner", "Forged"], "NickServ!fake@host");
  assert.equal(sim.serviceMessages().length, 0);
  sim.receive("330", ["Primary1", "Primary1", "owner", "is logged in"]);
  assert.deepEqual(sim.serviceMessages(), [["PRIVMSG", "NickServ", "RECOVER Primary"]]);
  sim.tick(10_000);
  assert.equal(sim.nicks().at(-1), "Primary");
  sim.receive("433", ["Primary1", "Primary", "Still in use"]);
  sim.tick(30_000);
  assert.equal(sim.serviceMessages().length, 1);
});

test("GHOST requires the verified account and retries NICK after the session is released", async (t) => {
  const command = "/join #example";
  const sim = simulate(t, {nickServ: {...service, commands: ["GHOST"]}, postCommands: [command]});
  sim.fallback();
  sim.receive("900", ["Primary1", "Primary1!user@host", "someoneElse", "Logged in"]);
  assert.deepEqual(sim.serviceMessages(), []);
  sim.receive("900", ["Primary1", "Primary1!user@host", "owner", "Logged in"]);
  assert.deepEqual(sim.serviceMessages(), [["PRIVMSG", "NickServ", "GHOST Primary"]]);
  sim.irc.emit("quit", {nick: "Primary"});
  sim.tick(10_000);
  assert.equal(sim.nicks().at(-1), "Primary");
  assert.deepEqual(sim.executed, []);
  sim.nick("Primary1", "Primary");
  await Promise.resolve();
  assert.deepEqual(sim.executed, [command]);
  assert.equal(sim.serviceMessages().length, 1);
});

test("a missing service resumes direct NICK and a reconnect clears the verified account", (t) => {
  const sim = simulate(t, {nickServ: {...service, commands: ["REGAIN"]}});
  sim.fallback();
  sim.receive("900", ["Primary1", "Primary1!user@host", "owner", "Logged in"]);
  sim.receive("401", ["Primary1", "SomeoneElse", "No such nick"]);
  sim.tick(1000);
  assert.equal(sim.nicks().length, 2);
  sim.receive("401", ["Primary1", "NickServ", "No such nick"]);
  sim.tick();
  assert.equal(sim.nicks().length, 3);
  sim.disconnect();
  sim.fallback();
  sim.receive("904", ["Primary1", "SASL authentication failed"]);
  sim.tick(15_000);
  assert.equal(sim.serviceMessages().length, 1);
  assert.equal(sim.nicks().at(-1), "Primary");
});

test("an authenticated socket cannot use NickServ outside its configured host and nickname", (t) => {
  const sim = simulate(t, {nickServ: service}, "Different");
  sim.fallback();
  sim.receive("900", ["Different1", "Different1!user@host", "owner", "Logged in"]);
  assert.equal(sim.serviceMessages().length, 0);
  sim.disconnect();
  sim.network.setNick("Primary");
  sim.network.host = sim.irc.options.host = "irc.other.example";
  sim.connect();
  sim.receive("433", ["*", "Primary", "In use"]);
  sim.registered("Primary1");
  sim.receive("900", ["Primary1", "Primary1!user@host", "owner", "Logged in"]);
  assert.equal(sim.serviceMessages().length, 0);
});

test("a delayed self ACCOUNT update cannot start NickServ recovery during a server cooldown", (t) => {
  const sim = simulate(t, {nickServ: {...service, commands: ["REGAIN"]}});
  sim.fallback();
  sim.tick(15_000);
  sim.receive("438", ["Primary1", "Primary", "Wait 70 seconds"]);
  sim.receive("ACCOUNT", ["owner"], "OtherNick!other@irc.example");
  assert.equal(sim.serviceMessages().length, 0);
  sim.receive("ACCOUNT", ["owner"], "Primary1!self@irc.example");
  sim.irc.emit("quit", {nick: "Primary"});
  sim.tick(69_999);
  assert.equal(sim.serviceMessages().length, 0);
  sim.tick();
  assert.deepEqual(sim.serviceMessages(), [["PRIVMSG", "NickServ", "REGAIN Primary"]]);
});

test("manual changes take priority and only a confirmed change replaces the preferred nick", (t) => {
  const sim = simulate(t, {nickServ: service});
  sim.fallback();
  sim.receive("900", ["Primary1", "Primary1!user@host", "owner", "Logged in"]);
  sim.irc.changeNick("Rejected");
  sim.receive("433", ["Primary1", "Rejected", "In use"]);
  assert.equal(sim.network.export().nick, "Primary");
  assert.equal(sim.passed.at(-1).command, "433");
  sim.irc.changeNick("Manual");
  sim.irc.emit("quit", {nick: "Primary"});
  sim.tick(14_999);
  assert.equal(sim.nicks().at(-1), "Manual");
  sim.nick("Primary1", "Manual");
  assert.equal(sim.network.export().nick, "Manual");

  // A service reply sent before the manual change may still rename this socket.
  // It must not replace the new preference or affect the next connection.
  sim.nick("Manual", "Primary");
  assert.equal(sim.network.export().nick, "Manual");
  sim.disconnect();
  sim.connect();
  sim.registered("Manual");
  sim.tick(300_000);
  assert.equal(sim.nicks().at(-1), "Manual");
  sim.disconnect();
  sim.network.setNick("Offline");
  sim.connect();
  assert.equal(sim.nicks().at(-1), "Offline");
});

test("preserves confirmed manual changes even when replies are delayed or another request is pending", (t) => {
  const sim = simulate(t);
  sim.fallback();
  sim.irc.changeNick("First");
  sim.irc.changeNick("Second");
  sim.nick("Primary1", "First");
  assert.equal(sim.network.export().nick, "First");
  sim.receive("433", ["First", "Second", "In use"]);
  assert.equal(sim.network.export().nick, "First");
  sim.irc.changeNick("Delayed");
  sim.tick(45_000);
  sim.nick("First", "Delayed");
  assert.equal(sim.network.export().nick, "Delayed");
  sim.tick(600_000);
  assert.equal(sim.nicks().at(-1), "Delayed");
});

test("repeated disconnects leave no old retry or NickServ timers behind", (t) => {
  const sim = simulate(t, {alternate: "Alternate", nickServ: {...service, commands: ["REGAIN"]}});
  for (let connection = 0; connection < 50; connection++) {
    sim.fallback();
    sim.receive("005", ["Alternate", "MONITOR=30", "are supported"]);
    sim.receive("733", ["Alternate", "End of list"]);
    sim.receive("731", ["Alternate", "Primary"]);
    if (connection % 2 === 0) {
      sim.receive("900", ["Alternate", "Alternate!user@host", "owner", "Logged in"]);
    }

    sim.disconnect();
    const before = sim.sent.length;
    sim.tick(300_000);
    assert.equal(sim.sent.length, before, `stale recovery after connection ${connection + 1}`);
    assert.equal(sim.network.export().nick, "Primary");
  }

  assert.equal(sim.serviceMessages().length, 25);
  assert.deepEqual(sim.nicks(), Array.from({length: 50}, () => ["Primary", "Alternate"]).flat());
});

test("live disable cancels pending recovery and live enable can resume on the same connection", (t) => {
  const profile = {enabled: true, nickServ: {...service, commands: ["REGAIN"]}};
  const sim = simulate(t, profile);
  sim.fallback();
  sim.receive("005", ["Primary1", "MONITOR=30", "are supported"]);
  sim.receive("733", ["Primary1", "End of list"]);
  sim.receive("900", ["Primary1", "Primary1!user@host", "owner", "Logged in"]);
  assert.equal(sim.serviceMessages().length, 1);
  sim.controller.update({enabled: false});
  assert.deepEqual(sim.sent.at(-1), ["MONITOR", "-", "Primary"]);
  sim.receive("731", ["Primary1", "Primary"]);
  sim.tick(300_000);
  assert.deepEqual(sim.nicks(), ["Primary", "Primary1"]);
  sim.controller.update(profile);
  sim.tick(15_000);
  assert.deepEqual(sim.nicks(), ["Primary", "Primary1", "Primary"]);
  assert.equal(sim.serviceMessages().length, 1);
  sim.nick("Primary1", "Primary");
  assert.equal(sim.network.export().nick, "Primary");
});

test("enabling recovery adopts the native preferred nick if The Lounge is already trying to keep it", (t) => {
  const sim = simulate(t, {enabled: false});
  sim.connect();
  sim.irc.changeNick("Primary4");
  sim.registered("Primary4");
  sim.network.keepNick = "Primary";
  sim.controller.update({enabled: true});
  assert.equal(sim.network.keepNick, null);
  assert.equal(sim.controller.status().preferred, "Primary");
  sim.tick(15_000);
  assert.equal(sim.nicks().at(-1), "Primary");
});
