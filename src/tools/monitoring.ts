import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { MattermostClient } from "../client.js";
import { TopicMonitor } from "../monitor/index.js";
import { AuthenticationMode, MonitoringConfig, loadConfig } from "../config.js";
import { AUTHENTICATION_MODES } from "../authentication/constants.js";

// Global reference to the TopicMonitor instance
let topicMonitorInstance: TopicMonitor | null = null;
/* Browser mode startup shared by parallel tool calls; reset after an error */
let browserModeStart: Promise<TopicMonitor> | null = null;

// Set the TopicMonitor instance
export function setTopicMonitorInstance(instance: TopicMonitor): void {
  topicMonitorInstance = instance;
}

/**
 * Starts the monitor and registers it for the tool. Static mode registers the instance before start, as in 1.1.2.
 * Browser mode registers only after a successful start: without a token start is rejected, and the tool will create the monitor after login
 * @returns the monitor registered for the tool
 */
export async function startAndRegisterTopicMonitor(
  topicMonitor: TopicMonitor,
  authenticationMode: AuthenticationMode,
): Promise<TopicMonitor> {
  if (authenticationMode !== AUTHENTICATION_MODES.BROWSER) {
    topicMonitorInstance = topicMonitor;
    await topicMonitor.start();
    return topicMonitor;
  }

  if (browserModeStart === null) {
    browserModeStart = topicMonitor.start().then(
      () => {
        topicMonitorInstance = topicMonitor;
        return topicMonitor;
      },
      (error: unknown) => {
        browserModeStart = null;
        throw error;
      },
    );
  }
  return browserModeStart;
}

// Tool definition for running monitoring immediately
export const runMonitoringTool: Tool = {
  name: "mattermost_run_monitoring",
  description: "Run the topic monitoring process immediately",
  inputSchema: {
    type: "object",
    properties: {},
    required: []
  }
};

// Handler for the run monitoring tool
export async function handleRunMonitoring(
  client: MattermostClient,
  args: any,
  loadMonitoringConfig: () => MonitoringConfig | undefined = () => loadConfig().monitoring,
) {
  try {
    /* The monitor is always in the background, so window login is possible only here, in the tool call context. Login happens after the config check, so that disabled monitoring does not open a window */
    const browserMode = client.authenticationMode === AUTHENTICATION_MODES.BROWSER;
    let topicMonitor = topicMonitorInstance;

    if (!topicMonitor) {
      // If no instance is set, create a new one
      const monitoringConfig = loadMonitoringConfig();
      if (!monitoringConfig?.enabled) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "Topic monitoring is disabled in configuration",
              }),
            },
          ],
          isError: true,
        };
      }

      if (browserMode) {
        await client.getMe();
      }
      topicMonitor = await startAndRegisterTopicMonitor(new TopicMonitor(client, monitoringConfig), client.authenticationMode);
    } else if (browserMode) {
      await client.getMe();
    }

    // Run the monitoring process
    await topicMonitor.runNow();
    
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            message: "Topic monitoring process executed successfully",
          }),
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        },
      ],
      isError: true,
    };
  }
}
