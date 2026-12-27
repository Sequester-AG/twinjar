import { HubClient } from "./client.js";
import { VERSION, loadConfig } from "./config.js";

const HELP = `Twinjar ${VERSION}: test a website as several signed-in users, with a local AI agent.

Usage: twinjar <command>

  mcp         Run the MCP server (this is what your agent starts)
  pair        Show a code to connect a browser
  status      Show connected accounts
  extension   Put the extension in your home folder, or update it there
  start       Run the hub in this terminal
  clear       Forget all recorded requests and guests
  stop        Stop the hub, which also forgets everything it holds

Settings (environment): TWINJAR_PORT, TWINJAR_HOME, TWINJAR_SENDS_PER_MINUTE, TWINJAR_IDLE_HOURS

Made by BugBunny, https://bugbunny.ai`;

export async function main([command = "help"], env = process.env) {
  const config = loadConfig(env);
  const client = new HubClient(config);
  switch (command) {
    case "mcp": {
      const { runMcp } = await import("./mcp/server.js");
      return runMcp(config);
    }
    case "start": {
      if (await client.health()) {
        console.log(`Already running on port ${config.port}.`);
        return;
      }
      const { startHub } = await import("./hub/server.js");
      const hub = await startHub(config, {
        log: console.error,
        onStop: () => process.exit(0),
      });
      console.log(`Twinjar is running on 127.0.0.1:${hub.port}.`);
      for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, hub.stop);
      return;
    }
    case "pair": {
      await client.ensure();
      const { code } = await client.call("POST", "code");
      console.log(`Code: ${code}`);
      console.log(
        "Enter it in the Twinjar extension. It works once, for 10 minutes.",
      );
      return;
    }
    case "status": {
      if (!(await client.health())) {
        console.log("The hub is not running.");
        return;
      }
      const { formatStatus } = await import("./mcp/format.js");
      console.log(formatStatus(await client.call("GET", "status")));
      return;
    }
    case "extension": {
      const { describePlaced, placeExtension, showFolder } =
        await import("./extension-folder.js");
      const placed = placeExtension();
      console.log(describePlaced(placed, process.platform));
      // Only for a person at a terminal, not when a script or an agent runs it.
      if (process.stdout.isTTY) showFolder(placed.folder, process.platform);
      return;
    }
    case "clear":
    case "stop":
      if (!(await client.health())) {
        console.log("The hub is not running.");
        return;
      }
      await client.call("POST", command);
      console.log(
        command === "stop"
          ? "Stopped."
          : "Recorded requests and guests forgotten.",
      );
      return;
    case "version":
    case "--version":
    case "-v":
      console.log(VERSION);
      return;
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;
    default:
      console.error(`Unknown command "${command}".\n\n${HELP}`);
      process.exitCode = 1;
  }
}
