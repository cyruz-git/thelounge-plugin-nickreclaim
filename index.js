"use strict";

const path = require("node:path");
const {openStore} = require("./config");
const {registerCommands} = require("./commands");
const {attach} = require("./reclaim");

const installed = Symbol.for("thelounge-plugin-nickreclaim.installed");

function onServerStart(api) {
  const {Config, Logger} = api;
  // The installed CLI sets cwd to its package root before loading plugins.
  const server = path.join(process.cwd(), "dist/server");
  let prototype;
  let Message;

  try {
    prototype = require(path.join(server, "models/network.js")).default.prototype;
    Message = require(path.join(server, "models/msg.js")).default;
  } catch (error) {
    Logger.error(`Could not load The Lounge's network model. ${error.message}`);
    return;
  }

  if (prototype[installed]) {
    return;
  }

  const createIrcFramework = prototype.createIrcFramework;

  if (typeof createIrcFramework !== "function") {
    Logger.error("The Lounge's network initialization method is unavailable.");
    return;
  }

  const store = openStore(Config, Logger);
  const controllers = new WeakMap();

  function applyProfile(client, network) {
    if (!network.irc) {
      return;
    }
    const {profile} = store.network(client?.name, network.uuid);
    let controller = controllers.get(network);
    if (controller) {
      controller.update(profile);
    } else {
      controller = attach(network, profile, (text) => {
        Logger.warn(text);
        network.getLobby().pushMessage(client, new Message({type: "error", text}), true);
      }, (command) => {
        try {
          client.inputLine({target: network.getLobby().id, text: command});
        } catch {
          Logger.warn("A post-recovery command failed.");
        }
      });
      controllers.set(network, controller);
    }
    return controller;
  }

  registerCommands(api, store, applyProfile, (network) => controllers.get(network)?.status());
  prototype[installed] = true;
  if (!store) {
    return;
  }

  prototype.createIrcFramework = function (client) {
    const result = createIrcFramework.call(this, client);
    // Only migrate UUID-only profiles while loading the owner's saved networks.
    if (client.config.networks?.some((network) => network.uuid === this.uuid)) {
      try {
        store.migrate(client.name, this.uuid);
      } catch (error) {
        Logger.error(`Could not migrate a saved nick reclaim profile. ${error.message}`);
      }
    }
    applyProfile(client, this);
    return result;
  };
}

module.exports = {onServerStart};
