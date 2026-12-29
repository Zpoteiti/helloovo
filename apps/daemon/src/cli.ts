#!/usr/bin/env node
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { DaemonClient, pairDevice } from "./client.js";
import { defaultConfigPath, deleteConfig, loadConfig, resolvePairRoots } from "./config.js";

const USAGE = `Usage:
  ovo pair --server <url> --code <code> [--name <name>] [--root <dir>]
  ovo start
  ovo status
  ovo unpair`;

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      server: { type: "string" },
      code: { type: "string" },
      name: { type: "string" },
      root: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (!command || values.help) {
    console.log(USAGE);
    process.exitCode = command ? 0 : 1;
    return;
  }
  const configPath = defaultConfigPath();

  if (command === "pair") {
    if (!values.server || !values.code) {
      console.error("pair requires --server <url> and --code <code>");
      process.exitCode = 1;
      return;
    }
    const { workspaceRoots, restrictToWorkspaceRoots } = resolvePairRoots(values.root);
    const config = await pairDevice({
      serverUrl: values.server,
      code: values.code,
      deviceName: values.name ?? hostname(),
      workspaceRoots,
      restrictToWorkspaceRoots,
      configPath,
    });
    console.log(`Paired as "${config.deviceName}" (${config.deviceId}) with ${config.serverUrl}`);
    console.log(`Run \`ovo start\` to connect.`);
    return;
  }

  if (command === "start") {
    const config = await loadConfig(configPath);
    if (!config.serverUrl || !config.deviceToken) {
      console.error("Daemon is not paired. Run `ovo pair --server <url> --code <code>` first.");
      process.exitCode = 1;
      return;
    }
    const client = new DaemonClient({ configPath });
    const shutdown = () => {
      client.stop();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    await client.start();
    return;
  }

  if (command === "status") {
    const config = await loadConfig(configPath);
    const paired = Boolean(config.serverUrl && config.deviceToken);
    console.log(
      JSON.stringify(
        {
          paired,
          serverUrl: config.serverUrl,
          deviceId: config.deviceId,
          deviceName: config.deviceName,
          serverFingerprint: config.serverFingerprint,
          workspaceRoots: config.workspaceRoots,
          restrictToWorkspaceRoots: Boolean(config.restrictToWorkspaceRoots),
          localMcpConfigPath: config.localMcpConfigPath,
          configPath,
        },
        null,
        2,
      ),
    );
    if (!paired) process.exitCode = 1;
    return;
  }

  if (command === "unpair") {
    await deleteConfig(configPath);
    console.log(`Removed device credentials at ${configPath}`);
    return;
  }

  console.error(`Unknown command: ${command}\n${USAGE}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
