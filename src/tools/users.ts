import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { join } from "node:path";
import { MattermostAuthenticationError } from "../authentication/runtime.js";
import { MattermostClient } from "../client.js";
import { DownloadProfilePicturesArgs, GetUsersArgs, GetUserProfileArgs, GetChannelUsersArgs, User } from "../types.js";
import { createErrorResult } from "./errorResult.js";
import {
  NODE_FILE_SYSTEM,
  assertTargetWritable,
  decideInlineImage,
  prepareDownloadDirectory,
  saveDownload,
} from "./files.js";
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

export const MAX_PROFILE_PICTURE_USERS = 50;
export const INVALID_USER_IDS_MESSAGE = `Invalid user_ids: expected 1 to ${MAX_PROFILE_PICTURE_USERS} 26-character Mattermost ids`;

/** Mattermost converts every profile picture to PNG */
const PROFILE_PICTURE_MIME_TYPE = "image/png";

export const downloadProfilePicturesTool: Tool = {
  name: "mattermost_download_profile_pictures",
  description: `Download the profile pictures of up to ${MAX_PROFILE_PICTURE_USERS} users to the server's download directory and return their absolute paths. Each picture is saved as {user_id}_avatar.png, replacing an earlier download. With inline=true pictures up to 1 MB are also returned as image content.`,
  inputSchema: {
    type: "object",
    properties: {
      user_ids: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        description: "The IDs of the users (26 characters each)",
      },
      inline: {
        type: "boolean",
        description: "If true, also return the pictures as image content",
        default: false,
      },
    },
    required: ["user_ids"],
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

export async function handleDownloadProfilePictures(
  client: MattermostClient,
  args: DownloadProfilePicturesArgs,
  dependencies: { downloadDirectory: string } = { downloadDirectory: client.downloadDirectory }
) {
  const { user_ids, inline = false } = args;
  if (!Array.isArray(user_ids) || !user_ids.every(isValidMattermostId)) {
    return createErrorResult(INVALID_USER_IDS_MESSAGE);
  }
  const userIds = [...new Set(user_ids)];
  if (userIds.length === 0 || userIds.length > MAX_PROFILE_PICTURE_USERS) {
    return createErrorResult(INVALID_USER_IDS_MESSAGE);
  }

  try {
    const directory = await prepareDownloadDirectory(dependencies.downloadDirectory);
    const pictures: Array<Record<string, string | number>> = [];
    const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
    let failures = 0;

    for (const userId of userIds) {
      try {
        const path = join(directory, `${userId}_avatar.png`);
        await assertTargetWritable(path, true);
        await saveDownload(() => client.getUserImage(userId), path);
        const { size } = await NODE_FILE_SYSTEM.stat(path);
        const picture: Record<string, string | number> = { user_id: userId, path, size };
        if (inline) {
          const decision = decideInlineImage(PROFILE_PICTURE_MIME_TYPE, size);
          if (decision.inline) {
            const data = (await NODE_FILE_SYSTEM.readFile(path)).toString("base64");
            images.push({ type: "image", data, mimeType: PROFILE_PICTURE_MIME_TYPE });
          } else {
            picture.inline_skipped_reason = decision.reason;
          }
        }
        pictures.push(picture);
      } catch (error) {
        /* Sign-in failed or the call was cancelled: the next user would hit the same */
        if (error instanceof MattermostAuthenticationError) {
          throw error;
        }
        console.error("Error downloading profile picture:", error);
        failures++;
        pictures.push({ user_id: userId, error: error instanceof Error ? error.message : String(error) });
      }
    }

    return {
      content: [{ type: "text" as const, text: JSON.stringify({ pictures }, null, 2) }, ...images],
      ...(failures === userIds.length ? { isError: true } : {}),
    };
  } catch (error) {
    console.error("Error downloading profile pictures:", error);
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
