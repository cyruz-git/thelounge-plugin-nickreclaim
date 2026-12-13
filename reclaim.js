"use strict";

const {isDeepStrictEqual} = require("node:util");
const {isNick} = require("./config");

const initialDelay = 15_000;
const maximumDelay = 300_000;
const serviceTimeout = 10_000;
const fallbackLimit = 8;
const namedNickErrors = new Set(["432", "433", "436", "437", "438"]);
const timerNames = ["retryTimer", "registrationTimer", "serviceTimer"];

function isServerMessage(message) {
  return Boolean(message.prefix) && !/[!@]/u.test(message.prefix);
}

function retryDelay(reason) {
  const duration = /\b(\d{1,4})\s*(seconds?|secs?|minutes?|mins?)\b/iu.exec(reason);
  return duration ? Number(duration[1]) * (/^m/iu.test(duration[2]) ? 60_000 : 1000) : 60_000;
}

function trimNick(nick, maxBytes) {
  let result = "";
  let bytes = 0;
  for (const character of nick) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) {
      break;
    }
    result += character;
  }
  return result;
}

function attach(network, profile = {}, report, runCommand) {
  const irc = network.irc;
  function equal(a, b) {
    if (typeof a !== "string" || typeof b !== "string") {
      return false;
    }

    // This irc-framework version only recognizes the older spelling,
    // strict-rfc1459. In strict mode, ^ and ~ must stay distinct.
    if (irc.network.options.CASEMAPPING === "rfc1459-strict" && /[~^]/u.test(a + b)) {
      return irc.caseCompare(a.replace(/\^/gu, "\x01"), b.replace(/\^/gu, "\x01"));
    }

    return irc.caseCompare(a, b);
  }
  let preferred = network.nick;
  let session;
  let lastNickLength;
  let pluginNick = false;
  let editing = false;

  function reset() {
    for (const name of timerNames) {
      clearTimeout(session?.[name]);
    }

    session = {
      delay: initialDelay,
      cooldown: 0,
      lastAttempt: -Infinity,
      attempted: [],
      manual: [],
      fallbackIndex: 0,
    };
  }
  reset();

  function cancel(name) {
    clearTimeout(session[name]);
    session[name] = undefined;
  }

  function after(name, wait, callback) {
    cancel(name);
    const active = session;
    active[name] = setTimeout(() => {
      if (session === active) {
        active[name] = undefined;
        callback();
      }
    }, wait);
    active[name].unref?.();
  }

  function sendNick(nick) {
    pluginNick = true;
    try {
      irc.changeNick(nick);
    } finally {
      pluginNick = false;
    }
  }

  function wantsReclaim() {
    return profile.enabled !== false && irc.connected && !irc.connection.requested_disconnect && session.current
      && !session.suspended && isNick(preferred) && !equal(session.current, preferred);
  }

  function configuredService() {
    const service = profile.nickServ;
    if (service?.host === session.host && service?.host === network.host?.toLowerCase()
        && equal(service?.nick, preferred)) {
      return service;
    }
  }

  function finishService() {
    cancel("serviceTimer");
    scheduleRetry(0);
  }

  function startService() {
    const service = configuredService();
    if (!service || session.serviceUsed || session.automatic || session.manual.length
        || Date.now() < session.cooldown
        || !equal(session.account, service.account)) {
      return false;
    }

    session.serviceUsed = true;
    session.recoveryRequested = true;
    cancel("retryTimer");
    // A notice can be localized or refer to another request. Only an actual
    // change of our own IRC nick completes a service recovery.
    after("serviceTimer", serviceTimeout, () => scheduleRetry(0));
    for (const command of service.commands) {
      irc.raw("PRIVMSG", service.target, `${command} ${preferred}`);
    }
    return true;
  }

  function scheduleRetry(wait = session.delay, replace = false) {
    if (!wantsReclaim() || session.serviceTimer || (session.retryTimer && !replace)) {
      return;
    }

    const now = Date.now();
    const when = Math.max(now + wait, session.cooldown, session.lastAttempt + initialDelay,
      session.manual.at(-1)?.waitUntil ?? 0);

    after("retryTimer", when - now, () => {
      if (!wantsReclaim()) {
        return;
      }

      session.automatic = undefined;
      if (startService()) {
        return;
      }

      session.automatic = preferred;
      session.recoveryRequested = true;
      session.lastAttempt = Date.now();
      sendNick(preferred);
      session.delay = Math.min(session.delay * 2, maximumDelay);
      scheduleRetry(regularDelay());
    });
  }

  function regularDelay() {
    return session.monitor?.online ? maximumDelay : session.delay;
  }

  function stopMonitor() {
    if (session.monitor?.owned && irc.connected) {
      irc.raw("MONITOR", "-", session.monitor.nick);
    }
    session.monitor = undefined;
  }

  function stopReclaim() {
    cancel("retryTimer");
    cancel("serviceTimer");
    stopMonitor();
    session.automatic = undefined;
    session.delay = initialDelay;
  }

  function reconcile() {
    if (!wantsReclaim()) {
      stopReclaim();
      return;
    }

    if (session.monitorSupported && !session.monitor) {
      // Check the list before adding a subscription so we only remove our own.
      session.monitor = {nick: preferred, listing: true};
      irc.raw("MONITOR", "L");
    }

    if (startService()) {
      return;
    }

    if (configuredService() && !session.serviceUsed && !session.account && !session.whois) {
      session.whois = session.current;
      irc.raw("WHOIS", session.whois);
    }

    scheduleRetry(regularDelay());
  }

  function released(nick) {
    if (equal(nick, preferred)) {
      if (session.monitor) {
        session.monitor.online = false;
      }
      scheduleRetry(0, true);
    }
  }

  function selectNick(nick) {
    stopReclaim();
    session.recoveryRequested = false;
    preferred = nick;
    session.suspended = false;
    reconcile();
  }

  function confirmNick(nick) {
    const request = session.manual.findIndex((entry) => equal(entry.nick, nick));
    if (request === -1) {
      reconcile();
    } else {
      session.manual.splice(0, request + 1);
      selectNick(nick);
    }
  }

  // The live nickname belongs in the UI and channel state. Save the preferred
  // nickname in The Lounge's normal user file so a restart keeps the preference.
  const exportNetwork = network.export;
  network.export = function (...args) {
    const saved = exportNetwork.apply(this, args);
    if (profile.enabled !== false) {
      saved.nick = preferred;
    }
    return saved;
  };

  const setNick = network.setNick;
  network.setNick = function (nick) {
    setNick.call(this, nick);
    if (profile.enabled === false) {
      preferred = nick;
    } else if (!editing && !irc.connected && isNick(nick)) {
      selectNick(nick);
    }
  };

  const editNetwork = network.edit;
  network.edit = function (client, settings) {
    const changed = isNick(settings.nick) && settings.nick !== this.nick;
    editing = true;
    try {
      editNetwork.call(this, client, settings);
    } finally {
      editing = false;
    }

    if (changed && !irc.connected && this.nick === settings.nick) {
      selectNick(settings.nick);
    }
  };

  function registerWithFallback(reason) {
    const length = lastNickLength?.host === session.host ? lastNickLength.value : 9;
    const alternate = profile.alternate;

    function tryCandidate(candidate) {
      if (!isNick(candidate) || session.attempted.some((nick) => equal(nick, candidate))) {
        return false;
      }
      session.attempted.push(candidate);
      session.registration = candidate;
      sendNick(candidate);
      return true;
    }

    // A configured alternative is tried verbatim. On a first connection the
    // server may only announce its real NICKLEN after accepting a nickname.
    if (tryCandidate(alternate)) {
      return;
    }

    while (session.fallbackIndex < fallbackLimit) {
      const index = session.fallbackIndex++;
      const candidate = length === 1
        ? "abcdefgh"[index]
        : (trimNick(preferred, length - 1) || "n") + (index + 1);
      if (tryCandidate(candidate)) {
        return;
      }
    }

    if (!session.exhausted) {
      session.exhausted = true;
      report(`No fallback nickname could be registered. ${reason}`);
    }
  }

  function rejectNick(command, params) {
    const [recipient, target] = params;
    const reason = (params.at(-1) || "The server rejected the nickname.").slice(0, 240);
    const named = namedNickErrors.has(command);
    const restriction = command === "447" || (command === "435" && /\bnick(?:name)?\b/iu.test(reason));
    if ((!named && !restriction) || (session.current
        && recipient !== "*" && !equal(recipient, session.current))) {
      return false;
    }

    const permanent = command === "432" || restriction
      || (command === "437" && /\b(?:banned|forbidden|prohibited|reserved for)\b/iu.test(reason)
        && !/\btemporar/iu.test(reason));

    const manualRequest = named
      ? session.manual.findIndex((entry) => equal(target, entry.nick))
      : (session.manual.length ? 0 : -1);

    if (!session.current && named && session.attempted.some((nick) => equal(target, nick))) {
      if (manualRequest !== -1 && command !== "438") {
        session.manual.splice(manualRequest, 1);
      }

      if (!equal(target, session.registration) || (session.exhausted && manualRequest === -1)) {
        return true;
      }

      if (command === "438") {
        const rejected = session.registration;
        session.registrationDelay = Math.max(
          retryDelay(reason), Math.min((session.registrationDelay || initialDelay) * 2, maximumDelay)
        );
        after("registrationTimer", session.registrationDelay, () => {
          if (!session.current && irc.connected && equal(rejected, session.registration)) {
            sendNick(rejected);
          }
        });
      } else {
        if (permanent && equal(target, preferred)) {
          session.suspended = true;
          report(`Automatic nickname recovery paused for ${preferred}. ${reason}`);
        }
        registerWithFallback(reason);
      }
      return true;
    }

    if (manualRequest !== -1) {
      session.manual.splice(manualRequest, 1);
      if (command === "438") {
        session.cooldown = Math.max(session.cooldown, Date.now() + retryDelay(reason));
      }
      scheduleRetry(regularDelay(), true);
      return false;
    }

    if (!session.automatic || (named && !equal(target, session.automatic))) {
      return false;
    }

    session.automatic = undefined;
    if (permanent) {
      session.suspended = true;
      stopReclaim();
      report(`Automatic nickname recovery paused for ${preferred}. ${reason}`);
    } else if (command === "438") {
      session.cooldown = Math.max(session.cooldown, Date.now() + retryDelay(reason));
      scheduleRetry(regularDelay(), true);
    } else if (startService()) {
      return true;
    }
    return true;
  }

  function handleMonitor(command, params) {
    const monitor = session.monitor;
    if (!monitor) {
      return;
    }

    const matches = (list) => list?.split(",").some((target) => equal(target.split("!")[0], monitor.nick));

    if (command === "732" && monitor.listing && matches(params[1])) {
      monitor.existing = true;
    } else if (command === "733" && monitor.listing) {
      monitor.listing = false;
      if (monitor.existing) {
        irc.raw("MONITOR", "S");
      } else {
        monitor.owned = true;
        irc.raw("MONITOR", "+", monitor.nick);
      }
    } else if ((command === "734" && matches(params[2])) || (command === "421" && params[1] === "MONITOR")) {
      session.monitor = undefined;
      session.monitorSupported = false;
      scheduleRetry(session.delay, true);
    } else if (command === "731" && matches(params[1])) {
      released(monitor.nick);
    } else if (command === "730" && !monitor.online && matches(params[1])) {
      monitor.online = true;
      scheduleRetry(maximumDelay, true);
    }
  }

  function handleServerReply(command, params) {
    if (command === "005") {
      for (const token of params.slice(1, -1)) {
        const match = /^NICKLEN=(\d+)$/u.exec(token);
        if (match && Number(match[1]) > 0) {
          lastNickLength = {host: session.host, value: Number(match[1])};
        }
        if (token === "MONITOR" || token.startsWith("MONITOR=")) {
          session.monitorSupported = true;
        }
        if (token === "-MONITOR") {
          session.monitorSupported = false;
          stopMonitor();
          scheduleRetry(session.delay, true);
        }
      }
      reconcile();
    } else if (command === "900" && params[2]
        && (params[0] === "*" || equal(params[0], session.current ?? session.registration))) {
      session.account = params[2];
      reconcile();
    } else if (command === "901" && equal(params[0], session.current)) {
      session.account = undefined;
      if (session.serviceTimer) {
        finishService();
      }
    } else if (command === "330" && equal(params[0], session.current)
        && equal(params[1], session.current) && equal(params[1], session.whois) && params[2]) {
      session.account = params[2];
      reconcile();
    } else if (session.serviceTimer && (command === "401" || command === "408")
        && equal(params[0], session.current) && equal(params[1], configuredService()?.target)) {
      finishService();
    }

    if (params[0] === "*" || equal(params[0], session.current)) {
      handleMonitor(command, params);
    }
  }

  irc.on("socket close", reset);
  irc.on("socket connected", () => {
    reset();
    session.host = (irc.options.host || network.host)?.toLowerCase();
    session.registration = profile.enabled === false ? irc.user.nick : preferred;
    if (isNick(session.registration)) {
      session.attempted.push(session.registration);
      if (profile.enabled !== false) {
        irc.user.nick = session.registration;
      }
    }
  });

  irc.on("registered", ({nick}) => {
    cancel("registrationTimer");
    session.current = nick;
    confirmNick(nick);
  });

  irc.on("quit", ({nick}) => released(nick));

  irc.on("raw", ({from_server, line}) => {
    if (from_server || pluginNick) {
      return;
    }

    const nick = /^(?:@\S+ +)?NICK +:?([^\s\0,:]+) *$/iu.exec(line)?.[1];
    if (!isNick(nick)) {
      return;
    }

    if (profile.enabled === false) {
      if (!session.current) {
        session.registration = nick;
        if (session.attempted.length < fallbackLimit + 2) {
          session.attempted.push(nick);
        }
      }
      return;
    }

    if (!session.current) {
      cancel("registrationTimer");
      if (!session.sentInitialNick && equal(nick, session.registration)) {
        session.sentInitialNick = true;
        return;
      }
      session.registration = nick;
      session.attempted.push(nick);
    }

    if (session.serviceTimer) {
      cancel("serviceTimer");
    }
    // Keep requests available for late acknowledgements even after the
    // initial grace period expires. A newer acknowledgement supersedes them.
    session.manual.push({nick, waitUntil: Date.now() + initialDelay});
    if (session.manual.length > 16) {
      session.manual.shift();
    }
    scheduleRetry(session.delay, true);
  });

  irc.on("nick", ({nick, new_nick: nextNick}) => {
    if (!equal(nick, session.current)) {
      released(nick);
      return;
    }

    if (!isNick(nextNick)) {
      return;
    }

    const recovered = profile.enabled !== false && !equal(nick, preferred) && equal(nextNick, preferred)
      && session.recoveryRequested
      && !session.manual.some((entry) => equal(entry.nick, nextNick));
    session.current = nextNick;
    if (equal(nextNick, preferred)) {
      session.recoveryRequested = false;
    }
    confirmNick(nextNick);
    if (recovered && runCommand && profile.postCommands?.length) {
      const active = session;
      const recoveredNick = preferred;
      const commands = [...profile.postCommands];
      // Let The Lounge process the server's nickname confirmation first.
      queueMicrotask(() => {
        for (const command of commands) {
          if (session !== active || !irc.connected || irc.connection.requested_disconnect
              || profile.enabled === false || !equal(session.current, recoveredNick)) {
            break;
          }
          runCommand(command);
        }
      });
    }
  });

  irc.use((_, raw) => {
    raw.use((command, message, _line, _irc, next) => {
      if (isServerMessage(message)) {
        handleServerReply(command, message.params);
        if (profile.enabled !== false && rejectNick(command, message.params)) {
          irc.resetPingTimeoutTimer();
          return;
        }
      } else if (command === "ACCOUNT" && message.ident && message.hostname
          && equal(message.nick, session.current)) {
        const [account] = message.params;
        session.account = account === "*" ? undefined : account;
        if (!equal(session.account, configuredService()?.account) && session.serviceTimer) {
          finishService();
        }
        reconcile();
      }
      return next();
    });
  });

  if (irc.connected) {
    // A package can be loaded after a network has already connected.
    session.host = (irc.options.host || network.host)?.toLowerCase();
    session.registration = irc.user.nick;
    if (isNick(session.registration)) {
      session.attempted.push(session.registration);
      session.sentInitialNick = true;
    }
    if (irc.connection.registered) {
      session.current = irc.user.nick;
      session.monitorSupported = Boolean(irc.network.options.MONITOR);
    }
  }

  return {
    status() {
      return {
        preferred: profile.enabled === false ? network.nick : preferred,
        current: session.current,
      };
    },
    update(next) {
      if (isDeepStrictEqual(profile, next)) {
        return;
      }

      const wasDisabled = profile.enabled === false;
      const changedService = !isDeepStrictEqual(profile.nickServ, next.nickServ);
      profile = next;
      if (profile.enabled === false) {
        cancel("registrationTimer");
        session.manual = [];
        stopReclaim();
        return;
      }

      if (wasDisabled) {
        if (isNick(network.keepNick)) {
          preferred = network.keepNick;
        }
        network.keepNick = null;
        session.sentInitialNick = Boolean(session.registration);
      }
      if (changedService) {
        cancel("serviceTimer");
        session.whois = undefined;
      }
      reconcile();
    },
  };
}

module.exports = {attach};
