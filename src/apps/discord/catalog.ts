import { readFileSync } from 'node:fs';
import type { AppCatalogAction, AppCatalogFile, AppCatalogSource, JsonSchema } from '../../app-sdk.js';
import { validateAppCatalog } from '../../app-manifest.js';

export const DISCORD_API_VERSION = 'discord-rest-v10';

export const DISCORD_CATALOG_SOURCE: AppCatalogSource = {
  name: 'Discord REST API',
  version: DISCORD_API_VERSION,
  license: 'MIT',
};

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type DiscordOperationCategory =
  | 'messages'
  | 'reactions'
  | 'channels'
  | 'threads'
  | 'users'
  | 'guilds'
  | 'webhooks';

export interface DiscordOperationSpec {
  name: string;
  category: DiscordOperationCategory;
  summary: string;
  method: HttpMethod;
  path: string;
  readOnly: boolean;
  queryParams?: readonly string[];
  pathParams?: readonly string[];
  auditReason?: boolean;
  multipart?: boolean;
  invariants?: string[];
  inputSchema: JsonSchema;
}

const snowflake: JsonSchema = { type: 'string', pattern: '^\\d{1,20}$', description: 'Discord Snowflake ID' };
const optionalReason: JsonSchema = { type: 'string', minLength: 1, maxLength: 512, description: 'Optional X-Audit-Log-Reason header' };

const uploadFileItem: JsonSchema = {
  anyOf: [
    { type: 'string', minLength: 1, maxLength: 200, description: 'Gallery drawing reference (drawing:<uuid>) resolved automatically to a multipart upload' },
    {
      type: 'object',
      properties: {
        file: { type: 'string', minLength: 1, maxLength: 1000, description: 'Absolute local file path on this host' },
        filename: { type: 'string', minLength: 1, maxLength: 255, description: 'Filename reported to Discord' },
        contentType: { type: 'string', minLength: 1, maxLength: 128, description: 'MIME content type' },
        description: { type: 'string', maxLength: 1024, description: 'Alt text description for this attachment' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        dataBase64: { type: 'string', minLength: 1, description: 'Base64-encoded file bytes (used for in-memory media assets)' },
        filename: { type: 'string', minLength: 1, maxLength: 255 },
        contentType: { type: 'string', minLength: 1, maxLength: 128 },
        description: { type: 'string', maxLength: 1024 },
      },
      required: ['dataBase64'],
      additionalProperties: false,
    },
  ],
};

const embedObject: JsonSchema = {
  type: 'object',
  properties: {
    title: { type: 'string', maxLength: 256 },
    description: { type: 'string', maxLength: 4096 },
    url: { type: 'string', maxLength: 2000 },
    timestamp: { type: 'string', maxLength: 64 },
    color: { type: 'integer', minimum: 0, maximum: 16777215 },
    footer: { type: 'object', properties: { text: { type: 'string', maxLength: 2048 }, icon_url: { type: 'string', maxLength: 2000 } }, required: ['text'], additionalProperties: true },
    image: { type: 'object', properties: { url: { type: 'string', maxLength: 2000 } }, required: ['url'], additionalProperties: true },
    thumbnail: { type: 'object', properties: { url: { type: 'string', maxLength: 2000 } }, required: ['url'], additionalProperties: true },
    author: { type: 'object', properties: { name: { type: 'string', maxLength: 256 }, url: { type: 'string', maxLength: 2000 }, icon_url: { type: 'string', maxLength: 2000 } }, required: ['name'], additionalProperties: true },
    fields: {
      type: 'array',
      maxItems: 25,
      items: {
        type: 'object',
        properties: { name: { type: 'string', maxLength: 256 }, value: { type: 'string', maxLength: 1024 }, inline: { type: 'boolean' } },
        required: ['name', 'value'],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: true,
};

const allowedMentionsObject: JsonSchema = {
  type: 'object',
  properties: {
    parse: { type: 'array', items: { type: 'string', enum: ['roles', 'users', 'everyone'] } },
    roles: { type: 'array', items: snowflake, maxItems: 100 },
    users: { type: 'array', items: snowflake, maxItems: 100 },
    replied_user: { type: 'boolean' },
  },
  additionalProperties: false,
};

const messageReferenceObject: JsonSchema = {
  type: 'object',
  properties: {
    type: { type: 'integer', enum: [0, 1] },
    message_id: snowflake,
    channel_id: snowflake,
    guild_id: snowflake,
    fail_if_not_exists: { type: 'boolean' },
  },
  required: ['message_id'],
  additionalProperties: false,
};

const attachmentMetaItem: JsonSchema = {
  type: 'object',
  properties: {
    id: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string', minLength: 1, maxLength: 32 }] },
    filename: { type: 'string', minLength: 1, maxLength: 255 },
    description: { type: 'string', maxLength: 1024 },
  },
  required: ['id'],
  additionalProperties: true,
};

export const DISCORD_OPERATIONS: readonly DiscordOperationSpec[] = [
  // --- Frequent operations ---
  {
    name: 'createMessage',
    category: 'messages',
    summary: 'Post a message to a guild text channel, thread, or DM channel. Supports text content, embeds, replies (message_reference), sticker_ids, and multipart file/drawing uploads (files).',
    method: 'POST',
    path: '/channels/{channel_id}/messages',
    pathParams: ['channel_id'],
    multipart: true,
    readOnly: false,
    invariants: ['Provide at least one of content, embeds, sticker_ids, components, or files.', 'Pass a drawing:<uuid> ID inside files to upload a generated image.'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        content: { type: 'string', maxLength: 2000, description: 'Message contents (up to 2000 characters)' },
        nonce: { anyOf: [{ type: 'string', maxLength: 25 }, { type: 'integer' }] },
        tts: { type: 'boolean' },
        embeds: { type: 'array', items: embedObject, maxItems: 10 },
        allowed_mentions: allowedMentionsObject,
        message_reference: messageReferenceObject,
        components: { type: 'array', items: { type: 'object', additionalProperties: true } },
        sticker_ids: { type: 'array', items: snowflake, maxItems: 3 },
        attachments: { type: 'array', items: attachmentMetaItem, maxItems: 10 },
        files: { type: 'array', items: uploadFileItem, maxItems: 10, description: 'Files or drawing:<uuid> references to upload as multipart attachments' },
        flags: { type: 'integer', minimum: 0 },
        enforce_nonce: { type: 'boolean' },
      },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getChannelMessages',
    category: 'messages',
    summary: 'Retrieve messages in a Discord channel or thread (newest first, up to 100).',
    method: 'GET',
    path: '/channels/{channel_id}/messages',
    pathParams: ['channel_id'],
    queryParams: ['around', 'before', 'after', 'limit'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        around: snowflake,
        before: snowflake,
        after: snowflake,
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getChannelMessage',
    category: 'messages',
    summary: 'Retrieve a specific message in a channel by ID.',
    method: 'GET',
    path: '/channels/{channel_id}/messages/{message_id}',
    pathParams: ['channel_id', 'message_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake, message_id: snowflake },
      required: ['channel_id', 'message_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'editMessage',
    category: 'messages',
    summary: 'Edit a previously sent message authored by this bot.',
    method: 'PATCH',
    path: '/channels/{channel_id}/messages/{message_id}',
    pathParams: ['channel_id', 'message_id'],
    multipart: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        message_id: snowflake,
        content: { anyOf: [{ type: 'string', maxLength: 2000 }, { type: 'null' }] },
        embeds: { anyOf: [{ type: 'array', items: embedObject, maxItems: 10 }, { type: 'null' }] },
        flags: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] },
        allowed_mentions: allowedMentionsObject,
        components: { anyOf: [{ type: 'array', items: { type: 'object', additionalProperties: true } }, { type: 'null' }] },
        attachments: { anyOf: [{ type: 'array', items: attachmentMetaItem, maxItems: 10 }, { type: 'null' }] },
        files: { type: 'array', items: uploadFileItem, maxItems: 10 },
      },
      required: ['channel_id', 'message_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'deleteMessage',
    category: 'messages',
    summary: 'Delete a message in a channel.',
    method: 'DELETE',
    path: '/channels/{channel_id}/messages/{message_id}',
    pathParams: ['channel_id', 'message_id'],
    auditReason: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake, message_id: snowflake, audit_log_reason: optionalReason },
      required: ['channel_id', 'message_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'createReaction',
    category: 'reactions',
    summary: 'Add a reaction from this bot to a message. Pass a Unicode emoji (e.g. "🔥") or custom emoji "name:id".',
    method: 'PUT',
    path: '/channels/{channel_id}/messages/{message_id}/reactions/{emoji}/@me',
    pathParams: ['channel_id', 'message_id', 'emoji'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        message_id: snowflake,
        emoji: { type: 'string', minLength: 1, maxLength: 128, description: 'Unicode emoji or custom emoji formatted as name:id' },
      },
      required: ['channel_id', 'message_id', 'emoji'],
      additionalProperties: false,
    },
  },
  {
    name: 'deleteOwnReaction',
    category: 'reactions',
    summary: 'Remove this bot’s own reaction from a message.',
    method: 'DELETE',
    path: '/channels/{channel_id}/messages/{message_id}/reactions/{emoji}/@me',
    pathParams: ['channel_id', 'message_id', 'emoji'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        message_id: snowflake,
        emoji: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['channel_id', 'message_id', 'emoji'],
      additionalProperties: false,
    },
  },
  {
    name: 'getReactions',
    category: 'reactions',
    summary: 'List users who reacted to a message with a given emoji.',
    method: 'GET',
    path: '/channels/{channel_id}/messages/{message_id}/reactions/{emoji}',
    pathParams: ['channel_id', 'message_id', 'emoji'],
    queryParams: ['type', 'after', 'limit'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        message_id: snowflake,
        emoji: { type: 'string', minLength: 1, maxLength: 128 },
        type: { type: 'integer', enum: [0, 1] },
        after: snowflake,
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['channel_id', 'message_id', 'emoji'],
      additionalProperties: false,
    },
  },
  {
    name: 'triggerTypingIndicator',
    category: 'channels',
    summary: 'Post a typing indicator to a channel (lasts ~10 seconds or until a message is sent).',
    method: 'POST',
    path: '/channels/{channel_id}/typing',
    pathParams: ['channel_id'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getChannel',
    category: 'channels',
    summary: 'Get a Discord channel or thread object by ID.',
    method: 'GET',
    path: '/channels/{channel_id}',
    pathParams: ['channel_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getUser',
    category: 'users',
    summary: 'Get a Discord user object by Snowflake ID.',
    method: 'GET',
    path: '/users/{user_id}',
    pathParams: ['user_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { user_id: snowflake },
      required: ['user_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getCurrentUser',
    category: 'users',
    summary: 'Get the authenticated bot user object (@me).',
    method: 'GET',
    path: '/users/@me',
    readOnly: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'getGuild',
    category: 'guilds',
    summary: 'Get a Discord guild (server) object by ID.',
    method: 'GET',
    path: '/guilds/{guild_id}',
    pathParams: ['guild_id'],
    queryParams: ['with_counts'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { guild_id: snowflake, with_counts: { type: 'boolean' } },
      required: ['guild_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getGuildChannels',
    category: 'guilds',
    summary: 'List all non-thread channels in a guild.',
    method: 'GET',
    path: '/guilds/{guild_id}/channels',
    pathParams: ['guild_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { guild_id: snowflake },
      required: ['guild_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'createDm',
    category: 'channels',
    summary: 'Open or retrieve a direct message (DM) channel with a user.',
    method: 'POST',
    path: '/users/@me/channels',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { recipient_id: snowflake },
      required: ['recipient_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'createThreadFromMessage',
    category: 'threads',
    summary: 'Start a public thread attached to an existing message in a guild channel.',
    method: 'POST',
    path: '/channels/{channel_id}/messages/{message_id}/threads',
    pathParams: ['channel_id', 'message_id'],
    auditReason: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        message_id: snowflake,
        name: { type: 'string', minLength: 1, maxLength: 100 },
        auto_archive_duration: { type: 'integer', enum: [60, 1440, 4320, 10080] },
        rate_limit_per_user: { type: 'integer', minimum: 0, maximum: 21600 },
        audit_log_reason: optionalReason,
      },
      required: ['channel_id', 'message_id', 'name'],
      additionalProperties: false,
    },
  },

  // --- Deferred operations (loaded on demand via find_tools per ADR-0023) ---
  {
    name: 'crosspostMessage',
    category: 'messages',
    summary: 'Crosspost a message in an announcement channel to following channels.',
    method: 'POST',
    path: '/channels/{channel_id}/messages/{message_id}/crosspost',
    pathParams: ['channel_id', 'message_id'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake, message_id: snowflake },
      required: ['channel_id', 'message_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'deleteUserReaction',
    category: 'reactions',
    summary: 'Remove another user’s reaction from a message (requires Manage Messages).',
    method: 'DELETE',
    path: '/channels/{channel_id}/messages/{message_id}/reactions/{emoji}/{user_id}',
    pathParams: ['channel_id', 'message_id', 'emoji', 'user_id'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        message_id: snowflake,
        emoji: { type: 'string', minLength: 1, maxLength: 128 },
        user_id: snowflake,
      },
      required: ['channel_id', 'message_id', 'emoji', 'user_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'deleteAllReactions',
    category: 'reactions',
    summary: 'Remove all reactions on a message (requires Manage Messages).',
    method: 'DELETE',
    path: '/channels/{channel_id}/messages/{message_id}/reactions',
    pathParams: ['channel_id', 'message_id'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake, message_id: snowflake },
      required: ['channel_id', 'message_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'deleteAllReactionsForEmoji',
    category: 'reactions',
    summary: 'Remove all reactions for a single emoji on a message (requires Manage Messages).',
    method: 'DELETE',
    path: '/channels/{channel_id}/messages/{message_id}/reactions/{emoji}',
    pathParams: ['channel_id', 'message_id', 'emoji'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        message_id: snowflake,
        emoji: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['channel_id', 'message_id', 'emoji'],
      additionalProperties: false,
    },
  },
  {
    name: 'bulkDeleteMessages',
    category: 'messages',
    summary: 'Delete 2–100 recent messages (under 2 weeks old) in a single request.',
    method: 'POST',
    path: '/channels/{channel_id}/messages/bulk-delete',
    pathParams: ['channel_id'],
    auditReason: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        messages: { type: 'array', items: snowflake, minItems: 2, maxItems: 100 },
        audit_log_reason: optionalReason,
      },
      required: ['channel_id', 'messages'],
      additionalProperties: false,
    },
  },
  {
    name: 'getPinnedMessages',
    category: 'messages',
    summary: 'List all pinned messages in a channel.',
    method: 'GET',
    path: '/channels/{channel_id}/pins',
    pathParams: ['channel_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'pinMessage',
    category: 'messages',
    summary: 'Pin a message in a channel.',
    method: 'PUT',
    path: '/channels/{channel_id}/pins/{message_id}',
    pathParams: ['channel_id', 'message_id'],
    auditReason: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake, message_id: snowflake, audit_log_reason: optionalReason },
      required: ['channel_id', 'message_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'unpinMessage',
    category: 'messages',
    summary: 'Unpin a message in a channel.',
    method: 'DELETE',
    path: '/channels/{channel_id}/pins/{message_id}',
    pathParams: ['channel_id', 'message_id'],
    auditReason: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake, message_id: snowflake, audit_log_reason: optionalReason },
      required: ['channel_id', 'message_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'startThreadWithoutMessage',
    category: 'threads',
    summary: 'Start a new thread in a channel without attaching it to an existing message.',
    method: 'POST',
    path: '/channels/{channel_id}/threads',
    pathParams: ['channel_id'],
    auditReason: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        name: { type: 'string', minLength: 1, maxLength: 100 },
        auto_archive_duration: { type: 'integer', enum: [60, 1440, 4320, 10080] },
        type: { type: 'integer', enum: [10, 11, 12] },
        invitable: { type: 'boolean' },
        rate_limit_per_user: { type: 'integer', minimum: 0, maximum: 21600 },
        audit_log_reason: optionalReason,
      },
      required: ['channel_id', 'name'],
      additionalProperties: false,
    },
  },
  {
    name: 'joinThread',
    category: 'threads',
    summary: 'Add the current bot user to a thread.',
    method: 'PUT',
    path: '/channels/{channel_id}/thread-members/@me',
    pathParams: ['channel_id'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'leaveThread',
    category: 'threads',
    summary: 'Remove the current bot user from a thread.',
    method: 'DELETE',
    path: '/channels/{channel_id}/thread-members/@me',
    pathParams: ['channel_id'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'addThreadMember',
    category: 'threads',
    summary: 'Add a user to a thread.',
    method: 'PUT',
    path: '/channels/{channel_id}/thread-members/{user_id}',
    pathParams: ['channel_id', 'user_id'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake, user_id: snowflake },
      required: ['channel_id', 'user_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'removeThreadMember',
    category: 'threads',
    summary: 'Remove a user from a thread.',
    method: 'DELETE',
    path: '/channels/{channel_id}/thread-members/{user_id}',
    pathParams: ['channel_id', 'user_id'],
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake, user_id: snowflake },
      required: ['channel_id', 'user_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'listThreadMembers',
    category: 'threads',
    summary: 'List members in a thread.',
    method: 'GET',
    path: '/channels/{channel_id}/thread-members',
    pathParams: ['channel_id'],
    queryParams: ['with_member', 'after', 'limit'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        with_member: { type: 'boolean' },
        after: snowflake,
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'listPublicArchivedThreads',
    category: 'threads',
    summary: 'List public archived threads in a channel.',
    method: 'GET',
    path: '/channels/{channel_id}/threads/archived/public',
    pathParams: ['channel_id'],
    queryParams: ['before', 'limit'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        before: { type: 'string', maxLength: 64 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'listActiveGuildThreads',
    category: 'threads',
    summary: 'List all active threads in a guild.',
    method: 'GET',
    path: '/guilds/{guild_id}/threads/active',
    pathParams: ['guild_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { guild_id: snowflake },
      required: ['guild_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'modifyChannel',
    category: 'channels',
    summary: 'Update a channel or thread’s settings (name, topic, archived, locked, etc.).',
    method: 'PATCH',
    path: '/channels/{channel_id}',
    pathParams: ['channel_id'],
    auditReason: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        name: { type: 'string', minLength: 1, maxLength: 100 },
        topic: { anyOf: [{ type: 'string', maxLength: 1024 }, { type: 'null' }] },
        archived: { type: 'boolean' },
        locked: { type: 'boolean' },
        auto_archive_duration: { type: 'integer', enum: [60, 1440, 4320, 10080] },
        rate_limit_per_user: { type: 'integer', minimum: 0, maximum: 21600 },
        audit_log_reason: optionalReason,
      },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getCurrentUserGuilds',
    category: 'users',
    summary: 'List guilds the bot user is a member of.',
    method: 'GET',
    path: '/users/@me/guilds',
    queryParams: ['before', 'after', 'limit', 'with_counts'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        before: snowflake,
        after: snowflake,
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        with_counts: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'getGuildMember',
    category: 'guilds',
    summary: 'Get a guild member object by guild ID and user ID.',
    method: 'GET',
    path: '/guilds/{guild_id}/members/{user_id}',
    pathParams: ['guild_id', 'user_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { guild_id: snowflake, user_id: snowflake },
      required: ['guild_id', 'user_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'listGuildMembers',
    category: 'guilds',
    summary: 'List members in a guild (requires Server Members intent for full lists).',
    method: 'GET',
    path: '/guilds/{guild_id}/members',
    pathParams: ['guild_id'],
    queryParams: ['limit', 'after'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: snowflake,
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
        after: snowflake,
      },
      required: ['guild_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'searchGuildMembers',
    category: 'guilds',
    summary: 'Search guild members whose username or nickname starts with a query string.',
    method: 'GET',
    path: '/guilds/{guild_id}/members/search',
    pathParams: ['guild_id'],
    queryParams: ['query', 'limit'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: snowflake,
        query: { type: 'string', minLength: 1, maxLength: 100 },
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
      },
      required: ['guild_id', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'listGuildEmojis',
    category: 'guilds',
    summary: 'List custom emojis available in a guild.',
    method: 'GET',
    path: '/guilds/{guild_id}/emojis',
    pathParams: ['guild_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { guild_id: snowflake },
      required: ['guild_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'listGuildStickers',
    category: 'guilds',
    summary: 'List custom stickers available in a guild.',
    method: 'GET',
    path: '/guilds/{guild_id}/stickers',
    pathParams: ['guild_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { guild_id: snowflake },
      required: ['guild_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getGuildRoles',
    category: 'guilds',
    summary: 'List roles in a guild.',
    method: 'GET',
    path: '/guilds/{guild_id}/roles',
    pathParams: ['guild_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { guild_id: snowflake },
      required: ['guild_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getChannelWebhooks',
    category: 'webhooks',
    summary: 'List webhooks configured on a channel.',
    method: 'GET',
    path: '/channels/{channel_id}/webhooks',
    pathParams: ['channel_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { channel_id: snowflake },
      required: ['channel_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'getGuildWebhooks',
    category: 'webhooks',
    summary: 'List all webhooks in a guild.',
    method: 'GET',
    path: '/guilds/{guild_id}/webhooks',
    pathParams: ['guild_id'],
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { guild_id: snowflake },
      required: ['guild_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'createWebhook',
    category: 'webhooks',
    summary: 'Create a webhook in a channel.',
    method: 'POST',
    path: '/channels/{channel_id}/webhooks',
    pathParams: ['channel_id'],
    auditReason: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: snowflake,
        name: { type: 'string', minLength: 1, maxLength: 80 },
        avatar: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        audit_log_reason: optionalReason,
      },
      required: ['channel_id', 'name'],
      additionalProperties: false,
    },
  },
  {
    name: 'executeWebhook',
    category: 'webhooks',
    summary: 'Post a message through an existing webhook.',
    method: 'POST',
    path: '/webhooks/{webhook_id}/{webhook_token}',
    pathParams: ['webhook_id', 'webhook_token'],
    queryParams: ['wait', 'thread_id'],
    multipart: true,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        webhook_id: snowflake,
        webhook_token: { type: 'string', minLength: 1, maxLength: 256 },
        wait: { type: 'boolean' },
        thread_id: snowflake,
        content: { type: 'string', maxLength: 2000 },
        username: { type: 'string', minLength: 1, maxLength: 80 },
        avatar_url: { type: 'string', maxLength: 2000 },
        tts: { type: 'boolean' },
        embeds: { type: 'array', items: embedObject, maxItems: 10 },
        allowed_mentions: allowedMentionsObject,
        attachments: { type: 'array', items: attachmentMetaItem, maxItems: 10 },
        files: { type: 'array', items: uploadFileItem, maxItems: 10 },
        flags: { type: 'integer', minimum: 0 },
      },
      required: ['webhook_id', 'webhook_token'],
      additionalProperties: false,
    },
  },
];

export const DISCORD_OPERATION_MAP = new Map<string, DiscordOperationSpec>(
  DISCORD_OPERATIONS.map(spec => [spec.name, spec]),
);

export const DISCORD_FREQUENT_OPERATIONS: string[] = [
  'createMessage',
  'getChannelMessages',
  'getChannelMessage',
  'editMessage',
  'deleteMessage',
  'createReaction',
  'deleteOwnReaction',
  'getReactions',
  'triggerTypingIndicator',
  'getChannel',
  'getUser',
  'getCurrentUser',
  'getGuild',
  'getGuildChannels',
  'createDm',
  'createThreadFromMessage',
];

export const DISCORD_STALE_ACTIONS: string[] = ['createMessage', 'createReaction'];
export const DISCORD_ENDS_THOUGHT_ACTIONS: string[] = ['createMessage', 'createReaction'];

export const discordCatalogActions: AppCatalogAction[] = DISCORD_OPERATIONS.map(spec => ({
  name: spec.name,
  category: spec.category,
  summary: spec.summary,
  inputSchema: spec.inputSchema,
  readOnly: spec.readOnly,
  ...(spec.invariants?.length ? { invariants: spec.invariants } : {}),
}));

let cachedCatalog: AppCatalogFile | undefined;

/**
 * Offline-safe static catalog loader (ADR-0020).
 * Reads `catalog.json` relative to `import.meta.url` and validates against `AppCatalogFile`.
 */
export function loadDiscordStaticCatalog(): AppCatalogFile {
  if (!cachedCatalog) {
    const rawText = readFileSync(new URL('./catalog.json', import.meta.url), 'utf8');
    cachedCatalog = validateAppCatalog(JSON.parse(rawText), 'discord/catalog.json');
  }
  return structuredClone(cachedCatalog);
}
