"use strict";

const {isNick, isPostCommand, settingNames, settingValue} = require("./config");

const help = [
  "/nickreclaim [network|global] status",
  "/nickreclaim [network|global] set <key> <value>",
  "/nickreclaim [network|global] unset <key>",
  "/nickreclaim [network|global] on|off|reset",
  "/nickreclaim network set preferred <nickname>",
  "/nickreclaim post add </command> | post list | post remove <number> | post clear",
  "/nickreclaim global admin list|add|remove [username]",
  "Settings are enabled, alternate, nickserv.enabled, nickserv.host, nickserv.account, nickserv.nick, nickserv.method, and nickserv.target.",
  "Use on or off for booleans. NickServ methods are release-regain, regain, recover, and ghost.",
];

function show(value) {
  return value === undefined ? "(unset)" : typeof value === "boolean" ? (value ? "on" : "off") : value;
}

function registerCommands(api, store, applyProfile, getStatus) {
  const {Commands, Config} = api;
  const bootstrap = process.env.NICKRECLAIM_ADMIN?.trim().toLowerCase();

  function administrators(client) {
    const saved = store.admins();
    const users = [...new Set((client.manager?.getUsers() ?? []).map((name) => name.toLowerCase()))];
    if (saved.some((name) => users.includes(name))) {
      return saved;
    }

    if (bootstrap) {
      return users.includes(bootstrap) ? [bootstrap] : [];
    }
    return !saved.length && users.length === 1 && !Config.getConfig().ldap?.enable ? users : [];
  }

  function run(publicClient, target, _command, words) {
    const reply = (message) => publicClient.sendMessage(message, target.chan);
    const args = words.filter(Boolean);
    const first = args[0]?.toLowerCase();
    let scope = "network";
    if (first === "global" || first === "network") {
      scope = args.shift().toLowerCase();
    } else if (first === "status" && /^(global|network)$/iu.test(args[1] || "")) {
      scope = args.splice(1, 1)[0].toLowerCase();
    }
    let action = args.shift()?.toLowerCase() || "status";

    if (action === "help" && !args.length) {
      help.forEach(reply);
      return;
    }

    if (!store) {
      reply("Nick Reclaim could not load its settings. See The Lounge's server log.");
      return;
    }

    const client = publicClient.client;
    const name = typeof client?.name === "string" && client.name ? client.name.toLowerCase() : undefined;
    const signedIn = Boolean(name) && Config.getConfig().public === false;
    const global = scope === "global";
    const admins = global && signedIn ? administrators(client) : [];
    const network = target.network;

    if (global && (!signedIn || !admins.includes(name))) {
      reply("Global settings are available to Nick Reclaim administrators. See /nickreclaim help.");
      return;
    }

    if (action === "status" && !args.length) {
      if (global) {
        const values = store.global();
        reply("Global defaults");
        reply(settingNames.map((key) => `${key}=${show(values[key])}`).join(" | "));
        reply(`Administrators ${admins.join(", ")}`);
      } else {
        const {settings, overrides, profile} = store.network(name, network.uuid);
        const state = getStatus(network);
        reply(`Network ${network.name || network.host} | recovery=${show(profile.enabled)} | preferred=${show(state?.preferred ?? network.nick)} | current=${show(state?.current)}`);
        reply(settingNames.map((key) => `${key}=${show(settings[key])} (${Object.hasOwn(overrides, key) ? "network" : "inherited"})`).join(" | "));
        reply(`Post-recovery commands: ${settings.postCommands?.length ?? 0}`);
        if (settings["nickserv.enabled"]) {
          reply(profile.nickServ ? "NickServ profile is complete." : "NickServ assistance is inactive because recovery is off or its profile is incomplete.");
        }
      }
      return;
    }

    if (!signedIn) {
      reply("Sign in to a private The Lounge account to change these settings.");
      return;
    }

    try {
      if (action === "post" && !global) {
        const operation = args.shift()?.toLowerCase();
        const commands = [...(store.network(name, network.uuid).overrides.postCommands ?? [])];
        if (operation === "list" && !args.length) {
          reply(commands.length ? "Post-recovery commands (values are shown in clear text)." : "No post-recovery commands.");
          commands.forEach((command, index) => reply(`${index + 1}. ${command}`));
          return;
        }
        if (operation === "add") {
          const command = words.slice(words.findIndex((word) => word.toLowerCase() === "add") + 1).join(" ").trim();
          if (!isPostCommand(command)) {
            throw new Error("Provide one slash command other than /nickreclaim.");
          }
          commands.push(command);
        } else if (operation === "remove" && args.length === 1 && /^\d+$/u.test(args[0])
            && Number(args[0]) >= 1 && Number(args[0]) <= commands.length) {
          commands.splice(Number(args[0]) - 1, 1);
        } else if (operation === "clear" && !args.length) {
          commands.length = 0;
        } else {
          throw new Error("Use /nickreclaim post add, list, remove <number>, or clear.");
        }
        store.change({name, id: network.uuid, key: "postCommands", value: commands});
        applyProfile(client, network);
        reply(`Saved ${commands.length} post-recovery command(s).`);
        return;
      }

      if (action === "admin" && global) {
        updateAdmins(client, admins, args, reply);
        return;
      }

      if ((action === "on" || action === "off") && !args.length) {
        args.push("enabled", action);
        action = "set";
      }

      const key = args[0]?.toLowerCase();
      let value;
      if (action === "set" && args.length === 2) {
        if (key === "preferred" && !global) {
          if (!isNick(args[1])) {
            throw new Error("Enter a valid preferred nickname.");
          }
          publicClient.runAsUser(`/nick ${args[1]}`, target.chan.id);
          return;
        }
        value = settingValue(key, args[1]);
      } else if (action === "unset" && args.length === 1) {
        if (!settingNames.includes(key)) {
          throw new Error(`Unknown setting "${key}". Use /nickreclaim help.`);
        }
      } else if (action !== "reset" || args.length) {
        throw new Error("Invalid command. Use /nickreclaim help.");
      }

      store.change({
        name,
        id: global ? undefined : network.uuid,
        key,
        value,
        reset: action === "reset",
        admins: global ? admins : undefined,
      });

      if (global) {
        for (const owner of client.manager.clients) {
          for (const connection of owner.networks) {
            applyProfile(owner, connection);
          }
        }
      } else {
        applyProfile(client, network);
      }
      reply(`Saved ${scope} settings. Use /nickreclaim ${scope} status to review them.`);
    } catch (error) {
      reply(error.message);
    }
  }

  function updateAdmins(client, admins, args, reply) {
    const [operation, username] = args;
    if (operation === "list" && args.length === 1) {
      reply(`Administrators ${admins.join(", ")}`);
      return;
    }

    if (args.length !== 2 || (operation !== "add" && operation !== "remove")) {
      throw new Error("Use /nickreclaim global admin list, add <username>, or remove <username>.");
    }

    const name = username.toLowerCase();
    let next;
    if (operation === "add") {
      if (!client.manager.getUsers().some((user) => user.toLowerCase() === name)) {
        throw new Error("Choose an existing private The Lounge account.");
      }
      next = [...new Set([...admins, name])];
    } else {
      next = admins.filter((admin) => admin !== name);
      if (!next.length) {
        throw new Error("Keep at least one administrator. Add a replacement first.");
      }
    }

    store.change({admins: next});
    reply(`Administrators ${next.join(", ")}`);
  }

  Commands.add("nickreclaim", {allowDisconnected: true, input: run});
}

module.exports = {registerCommands};
