import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

function execute(args: string[]) {
  const run = Bun.spawnSync(args);
  if (run.exitCode !== 0) {
    const detail = run.stderr.toString().trim() || run.stdout.toString().trim();
    throw Error(
      `Service command failed: ${args.join(" ")} (exit ${run.exitCode})` +
        (detail ? ": " + detail : ""),
    );
  }
}
function systemdArg(value: string) {
  return JSON.stringify(
    value.replaceAll("%", "%%").replaceAll("$", () => "$$"),
  );
}

export function service(
  output: string,
  command: string[],
  platform = process.platform,
  home = homedir(),
  run = execute,
) {
  const base = resolve(output);
  const name = "fetchbase-" + Bun.hash(base).toString(16);
  const argv = [...command, "--worker", base];
  const xml = Bun.escapeHTML;
  let path: string;
  let definition: string;
  let install: string[][];
  let remove: string[];
  if (platform === "linux") {
    const unit = name + ".service";
    path = join(home, ".config/systemd/user", unit);
    definition = `[Unit]
Description=Fetchbase collection
[Service]
ExecStart=${argv.map(systemdArg).join(" ")}
Restart=on-failure
RestartSec=60
RestartPreventExitStatus=130
TimeoutStopSec=30
[Install]
WantedBy=default.target
`;
    install = [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", unit],
    ];
    remove = ["systemctl", "--user", "disable", unit];
  } else if (platform === "darwin") {
    const domain = "gui/" + userInfo().uid;
    path = join(home, "Library/LaunchAgents", name + ".plist");
    definition = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${argv.map((arg) => "<string>" + xml(arg) + "</string>").join("")}</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>60</integer>
</dict></plist>`;
    install = [["launchctl", "bootstrap", domain, path]];
    remove = ["launchctl", "bootout", domain + "/" + name];
  } else if (platform === "win32") {
    path = join(home, ".fetchbase", name + ".xml");
    const user = xml(userInfo().username);
    const args = argv
      .slice(1)
      .map((arg) => '"' + xml(arg) + '"')
      .join(" ");
    definition = `<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Triggers><LogonTrigger><UserId>${user}</UserId></LogonTrigger></Triggers>
<Principals><Principal id="User"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings>
<Actions Context="User"><Exec><Command>${xml(command[0]!)}</Command><Arguments>${args}</Arguments></Exec></Actions>
</Task>`;
    install = [
      ["schtasks", "/Create", "/TN", name, "/XML", path, "/F"],
      ["schtasks", "/Run", "/TN", name],
    ];
    remove = ["schtasks", "/Delete", "/TN", name, "/F"];
  } else throw Error("Unsupported service platform");
  return {
    path,
    async install() {
      await Bun.write(path, definition);
      for (const args of install) run(args);
    },
    async remove(stop = false) {
      if (platform === "darwin") await Bun.file(path).delete();
      // A worker must never stop its own unit during graceful shutdown.
      if (stop && platform === "linux") run([...remove, "--now"]);
      else run(remove);
      if (platform !== "darwin") await Bun.file(path).delete();
    },
  };
}
