import { isResolved } from "alchemy/Diff";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type { Providers } from "../Providers.ts";
import { provider } from "../remote/provider.ts";
import { cleanUp, runScript } from "../remote/Ssh.ts";
import * as userService from "../remote/userService.ts";

export interface CapyDockProps {
  /** SSH destination of the machine. A new destination replaces the dock. */
  sshDest: string;
  /** Directories that Capy threads can use, relative to the home directory, for example `repos/tincto`. */
  dirs: string[];
}

export interface CapyDockAttributes {
  /** A link that pairs the machine with Capy. It stops after five minutes. No value when the machine is paired. */
  pairUrl: string | undefined;
  /** The command that shows the question of `capy dock` after you approve the link. No value when the machine is paired. */
  confirmCommand: string | undefined;
}

/**
 * The Capy Dock CLI as a systemd user service on the machine, so Capy threads
 * can run there. Only a person can pair the machine: the person approves the link,
 * and then confirms the account in a terminal. Until then the service is off. Each
 * deploy of a machine with no pairing makes a new link. Destroy keeps the
 * pairing in `~/.capy/dock` and the worktrees of the threads.
 */
export type CapyDock = Resource<"App.CapyDock", CapyDockProps, CapyDockAttributes, never, Providers>;
export const CapyDock = Resource<CapyDock>("App.CapyDock");

// `capy dock update` starts only a service with this name again.
const service = "capy-dock";
// The unit that holds the terminal of a pairing, and the name of its tmux server.
const pairing = "capy-dock-pair";
const capy = '"$HOME/.capy/bin/capy"';
const units = '"$HOME/.config/systemd/user"';
// What the last deploy set up. systemd reads only the .conf files of this directory.
const record = `${units}/${service}.service.d/deployed`;

/** A test for a pairing that is not revoked. `home` is the home directory, as the reader of the line names it. */
const isPaired = (home: string) =>
  `test -s "${home}/.capy/dock/credential.json" && ! grep -q "tombstone.:" "${home}/.capy/dock/credential.json"`;

// Prints `paired`, `approved` (a person must still confirm in the terminal) or `unpaired`.
const printState = `
if ${isPaired("$HOME")}; then echo "pairing: paired"
elif tmux -L ${pairing} capture-pane -p 2>/dev/null | grep "Approved in " >/dev/null; then echo "pairing: approved"
else echo "pairing: unpaired"; fi`;

const stopPairing = `systemctl --user stop ${pairing} 2>/dev/null || true`;

const stop = `
if [ -f ${units}/${service}.service ]; then systemctl --user stop ${service}; fi`;

// An empty list gives one empty line, which is not a directory.
const unlink = `
while IFS= read -r dir; do
  if [ -n "$dir" ]; then ${capy} dock dirs remove "$HOME/$dir" </dev/null || true; fi
done <<< "$UNLINK"`;

// A restart stops the threads on the machine, so the script does it only for a change. `capy dock dirs`
// refuses to change the list while a dock runs.
const install = `
installed=yes
if [ ! -x ${capy} ]; then
  installed=no
  curl -fsSL https://downloads.capy.ai/stable/dock/install.sh | sh -s -- --no-modify-path
fi
mkdir -p ${units}/${service}.service.d
${userService.writeUnit(service, "Capy dock", "$HOME/.capy/bin/capy dock")}
# With no pairing, or with a revoked one, \`capy dock\` fails. The condition then keeps the service off.
# One dock can run at a time, so the service stops the terminal of the pairing.
cat > ${units}/${service}.service.d/paired.conf <<CONF
# Managed by tincto (App.CapyDock).
[Unit]
Conflicts=${pairing}.service
After=${pairing}.service

[Service]
ExecCondition=/bin/sh -c '${isPaired("%h")}'
CONF
# Starts the service when \`capy dock\` in a terminal writes a pairing.
cat > ${units}/${service}.path <<UNIT
# Managed by tincto (App.CapyDock).
[Unit]
Description=Start the Capy dock after the machine is paired

[Path]
PathChanged=%h/.capy/dock/credential.json

[Install]
WantedBy=default.target
UNIT
# \`capy dock\` shows the link only in a terminal. tmux is that terminal, and it waits there for the person.
cat > ${units}/${pairing}.service <<UNIT
# Managed by tincto (App.CapyDock).
[Unit]
Description=The terminal that pairs the machine with Capy

[Service]
Type=forking
${userService.unitPath}
ExecStart=/usr/bin/env tmux -u -L ${pairing} -f /dev/null new-session -d -x 120 -y 50 "$HOME/.capy/bin/capy dock"
UNIT
wanted="$( (cat ${units}/${service}.service ${units}/${service}.service.d/paired.conf ${units}/${service}.path ${units}/${pairing}.service; echo "$LINK") | cksum)"
if [ "$installed" = no ] || [ "$wanted" != "$(cat ${record} 2>/dev/null)" ]; then
  ${stopPairing}
  ${stop}
  ${unlink}
  while IFS= read -r dir; do
    if [ -n "$dir" ]; then ${capy} dock dirs add "$HOME/$dir" </dev/null; fi
  done <<< "$LINK"
  ${userService.start(service)}
  systemctl --user enable ${service}.path
  systemctl --user restart ${service}.path
  echo "$wanted" > ${record}
fi
${printState}`;

const pair = `
if ! command -v tmux >/dev/null; then
  echo 'CapyDock needs tmux to pair the machine. Add "tmux" to \`apt\` of Toolchain.' >&2
  exit 1
fi
systemctl --user restart ${pairing}
for attempt in $(seq 1 30); do
  url="$(tmux -L ${pairing} capture-pane -p -J 2>/dev/null | grep -oE 'https://[A-Za-z0-9./?=&_%#:~+-]+' | head -n 1 || true)"
  if [ -n "$url" ]; then echo "pairing: $url"; exit 0; fi
  sleep 1
done
${stopPairing}
echo "capy dock did not show a pairing link. Run ~/.capy/bin/capy dock on the machine to see why." >&2
exit 1`;

const uninstall = `
${stopPairing}
systemctl --user disable --now ${service}.path || true
rm -f ${units}/${service}.path ${units}/${pairing}.service
${stop} || true
${unlink}
(${userService.remove(service)}) || true
rm -rf "$HOME/.capy/dock-install"
rm -f ${capy}`;

/** Runs a script and gives the value of its `pairing:` line. The commands in the script also print to stdout. */
const pairingLine = (sshDest: string, script: string, env?: Record<string, string>) =>
  runScript(sshDest, script, env).pipe(Effect.map(({ stdout }) => stdout.match(/^pairing: (\S+)$/m)?.[1]));

export const CapyDockProvider = provider(CapyDock, {
  diff: Effect.fn(function* ({ news, olds, output }) {
    if (isResolved(news) && news.sshDest !== olds.sshDest) return { action: "replace" } as const;
    // A machine that does not answer gives no reason for an update.
    const state = yield* pairingLine(olds.sshDest, printState).pipe(Effect.orElseSucceed(() => undefined));
    const oldLink = state === "paired" && output?.confirmCommand !== undefined;
    return state === "unpaired" || oldLink ? ({ action: "update" } as const) : undefined;
  }),
  reconcile: Effect.fn(function* ({ news, olds, output }) {
    const state = yield* pairingLine(news.sshDest, install, {
      LINK: news.dirs.join("\n"),
      UNLINK: (olds?.dirs ?? []).filter((dir) => !news.dirs.includes(dir)).join("\n"),
    });
    if (state === "paired") return { pairUrl: undefined, confirmCommand: undefined };
    // The person approved the link already: a new one would throw that away.
    const pairUrl = state === "approved" ? output?.pairUrl : yield* pairingLine(news.sshDest, pair);
    return {
      pairUrl,
      // The terminal of the person can have a type that the machine does not know.
      confirmCommand: `ssh -t ${news.sshDest} 'TERM=xterm-256color tmux -u -L ${pairing} attach'`,
    };
  }),
  delete: ({ olds }) => cleanUp(olds.sshDest, uninstall, { UNLINK: olds.dirs.join("\n") }),
});
