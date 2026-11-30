import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type { Providers } from "../Providers.ts";
import { provider } from "../remote/provider.ts";
import { cleanUp, runScript } from "../remote/Ssh.ts";

export interface SystemPathProps {
  /** SSH destination of the machine. */
  sshDest: string;
  /** Names of commands that mise has a shim for, for example `pi`. */
  commands: string[];
  /** The directory of the links. Default: `/usr/local/bin`. */
  dir?: string;
}

/**
 * A link in a system directory to the mise shim of each command, so a shell
 * with no mise finds the command at the version of the tools: a script over
 * SSH, a cron job, a service. The link replaces a file that is at its path, for
 * example an old copy from a different install. Destroy removes the links.
 */
export type SystemPath = Resource<"Toolchain.SystemPath", SystemPathProps, { commands: string[] }, never, Providers>;
export const SystemPath = Resource<SystemPath>("Toolchain.SystemPath");

const shims = `SHIMS="$HOME/.local/share/mise/shims"`;

const link = `${shims}
sudo mkdir -p "$DIR"
for name in $COMMANDS; do
  if [ ! -e "$SHIMS/$name" ]; then
    echo "mise has no command $name. Add its tool to the tools of Toolchain." >&2
    exit 1
  fi
  if [ -d "$DIR/$name" ] && [ ! -L "$DIR/$name" ]; then
    echo "$DIR/$name is a directory. Remove it, then deploy again." >&2
    exit 1
  fi
  sudo ln -sfn "$SHIMS/$name" "$DIR/$name"
done`;

// Removes a path only when it is a link to the shim: a file that other software put there stays.
const unlink = `${shims}
for name in $COMMANDS; do
  if [ "$(readlink "$DIR/$name")" = "$SHIMS/$name" ]; then sudo rm "$DIR/$name"; fi
done`;

const env = (props: SystemPathProps, commands: string[]) => ({
  DIR: props.dir ?? "/usr/local/bin",
  COMMANDS: commands.join(" "),
});

export const SystemPathProvider = provider(SystemPath, {
  reconcile: Effect.fn(function* ({ news, olds }) {
    // A link that the new props do not name goes, also each old link when the directory changes.
    if (olds) {
      const moved = (olds.dir ?? "/usr/local/bin") !== (news.dir ?? "/usr/local/bin");
      const dropped = olds.commands.filter((name) => moved || !news.commands.includes(name));
      if (dropped.length > 0) yield* runScript(olds.sshDest, unlink, env(olds, dropped));
    }
    yield* runScript(news.sshDest, link, env(news, news.commands));
    return { commands: news.commands };
  }),
  delete: ({ olds }) => cleanUp(olds.sshDest, unlink, env(olds, olds.commands)),
});
