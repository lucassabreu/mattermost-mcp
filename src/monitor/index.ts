import { MattermostClient } from '../client.js';
import { MonitoringConfig } from '../config.js';
import { MattermostAuthenticationError, createStderrAuthenticationLogger } from '../authentication/runtime.js';
import { BACKGROUND_CALL_CONTEXT } from '../authentication/session.js';
import { Post } from '../types.js';
import { findRelevantPosts, createNotificationMessage } from './analyzer.js';
import { Scheduler } from './scheduler.js';

export const MONITORING_RUN_SKIPPED_MESSAGE = 'monitoring run skipped';

const authenticationLogger = createStderrAuthenticationLogger();

/**
 * TopicMonitor class for monitoring channels for topics of interest
 */
export class TopicMonitor {
  private client: MattermostClient;
  private config: MonitoringConfig;
  private scheduler: Scheduler;
  private channelCache: Map<string, string> = new Map(); // Map of channel names to IDs
  private currentUserId: string | null = null;
  private currentUsername: string | null = null;
  private directMessageChannelId: string | null = null;

  /**
   * Creates a new topic monitor
   * @param client Mattermost client
   * @param config Monitoring configuration
   */
  constructor(client: MattermostClient, config: MonitoringConfig) {
    /* Запуски по расписанию и runNow идут вне вызова инструмента и не должны открывать окно входа */
    this.client = client.withCallContext(BACKGROUND_CALL_CONTEXT);
    this.config = config;
    this.scheduler = new Scheduler(config, this.monitorChannels.bind(this));
  }

  /**
   * Initializes the monitor by fetching necessary user information
   */
  async initialize(): Promise<void> {
    // If userId is not provided, fetch the current user's information
    if (!this.config.userId) {
      await this.fetchCurrentUser();
    } else {
      this.currentUserId = this.config.userId;
    }

    // If notificationChannelId is not provided, create or find a direct message channel
    if (!this.config.notificationChannelId) {
      await this.createDirectMessageChannel();
    }
  }

  /**
   * Fetches the signed-in user. There is no guessing fallback: notifications quote message text,
   * so sending them to the wrong person would leak it
   */
  private async fetchCurrentUser(): Promise<void> {
    const me = await this.client.getMe();
    this.currentUserId = me.id;
    this.currentUsername = me.username;
    console.error(`Monitoring notifications go to the signed-in user: ${me.username} (${me.id})`);
  }

  /**
   * Opens the direct message channel between the signed-in user and the notified user
   * (the signed-in user's own DM unless monitoring.userId is set).
   * Fails closed: no fallback to another DM or to a public channel
   */
  private async createDirectMessageChannel(): Promise<void> {
    if (!this.currentUserId) {
      throw new Error('Current user ID is not set');
    }
    const dmChannel = await this.client.createDirectMessageChannel(this.currentUserId);
    this.directMessageChannelId = dmChannel.id;
    console.error(`Using the self direct message channel for notifications: ${dmChannel.id}`);
  }

  /**
   * Starts the monitoring process
   */
  async start(): Promise<void> {
    if (!this.config.enabled) {
      console.error('Monitoring is disabled in configuration');
      return;
    }

    // Initialize user information and notification channel
    await this.initialize();
    
    this.scheduler.start();
  }

  /**
   * Stops the monitoring process
   */
  stop(): void {
    this.scheduler.stop();
  }

  /**
   * Updates the monitoring configuration
   * @param config New monitoring configuration
   */
  updateConfig(config: MonitoringConfig): void {
    this.config = config;
    this.scheduler.updateConfig(config);
  }

  /**
   * Checks if the monitor is running
   * @returns True if the monitor is running, false otherwise
   */
  isRunning(): boolean {
    return this.scheduler.isRunning();
  }

  /**
   * Runs the monitoring process immediately
   */
  async runNow(): Promise<void> {
    console.error("Running monitoring process immediately...");
    await this.monitorChannels();
    console.error("Immediate monitoring process completed.");
  }

  /**
   * Main monitoring function that checks channels for topics of interest
   */
  private async monitorChannels(): Promise<void> {
    try {
      // Get channel IDs for the channels we want to monitor
      await this.refreshChannelCache();

      // Process each channel
      for (const channelName of this.config.channels) {
        await this.processChannel(channelName);
      }
    } catch (error) {
      if (error instanceof MattermostAuthenticationError) {
        authenticationLogger(`${MONITORING_RUN_SKIPPED_MESSAGE}: ${error.code}`);
        throw error;
      }
      console.error('Error in monitorChannels:', error);
    }
  }

  /**
   * Refreshes the cache of channel names to IDs
   */
  private async refreshChannelCache(): Promise<void> {
    try {
      // Get all channels
      const response = await this.client.getChannels(100, 0);
      
      // Update the cache
      for (const channel of response.channels) {
        this.channelCache.set(channel.name, channel.id);
      }
    } catch (error) {
      console.error('Error refreshing channel cache:', error);
      throw error;
    }
  }

  /**
   * Processes a single channel for topics of interest
   * @param channelName Name of the channel to process
   */
  private async processChannel(channelName: string): Promise<void> {
    try {
      // Get the channel ID
      const channelId = this.channelCache.get(channelName);
      if (!channelId) {
        console.error(`Channel not found: ${channelName}`);
        return;
      }

      // Get recent posts
      const postsResponse = await this.client.getPostsForChannel(
        channelId,
        this.config.messageLimit,
        0
      );

      // Convert posts object to array
      const posts: Post[] = Object.values(postsResponse.posts || {});
      
      if (posts.length === 0) {
        console.error(`No posts found in channel: ${channelName}`);
        return;
      }

      // Find posts that match the topics
      const relevantPosts = findRelevantPosts(posts, this.config.topics);
      
      if (relevantPosts.length === 0) {
        console.error(`No relevant posts found in channel: ${channelName}`);
        return;
      }

      console.error(`Found ${relevantPosts.length} relevant posts in channel: ${channelName}`);

      // Create and send notification
      const userId = this.config.userId || this.currentUserId;
      const username = this.currentUsername || 'user';
      if (!userId) {
        console.error('No user ID available for notification');
        return;
      }
      
      const notificationMessage = createNotificationMessage(
        relevantPosts,
        channelName,
        username  // Use username instead of userId
      );

      if (notificationMessage) {
        const channelId = this.config.notificationChannelId || this.directMessageChannelId;
        if (!channelId) {
          console.error('No notification channel ID available');
          return;
        }
        
        await this.client.createPost(
          channelId,
          notificationMessage
        );
        console.error(`Sent notification for channel: ${channelName}`);
      }
    } catch (error) {
      if (error instanceof MattermostAuthenticationError) {
        throw error;
      }
      console.error(`Error processing channel ${channelName}:`, error);
    }
  }
}
