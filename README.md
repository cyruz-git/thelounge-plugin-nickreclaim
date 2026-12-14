# Nick Reclaim for The Lounge

Nick Reclaim keeps a preferred IRC nickname through disconnects and restarts. It targets **The Lounge 4.5.2** and requires **Node.js 22 or later**.

On each connection, the plugin tries the preferred nickname first. If it is unavailable, the plugin tries the configured alternate and up to eight generated alternatives. It keeps the accepted alternate until the server confirms a move to the preferred nickname. A successful manual `/nick` takes precedence and updates the saved preference. While disconnected, `/nick` sets the preference for the next connection.

| Server behavior | What the plugin does |
| --- | --- |
| Supports IRCv3 `MONITOR` | Watches the preferred nickname. An offline notification can trigger an immediate attempt subject to rate limits. A five-minute retry remains scheduled while the nickname is reported online. |
| Has no usable `MONITOR` | Uses matching `QUIT` and `NICK` events when available, with retries every 15 seconds at first and a backoff of up to five minutes between attempts. |
| Reports a temporary nickname change limit | Waits for the indicated interval where available, or at least the default cooldown. Release notifications respect this cooldown. |
| Explicitly rejects the nickname or prohibits changes | Reports the server's reason in the network lobby and pauses automatic recovery until reconnect or a new preferred nickname. It can still register with an alternate when the preferred nickname is invalid during registration. |
| Has an enabled NickServ profile | Makes one authenticated service attempt per connection. If the service is missing, declines, or fails to complete the change, ordinary `NICK` recovery resumes. |

A stale session and another user holding the nickname both look like an ordinary collision. On a network without nickname registration, the plugin can only reclaim a nickname once the server accepts it.

## Installation

Install from the npm registry as the account that runs The Lounge, then restart The Lounge.

```sh
thelounge install thelounge-plugin-nickreclaim
```

For the LinuxServer.io container, run these commands on the Docker host.

```sh
docker exec thelounge s6-setuidgid abc thelounge install thelounge-plugin-nickreclaim
docker restart thelounge
```

To install from a local checkout, use `thelounge install file:/absolute/path/to/thelounge-plugin-nickreclaim`. In a container, keep that checkout in a mounted directory that The Lounge can read.

Restarting activates the plugin for existing networks. The log shows `Package thelounge-plugin-nickreclaim v0.4.3 loaded`. The plugin uses internal The Lounge APIs and declares support for the tested release.

If The Lounge saved a temporary nickname before the plugin was installed, disconnect that network, set the original nickname with `/nick`, then reconnect.

To uninstall on LinuxServer.io, run the following and restart the container.

```sh
docker exec thelounge s6-setuidgid abc thelounge uninstall thelounge-plugin-nickreclaim
```

## Configure from chat

Use `/nickreclaim` in the network lobby, a channel, or a query in The Lounge. It also works while IRC is disconnected. Changes are saved automatically and take effect without restarting The Lounge. A new alternate is used the next time a fallback is needed.

| Command | Effect |
| --- | --- |
| `/nickreclaim status` | Shows the network's preferred and current nicknames, whether recovery is active, and which settings are inherited or explicitly set for the network. |
| `/nickreclaim global status` | Shows the instance defaults and administrators. |
| `/nickreclaim set <key> <value>` | Overrides one setting on the current network. The optional `network` keyword makes the scope explicit. |
| `/nickreclaim global set <key> <value>` | Changes one instance default. |
| `/nickreclaim [network\|global] unset <key>` | Removes the override in that scope. A network inherits the global value again. |
| `/nickreclaim [network\|global] reset` | Clears all overrides in that scope. The preferred nickname and admin list stay in effect. |
| `/nickreclaim [network\|global] on` or `off` | Enables or disables recovery. Global `off` sets the default for networks that inherit it. Explicit network settings take precedence. |
| `/nickreclaim set preferred <nickname>` | Changes the preferred nickname on the current network through The Lounge's `/nick` command. |
| `/nickreclaim help` | Lists the available settings and commands. |

| Key | Accepted values |
| --- | --- |
| `enabled` | `on` or `off`. Turn recovery off for a network if its IRC bouncer already manages the nickname. |
| `alternate` | A nickname to try before generated alternatives. |
| `nickserv.enabled` | `on` or `off`. NickServ assistance starts off by default. |
| `nickserv.host` | The IRC hostname of the network configured in The Lounge. |
| `nickserv.account` | The name of the authenticated IRC account. |
| `nickserv.nick` | The registered nickname eligible for NickServ recovery. |
| `nickserv.method` | `release-regain` for `RELEASE` then `REGAIN`, `regain` for `REGAIN`, `recover` for `RECOVER`, or `ghost` for `GHOST`. Use `ghost` on networks that accept `GHOST <nickname>` from the authenticated account. |
| `nickserv.target` | The name of the network service. The default is `NickServ`. |

### Example without NickServ

An administrator can disable recovery by default and let each network opt in. In the network lobby, use the following commands to enable recovery for this network and choose a temporary nickname.

```text
/nickreclaim global off
/nickreclaim network on
/nickreclaim set preferred Example
/nickreclaim set alternate ExampleAway
/nickreclaim set nickserv.enabled off
/nickreclaim status
```

If Example is taken, the plugin tries ExampleAway and monitors or retries Example until the server accepts it. The global command is only needed if you want an opt-in setup across the instance.

### Example with NickServ

For Libera.Chat, configure SASL in The Lounge, then enter these commands in that network's lobby. Replace the sample account and nickname with your own registered values.

```text
/nickreclaim network on
/nickreclaim set preferred Example
/nickreclaim set alternate ExampleAway
/nickreclaim set nickserv.host irc.libera.chat
/nickreclaim set nickserv.account example-account
/nickreclaim set nickserv.nick Example
/nickreclaim set nickserv.method release-regain
/nickreclaim set nickserv.enabled on
/nickreclaim status
```

### Post-recovery commands

Add one slash command at a time in the network lobby. Commands run in the order added after the server confirms the recovery of the preferred nickname, via NickServ or a regular IRC nickname change.

| Command | Effect |
| --- | --- |
| `/nickreclaim post add </command>` | Appends one slash command to this network's list. |
| `/nickreclaim post list` | Shows the numbered list, including full arguments. |
| `/nickreclaim post remove <number>` | Removes the command at that position. Use `post list` to see the current numbering. |
| `/nickreclaim post clear` | Removes all post-recovery commands for this network. |

```text
/nickreclaim post add /msg ExampleBot knock #example YOUR_ACCOUNT YOUR_PASSWORD
/nickreclaim post add /join #example
/nickreclaim post list
/nickreclaim post remove 2
/nickreclaim post clear
```

Commands are stored and listed in clear text, including any passwords you enter. Network status shows the count. The plugin submits commands from the network lobby in order without waiting for replies between commands.

### Global administration

Each private The Lounge account can configure its own networks. Global commands require a Nick Reclaim administrator. On an installation with one local private account, that account can administer the plugin. For an existing multi-account or LDAP installation, set the runtime environment variable `NICKRECLAIM_ADMIN` to an existing private The Lounge username to bootstrap the first administrator. The first global change saves the administrator list, which can then be managed in chat.

```text
/nickreclaim global admin list
/nickreclaim global admin add another-user
/nickreclaim global admin remove another-user
```

`list` shows who can manage instance defaults. `add` grants access to an existing private The Lounge account, and `remove` revokes it. Add a replacement before removing the last administrator.

The plugin stores changes in `packages/thelounge-plugin-nickreclaim/config.json` under `THELOUNGE_HOME`. When upgrading from v0.2.0, it imports older network profiles as their owners' saved networks load.

### NickServ authentication

Configure authentication in The Lounge. NickServ assistance uses account information from a server login reply, the client's own IRCv3 `ACCOUNT` event, or a WHOIS account reply for the current client. Certificate-based login works for assistance when the network exposes the authenticated account through one of these signals. The plugin waits up to ten seconds for the server to confirm the nickname change. A service notice alone does not confirm login or recovery. Credentials belong in The Lounge's connection settings.

An assisted recovery can rename or disconnect another session holding the registered nickname, depending on the network and method. Use one recovery client per nickname.

- [Libera.Chat nickname recovery](https://libera.chat/guides/faq#why-is-my-nickname-in-use)
- [OFTC authentication with a client certificate](https://www.oftc.net/NickServ/CertFP/)
- [IRCv3 MONITOR](https://ircv3.net/specs/extensions/monitor)

## Tests

Run `node --test` for the deterministic IRC simulations. They use a simulated clock to exercise long retry windows and replay collisions, throttles, service timeouts, forged or irrelevant replies, manual changes, and reconnects.

Set `THELOUNGE_TEST_ROOT` to an installed copy of The Lounge 4.5.2 containing `index.js` and `dist/`, then run `node --test` to include the integration test. It installs the plugin through The Lounge's CLI into a temporary profile and uses a simulated IRC server listening on loopback.

## License

This project is released under the [WTFPL, version 2](LICENSE).

## AI assistance

This plugin was developed with assistance from OpenAI Codex. AI was used to write code, tests, and documentation. The maintainer defined the requirements and tested the plugin on a live IRC network.
