import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { MattermostClient } from "../client.js";
import { GetUsersArgs, GetUserProfileArgs, GetChannelUsersArgs, User } from "../types.js";
import { createErrorResult } from "./errorResult.js";
import { createInvalidIdMessage, isValidMattermostId } from "./mattermostId.js";

// Tool definition for getting users
export const getUsersTool: Tool = {
  name: "mattermost_get_users",
  description: "Get a list of users in the Mattermost workspace with pagination",
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "number",
        description: "Maximum number of users to return (default 100, max 200)",
        default: 100,
      },
      page: {
        type: "number",
        description: "Page number for pagination (starting from 0)",
        default: 0,
      },
    },
  },
};

/** Mattermost API maximum per page */
const MAX_USERS_PER_PAGE = 200;

// Tool definition for getting the users of a channel
export const getChannelUsersTool: Tool = {
  name: "mattermost_get_channel_users",
  description: "Get a list of the users who are members of a channel, with pagination",
  inputSchema: {
    type: "object",
    properties: {
      channel_id: {
        type: "string",
        description: "The ID of the channel",
      },
      limit: {
        type: "number",
        description: "Maximum number of users to return (default 100, max 200)",
        default: 100,
      },
      page: {
        type: "number",
        description: "Page number for pagination (starting from 0)",
        default: 0,
      },
    },
    required: ["channel_id"],
  },
};

// Tool definition for getting user profile
export const getUserProfileTool: Tool = {
  name: "mattermost_get_user_profile",
  description: "Get detailed profile information for a specific user",
  inputSchema: {
    type: "object",
    properties: {
      user_id: {
        type: "string",
        description: "The ID of the user",
      },
    },
    required: ["user_id"],
  },
};

/** User fields returned by the user list tools */
function formatUser(user: User) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    first_name: user.first_name,
    last_name: user.last_name,
    nickname: user.nickname,
    position: user.position,
    roles: user.roles,
    is_bot: user.is_bot,
  };
}

// Tool handler for getting users
export async function handleGetUsers(
  client: MattermostClient,
  args: GetUsersArgs
) {
  const limit = args.limit || 100;
  const page = args.page || 0;
  
  try {
    const response = await client.getUsers(limit, page);
    
    // Format the response for better readability
    const formattedUsers = response.users.map(formatUser);
    
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            users: formattedUsers,
            total_count: response.total_count,
            page: page,
            per_page: limit,
          }, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error getting users:", error);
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

// Tool handler for getting the users of a channel
export async function handleGetChannelUsers(
  client: MattermostClient,
  args: GetChannelUsersArgs
) {
  const { channel_id, limit = 100, page = 0 } = args;
  if (!isValidMattermostId(channel_id)) {
    return createErrorResult(createInvalidIdMessage("channel_id"));
  }
  if (!Number.isInteger(limit) || limit < 0) {
    return createErrorResult("Invalid limit: expected a non-negative integer");
  }
  if (!Number.isInteger(page) || page < 0) {
    return createErrorResult("Invalid page: expected a non-negative integer");
  }
  /* 0 means the default, as in mattermost_get_users */
  const perPage = Math.min(limit || 100, MAX_USERS_PER_PAGE);

  try {
    const users = await client.getChannelUsers(channel_id, perPage, page);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            users: users.map(user => ({ ...formatUser(user), is_deactivated: user.delete_at > 0 })),
            page,
            per_page: perPage,
            has_more: users.length === perPage,
          }, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error getting channel users:", error);
    return createErrorResult(error instanceof Error ? error.message : String(error));
  }
}

// Tool handler for getting user profile
export async function handleGetUserProfile(
  client: MattermostClient,
  args: GetUserProfileArgs
) {
  const { user_id } = args;
  if (!isValidMattermostId(user_id)) {
    return createErrorResult(createInvalidIdMessage("user_id"));
  }

  try {
    const user = await client.getUserProfile(user_id);
    
    // Format the response for better readability
    const formattedUser = {
      id: user.id,
      username: user.username,
      email: user.email,
      first_name: user.first_name,
      last_name: user.last_name,
      nickname: user.nickname,
      position: user.position,
      roles: user.roles,
      locale: user.locale,
      timezone: user.timezone,
      is_bot: user.is_bot,
      bot_description: user.bot_description,
      last_picture_update: user.last_picture_update,
      create_at: new Date(user.create_at).toISOString(),
      update_at: new Date(user.update_at).toISOString(),
    };
    
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(formattedUser, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error getting user profile:", error);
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
