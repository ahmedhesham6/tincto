import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type { Providers } from "../Providers.ts";
import { provider, replaceOn } from "../remote/provider.ts";
import { cleanUp, runScript } from "../remote/Ssh.ts";
import * as userService from "../remote/userService.ts";

export interface CapyDockProps {
  /** SSH destination of the machine. A new destination replaces the dock. */
  sshDest: string;
  /** Directories that Capy threads can use, relative to the home directory, for example `repos/tincto`. */
  dirs: string[];
}

export interface CapyDockAttributes {
  /** The command that pairs the machine with Capy. A person runs it one time, in a terminal. */
  pairCommand: string;
}

/**
 * The Capy Dock CLI as a systemd user service on the machine, so Capy threads
 * can run there. Only a person can pair the machine, in a terminal. Until then
 * the service is off, and it starts when the pairing is there. Destroy keeps the
 * pairing in `~/.capy/dock` and the worktrees of the threads.
 */
export type CapyDock = Resource<"App.CapyDock", CapyDockProps, CapyDockAttributes, never, Providers>;
export const CapyDock = Resource<CapyDock>("App.CapyDock");

// `capy dock update` starts only a service with this name again.
const service = "capy-dock";
const capy = '"$HOME/.capy/bin/capy"';
const units = '"$HOME/.config/systemd/user"';
// systemd puts the home directory in place of %h.
const credential = "%h/.capy/dock/credential.json";

// `capy dock dirs` refuses to change the list while the dock runs.
const stop = `
if [ -f ${units}/${service}.service ]; then systemctl --user stop ${service}; fi`;

// An empty list gives one empty line, which is not a directory.
const unlink = `
while IFS= read -r dir; do
  if [ -n "$dir" ]; then ${capy} dock dirs remove "$HOME/$dir" </dev/null || true; fi
done <<< "$UNLINK"`;

const install = `
if [ ! -x ${capy} ]; then
  curl -fsSL https://downloads.capy.ai/stable/dock/install.sh | sh -s -- --no-modify-path
fi
${stop}
${unlink}
while IFS= read -r dir; do
  if [ -n "$dir" ]; then ${capy} dock dirs add "$HOME/$dir" </dev/null; fi
done <<< "$LINK"
${userService.writeUnit(service, "Capy dock", "$HOME/.capy/bin/capy dock")}
# With no pairing, or with a revoked one, \`capy dock\` fails. The condition then keeps the service off.
mkdir -p ${units}/${service}.service.d
cat > ${units}/${service}.service.d/paired.conf <<CONF
# Managed by tincto (App.CapyDock).
[Service]
ExecCondition=/bin/sh -c 'test -s "${credential}" && ! grep -q "tombstone.:" "${credential}"'
CONF
# Starts the service when \`capy dock\` in a terminal writes a pairing.
cat > ${units}/${service}.path <<UNIT
# Managed by tincto (App.CapyDock).
[Unit]
Description=Start the Capy dock after the machine is paired

[Path]
PathChanged=${credential}

[Install]
WantedBy=default.target
UNIT
${userService.start(service)}
systemctl --user enable ${service}.path
systemctl --user restart ${service}.path`;

const uninstall = `
systemctl --user disable --now ${service}.path || true
rm -f ${units}/${service}.path
${stop} || true
${unlink}
(${userService.remove(service)}) || true
rm -rf "$HOME/.capy/dock-install"
rm -f ${capy}`;

export const CapyDockProvider = provider(CapyDock, {
  diff: replaceOn<CapyDockProps>("sshDest"),
  reconcile: Effect.fn(function* ({ news, olds }) {
    yield* runScript(news.sshDest, install, {
      LINK: news.dirs.join("\n"),
      UNLINK: (olds?.dirs ?? []).filter((dir) => !news.dirs.includes(dir)).join("\n"),
    });
    return { pairCommand: `ssh -t ${news.sshDest} '~/.capy/bin/capy dock'` };
  }),
  delete: ({ olds }) => cleanUp(olds.sshDest, uninstall, { UNLINK: olds.dirs.join("\n") }),
});
