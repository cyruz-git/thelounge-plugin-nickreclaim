"use strict";

const {randomUUID} = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const serviceMethods = new Map([
  ["regain", ["REGAIN"]],
  ["release-regain", ["RELEASE", "REGAIN"]],
  ["recover", ["RECOVER"]],
  ["ghost", ["GHOST"]],
]);

const defaults = Object.freeze({"enabled": true, "nickserv.enabled": false, "nickserv.target": "NickServ"});
const settingNames = [
  "enabled", "alternate", "nickserv.enabled", "nickserv.host", "nickserv.account",
  "nickserv.nick", "nickserv.method", "nickserv.target",
];

function isNick(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 100
    && !/^[#&+]/u.test(value) && !/[\x00-\x20\x7f\s,:!@]/u.test(value);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isToken(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 255
    && !/[\x00-\x20\x7f\s]/u.test(value);
}

const settingValidators = new Map([
  ["enabled", (value) => typeof value === "boolean"],
  ["alternate", isNick],
  ["nickserv.enabled", (value) => typeof value === "boolean"],
  ["nickserv.host", isToken],
  ["nickserv.account", (value) => isToken(value) && value !== "*"],
  ["nickserv.nick", isNick],
  ["nickserv.method", (value) => serviceMethods.has(value)],
  ["nickserv.target", isNick],
]);

function isPostCommand(value) {
  return typeof value === "string" && /^\/[a-z][a-z0-9-]*(?: |$)/iu.test(value)
    && !/[\x00-\x1f\x7f]/u.test(value) && !/^\/nickreclaim(?: |$)/iu.test(value);
}

function settingValue(key, input) {
  const validate = settingValidators.get(key);
  if (!validate) {
    throw new Error(`Unknown setting "${key}". Use /nickreclaim help.`);
  }

  let value = input;
  if (key === "enabled" || key === "nickserv.enabled") {
    value = new Map([["on", true], ["off", false], ["true", true], ["false", false]]).get(input.toLowerCase());
  } else if (key === "nickserv.host" || key === "nickserv.method") {
    value = input.toLowerCase();
  }

  if (!validate(value)) {
    throw new Error(`Invalid value for "${key}". Use /nickreclaim help.`);
  }
  return value;
}

function readSettings(value, logger) {
  if (!isObject(value)) {
    throw new Error("Invalid settings object.");
  }

  const settings = Object.fromEntries(settingNames.flatMap((key) => {
    if (!Object.hasOwn(value, key)) {
      return [];
    }

    if (!settingValidators.get(key)(value[key])) {
      logger.warn(`Ignoring an invalid stored ${key} setting.`);
      return [];
    }
    return [[key, value[key]]];
  }));
  if (Array.isArray(value.postCommands)) {
    settings.postCommands = value.postCommands.filter(isPostCommand);
  }
  return settings;
}

function legacySettings(value, logger) {
  if (!isObject(value)) {
    throw new Error("Invalid legacy network profile.");
  }

  const settings = {};
  for (const key of ["enabled", "alternate"]) {
    if (Object.hasOwn(value, key)) {
      settings[key] = value[key];
    }
  }
  if (isObject(value.nickServ)) {
    settings["nickserv.enabled"] = true;
    for (const key of ["host", "account", "nick", "method", "target"]) {
      if (Object.hasOwn(value.nickServ, key)) {
        settings[`nickserv.${key}`] = value.nickServ[key];
      }
    }
  }
  return readSettings(settings, logger);
}

function readState(value, logger) {
  if (!isObject(value) || !Array.isArray(value.admins ?? []) || !isObject(value.profiles ?? {})
      || !isObject(value.networks ?? {})) {
    throw new Error("Invalid configuration.");
  }

  return {
    defaults: readSettings(value.defaults ?? {}, logger),
    admins: [...new Set((value.admins ?? []).filter(isToken).map((name) => name.toLowerCase()))],
    profiles: Object.fromEntries(Object.entries(value.profiles ?? {}).map(
      ([key, config]) => [key, readSettings(config, logger)]
    )),
    networks: value.networks ?? {},
  };
}

function profileKey(name, id) {
  return JSON.stringify([name?.toLowerCase() ?? null, id]);
}

function runtimeProfile(settings) {
  const active = settings.enabled;
  const profile = {enabled: active, alternate: settings.alternate, postCommands: settings.postCommands};

  if (active && settings["nickserv.enabled"] && settings["nickserv.host"] && settings["nickserv.account"]
      && settings["nickserv.nick"] && settings["nickserv.method"]) {
    profile.nickServ = {
      host: settings["nickserv.host"].toLowerCase(),
      account: settings["nickserv.account"],
      nick: settings["nickserv.nick"],
      target: settings["nickserv.target"],
      commands: serviceMethods.get(settings["nickserv.method"]),
    };
  }
  return profile;
}

function openStore(config, logger) {
  let file;
  let state;
  try {
    file = path.join(config.getPersistentStorageDir(), "config.json");
    try {
      state = readState(JSON.parse(fs.readFileSync(file, "utf8")), logger);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      state = readState({}, logger);
    }
  } catch {
    logger.error("Could not read the nick reclaim configuration. The plugin is inactive.");
    return null;
  }

  function commit(next) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", {flag: "wx", mode: 0o600});
      fs.renameSync(temporary, file);
    } catch (error) {
      try {
        fs.rmSync(temporary, {force: true});
      } catch {
        // Keep the original write error.
      }
      logger.error(`Could not save the nick reclaim configuration (${error.code || "write error"}).`);
      throw new Error("Could not save settings. The previous configuration is still active.");
    }
    state = next;
  }

  return {
    global() {
      return {...defaults, ...state.defaults};
    },
    network(name, id) {
      const global = this.global();
      const overrides = state.profiles[profileKey(name, id)] ?? {};
      const settings = {...global, ...overrides};
      return {overrides, settings, profile: runtimeProfile(settings)};
    },
    migrate(name, id) {
      if (typeof name !== "string" || !id || !Object.hasOwn(state.networks, id)) {
        return;
      }
      const next = structuredClone(state);
      const key = profileKey(name, id);
      next.profiles[key] ??= legacySettings(next.networks[id], logger);
      delete next.networks[id];
      commit(next);
    },
    admins() {
      return [...state.admins];
    },
    change({name, id, key, value, reset = false, admins}) {
      const next = structuredClone(state);
      const scope = id === undefined ? "defaults" : profileKey(name, id);
      const settings = id === undefined ? next.defaults : (next.profiles[scope] ??= {});

      if (reset) {
        if (id === undefined) {
          next.defaults = {};
        } else {
          delete next.profiles[scope];
        }
      } else if (key !== undefined) {
        if (value === undefined) {
          delete settings[key];
          if (id !== undefined && !Object.keys(settings).length) {
            delete next.profiles[scope];
          }
        } else {
          settings[key] = value;
        }
      }

      if (admins) {
        next.admins = admins;
      }
      commit(next);
    },
  };
}

module.exports = {isNick, isPostCommand, openStore, settingNames, settingValue};
