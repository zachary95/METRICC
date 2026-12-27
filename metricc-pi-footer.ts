/*
 * METRICC footer for the pi coding agent.
 * Feeds pi's session data to metricc-cc-statusbar.mjs in the shape Claude Code sends, then shows the result as pi's footer.
 * Load it with: pi -e /path/to/METRICC/metricc-pi-footer.ts
 */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

const SCRIPT_PATH = fileURLToPath(new URL("./metricc-cc-statusbar.mjs", import.meta.url));
const CLAUDE_COMMAND = process.env.PI_CLAUDE_CODE_COMMAND ?? "claude";
const REFRESH_INTERVAL_MS = 10_000;
const SCRIPT_TIMEOUT_MS = 20_000;

function readClaudeVersion(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(CLAUDE_COMMAND, ["--version"], { timeout: SCRIPT_TIMEOUT_MS }, (error, stdout) => {
      if (error) resolve(undefined);
      else resolve(stdout.trim().split(" ")[0]);
    });
  });
}

function buildStatusInput(ctx: ExtensionContext, claudeVersion: string | undefined) {
  let totalCost = 0;
  let totalOutputTokens = 0;
  let currentUsage = {};
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const usage = entry.message.usage;
    totalCost += usage.cost.total;
    totalOutputTokens += usage.output;
    currentUsage = {
      input_tokens: usage.input,
      cache_creation_input_tokens: usage.cacheWrite,
      cache_read_input_tokens: usage.cacheRead,
    };
  }

  return {
    version: claudeVersion,
    model: { id: ctx.model?.id, display_name: ctx.model?.name.replace(/^Claude /, "") },
    workspace: { current_dir: ctx.cwd },
    context_window: {
      used_percentage: ctx.getContextUsage()?.percent ?? 0,
      current_usage: currentUsage,
      total_output_tokens: totalOutputTokens,
    },
    cost: { total_cost_usd: totalCost },
  };
}

function runStatusBar(input: ReturnType<typeof buildStatusInput>): Promise<string[]> {
  return new Promise((resolve) => {
    const child = execFile("node", [SCRIPT_PATH], { timeout: SCRIPT_TIMEOUT_MS }, (error, stdout) => {
      if (error) resolve([`[METRICC] ${error.message.split("\n")[0]}`]);
      else resolve(stdout.trimEnd().split("\n"));
    });
    // The callback above already reports a script that died before reading its input.
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(input));
  });
}

export default function (pi: ExtensionAPI) {
  let lines: string[] = [];
  let claudeVersion: string | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let isRefreshing = false;
  let requestRender = () => {};

  async function refresh(ctx: ExtensionContext) {
    if (!ctx.hasUI || isRefreshing) return;
    isRefreshing = true;
    try {
      lines = await runStatusBar(buildStatusInput(ctx, claudeVersion));
      requestRender();
    } finally {
      isRefreshing = false;
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    ctx.ui.setFooter((tui, _theme, footerData) => {
      requestRender = () => tui.requestRender();
      return {
        invalidate() {},
        render(width: number) {
          const statuses = [...footerData.getExtensionStatuses().values()];
          const footerLines = [...lines];
          if (statuses.length > 0) footerLines.push(statuses.join("  "));
          footerLines.push(""); // Keeps the bar off the bottom edge of the terminal.
          return footerLines.map((line) => truncateToWidth(line, width));
        },
      };
    });

    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => refresh(ctx), REFRESH_INTERVAL_MS);
    void readClaudeVersion().then((version) => {
      claudeVersion = version;
      return refresh(ctx);
    });
  });

  pi.on("turn_end", (_event, ctx) => void refresh(ctx));
  pi.on("model_select", (_event, ctx) => void refresh(ctx));
  pi.on("session_shutdown", () => clearInterval(refreshTimer));
}
