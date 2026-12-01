import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TSchema } from 'typebox';
import type {
  AppCatalogAction,
  AppCatalogFile,
  AppCatalogSource,
  AppPermissions,
  JsonSchema,
} from '../../app-sdk.js';
import { formatAppToolName, permitsOperation, validateAppCatalog } from '../../app-manifest.js';
import { conversationRef } from '../../identity.js';
import { sanitizeToolSchema } from '../../schema.js';

export interface SnowlumaActionDefinition {
  name: string;
  category?: string;
  summary?: string;
  readOnly: boolean;
  stream?: boolean;
  inputSchema: TSchema;
  invariants: string[];
  returns?: string;
  returnsSchema?: Record<string, unknown>;
  examples?: { summary: string; params: Record<string, unknown>; notes?: string }[];
}

export interface SnowlumaRawCatalog {
  source: Record<string, unknown>;
  actions: SnowlumaActionDefinition[];
}

/** Operations declared up front; remaining catalog actions defer behind `find_tools` (ADR-0023). */
export const SNOWLUMA_FREQUENT_ACTIONS: readonly string[] = [
  'send_group_msg',
  'send_private_msg',
  'set_group_reaction',
  'group_poke',
  'get_msg',
  'get_forward_msg',
  'fetch_custom_face_detail',
  'send_custom_face',
  'add_custom_face',
  'modify_custom_face',
  'delete_msg',
  'get_qzone_feeds',
  'get_qzone_msg_detail',
  'send_qzone_msg',
  'like_qzone',
  'comment_qzone',
  'get_ai_characters',
  'send_group_ai_record',
  'set_diy_online_status',
];

/** Outgoing social actions subject to stale-message skip (ADR-0002) and thought completion (ADR-0028). */
export const SNOWLUMA_SOCIAL_ACTIONS: readonly string[] = [
  'send_private_msg',
  'send_group_msg',
  'send_msg',
  'send_custom_face',
  'send_group_ai_record',
  'set_group_reaction',
  'set_msg_emoji_like',
  'send_poke',
  'friend_poke',
  'group_poke',
];

const oneBotSegment = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    data: { type: 'object' },
  },
  required: ['type', 'data'],
};

const forwardNode = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    data: { type: 'object' },
  },
};

const flashFile = {
  type: 'object',
  properties: {
    file: { type: 'string' },
    name: { type: 'string' },
  },
  required: ['file'],
};

const forwardNewsItem = {
  type: 'object',
  properties: {
    text: { type: 'string' },
  },
  required: ['text'],
};

// Upstream definitions are local dependencies under their own license, not project source.
// Both src/apps/snowluma/ and dist/apps/snowluma/ resolve this default to the checkout's ignored cache directory.
const catalogs = new Map<string, SnowlumaRawCatalog>();

export function defaultSnowlumaCatalogPath(): string {
  return process.env.QIUYUE_SNOWLUMA_CATALOG
    || fileURLToPath(new URL('../../../.qiuyue-cache/snowluma/catalog.json', import.meta.url));
}

export function clearSnowlumaCatalogCache(): void {
  catalogs.clear();
}

function parseRawSnowlumaCatalog(rawText: string): SnowlumaRawCatalog {
  const catalog = JSON.parse(rawText) as SnowlumaRawCatalog;
  if (!catalog?.source || typeof catalog.source !== 'object' || Array.isArray(catalog.source) || !Array.isArray(catalog.actions) || !catalog.actions.length) {
    throw new Error('The local SnowLuma catalog must include source metadata and a non-empty actions array.');
  }
  const names = new Set<string>();
  for (const action of catalog.actions) {
    if (!action || typeof action.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(action.name) || names.has(action.name)) {
      throw new Error(`Invalid or duplicate native action: ${String(action?.name)}`);
    }
    if ((action.inputSchema as Record<string, unknown>)?.type !== 'object' || typeof action.readOnly !== 'boolean' || !Array.isArray(action.invariants)) {
      throw new Error(`Invalid native action definition: ${action.name}`);
    }
    names.add(action.name);
  }
  return catalog;
}

/** Load and validate the local SnowLuma catalog, throwing setup instructions if missing (ADR-0010). */
export function getSnowlumaCatalog(file = defaultSnowlumaCatalogPath()): SnowlumaRawCatalog {
  const cached = catalogs.get(file);
  if (cached) return cached;
  let rawText: string;
  try {
    rawText = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(
      'Cannot read the local SnowLuma catalog. See THIRD_PARTY_NOTICES.md, then run npm run sync:snowluma for permitted local use, or set QIUYUE_SNOWLUMA_CATALOG to an existing catalog file.',
      { cause: error },
    );
  }
  const catalog = parseRawSnowlumaCatalog(rawText);
  catalogs.set(file, catalog);
  return catalog;
}

/**
 * Normalize SnowLuma parameter schemas to single scalar top-level types and sanitize for cross-provider tool calling (ADR-0010 / ADR-0023).
 */
export function normalizeSnowlumaActionSchema(action: Pick<SnowlumaActionDefinition, 'name' | 'inputSchema'>): JsonSchema {
  const schema = action.inputSchema as Record<string, any>;
  const props = schema?.properties;
  if (!props || typeof props !== 'object') {
    return sanitizeToolSchema(action.inputSchema) as JsonSchema;
  }
  let changed = false;
  const nextProps: Record<string, unknown> = { ...props };
  for (const [key, value] of Object.entries(props)) {
    if (!value || typeof value !== 'object') continue;
    const desc = typeof (value as { description?: unknown }).description === 'string'
      ? (value as { description: string }).description
      : '';
    if (key === 'content' && (action.name === 'comment_qzone_public_feed' || action.name === 'reply_qzone_public_feed')) {
      const { anyOf: _anyOf, oneOf: _oneOf, ...rest } = value as Record<string, unknown>;
      nextProps[key] = {
        ...rest,
        type: 'string',
        minLength: 1,
        description: action.name === 'comment_qzone_public_feed' ? '非空评论文本，原样发送。' : '非空回复文本，原样发送。',
      };
      changed = true;
      continue;
    }
    if ('type' in value || 'anyOf' in value || 'oneOf' in value) continue;
    if (key === 'message' && desc.includes('OneBot message')) {
      nextProps[key] = {
        ...value,
        description: 'Array of OneBot message segments, e.g. [{"type":"text","data":{"text":"..."}}]. In segment arrays, text segments whose text field is exactly "" are compatibility placeholders and do not count as sendable segments; missing, null, and whitespace-only text remain subject to normal validation.',
        type: 'array',
        items: oneBotSegment,
      };
      changed = true;
    } else if ((key === 'messages' || key === 'message') && /forward_msg$/.test(action.name)) {
      nextProps[key] = { ...value, type: 'array', items: forwardNode };
      changed = true;
    } else if (key === 'news' && /forward_msg$/.test(action.name)) {
      nextProps[key] = { ...value, type: 'array', items: forwardNewsItem };
      changed = true;
    } else if (key === 'files' && action.name === 'create_flash_task') {
      nextProps[key] = { ...value, description: '文件数组，每项为 { file, name? }。', type: 'array', items: flashFile };
      changed = true;
    } else if (key === 'headers' && action.name === 'download_file') {
      nextProps[key] = { ...value, type: 'object', additionalProperties: { type: 'string' } };
      changed = true;
    } else if (key === 'busid' && action.name === 'get_group_file_url') {
      nextProps[key] = { ...value, type: 'integer' };
      changed = true;
    }
  }
  const normalized = changed ? { ...schema, properties: nextProps } : action.inputSchema;
  return sanitizeToolSchema(normalized as TSchema) as JsonSchema;
}

export function normalizeSnowlumaCatalogSource(rawSource: Record<string, unknown>): AppCatalogSource {
  const name = typeof rawSource.name === 'string' && rawSource.name.trim()
    ? rawSource.name.trim()
    : 'SnowLuma';
  const version = typeof rawSource.version === 'string' && rawSource.version.trim()
    ? rawSource.version.trim()
    : typeof rawSource.sdkVersion === 'string' && rawSource.sdkVersion.trim()
      ? rawSource.sdkVersion.trim()
      : typeof rawSource.commit === 'string' && rawSource.commit.trim()
        ? rawSource.commit.trim()
        : 'local';
  const license = typeof rawSource.license === 'string'
    ? rawSource.license
    : 'See .qiuyue-cache/snowluma/LICENSE';
  const url = typeof rawSource.url === 'string'
    ? rawSource.url
    : typeof rawSource.repository === 'string'
      ? rawSource.repository
      : undefined;

  return {
    ...rawSource,
    name,
    version,
    license,
    ...(url !== undefined ? { url } : {}),
  };
}

/**
 * Offline-safe static SnowLuma catalog reader for `AppRegistry`, WebUI, and `validate` (ADR-0020).
 * Returns `undefined` if the local cache file does not exist so non-QQ deployments keep working offline.
 */
export function loadSnowlumaStaticCatalog(file = defaultSnowlumaCatalogPath()): AppCatalogFile | undefined {
  let rawText: string;
  try {
    rawText = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const raw = parseRawSnowlumaCatalog(rawText);
  const actionNames = new Set(raw.actions.map(action => action.name));
  const frequent = SNOWLUMA_FREQUENT_ACTIONS.filter(name => actionNames.has(name));
  const actions: AppCatalogAction[] = raw.actions.map(action => ({
    name: action.name,
    ...(action.category !== undefined ? { category: action.category } : {}),
    ...(action.summary !== undefined ? { summary: action.summary } : {}),
    readOnly: action.readOnly,
    ...(action.stream !== undefined ? { stream: action.stream } : {}),
    inputSchema: normalizeSnowlumaActionSchema(action),
    invariants: [...action.invariants],
    ...(action.returns !== undefined ? { returns: action.returns } : {}),
    ...(action.returnsSchema !== undefined ? { returnsSchema: action.returnsSchema } : {}),
    ...(action.examples !== undefined ? { examples: action.examples } : {}),
  }));

  return validateAppCatalog(
    {
      source: normalizeSnowlumaCatalogSource(raw.source),
      ...(frequent.length ? { frequent } : {}),
      actions,
    },
    file,
  );
}

export function findSnowlumaAction(name: string, file?: string): SnowlumaActionDefinition {
  const action = getSnowlumaCatalog(file).actions.find(item => item.name === name);
  if (!action) throw new Error(`Unknown SnowLuma interface: ${name}`);
  return action;
}

export function allowedSnowlumaAction(action: Pick<SnowlumaActionDefinition, 'name'>, permissions: AppPermissions): boolean {
  return permitsOperation(permissions, action.name);
}

/** The native QQ target conversation for an operation's arguments. */
export function snowlumaConversation(
  _operation: string,
  args: Record<string, unknown>,
): { type: 'group' | 'private'; id: string } | undefined {
  const { group_id: group, user_id: user, message_type: type } = args;
  if (group != null && type !== 'private') return { type: 'group', id: String(group) };
  return user != null ? { type: 'private', id: String(user) } : undefined;
}

/** Canonical conversation reference for a SnowLuma operation's arguments. */
export function snowlumaChat(args: unknown, accountId: string): string | undefined {
  const target = snowlumaConversation('', (args ?? {}) as Record<string, unknown>);
  return target ? conversationRef({ platform: 'qq', accountId }, target.type, target.id) : undefined;
}

export interface BuildCatalogActionsOptions {
  readonly instanceId: string;
  readonly stickersEnabled: boolean;
  readonly facesEnabled: boolean;
  readonly canModifyCustomFace: boolean;
}

/** Build runtime `AppCatalogAction[]` with normalized schemas, common-action guidance, and optional `add_custom_face.desc`. */
export function buildSnowlumaCatalogActions(
  rawActions: readonly SnowlumaActionDefinition[],
  options: BuildCatalogActionsOptions,
): AppCatalogAction[] {
  const q = (op: string) => formatAppToolName(options.instanceId, op, true);
  const quoteGuidance =
    'Pass message as an array of OneBot segments, for example [{"type":"text","data":{"text":"..."}}]. To quote a message, make the first segment {"type":"reply","data":{"id":"<messageId>"}} using the messageId of an actual message event or send receipt (negative values are valid), followed by text segments, for example [{"type":"reply","data":{"id":"-12"}},{"type":"text","data":{"text":"..."}}].';

  const addCustomFaceGuidance = !options.stickersEnabled
    ? `Use an accessible image URL, base64:// data, or a file:// path on the SnowLuma server for file. Check the receipt to confirm success; after a successful save, use its returned emoji_id with ${q('modify_custom_face')} to add a description based on the image actually seen. If the outcome is unknown, verify it before taking further action.`
    : options.canModifyCustomFace
      ? `Use an accessible image URL, base64:// data, or a file:// path on the SnowLuma server for file. Pass desc with a concise description of the image as you actually saw it and its suitable emotional or conversational use: once the save succeeds, it is set with ${q('modify_custom_face')} as an action of its own within this call, whose outcome appears as described in the result, so you can save a sticker and send it or reply in the same batch. QQ keeps one copy of an image, so alreadySaved means it was saved before and this only moved it to the front; a description it already has is kept rather than replaced by desc, so use ${q('modify_custom_face')} if that one is wrong. If the outcome is unknown, verify it before taking further action.`
      : `Use an accessible image URL, base64:// data, or a file:// path on the SnowLuma server for file. Check the receipt to confirm success; after a successful save, use its returned emoji_id with ${q('modify_custom_face')} to add a description based on the image actually seen. QQ keeps one copy of an image, so alreadySaved means it was saved before and this only moved it to the front; keep its description unless it is wrong. If the outcome is unknown, verify it before taking further action.`;

  const usageNotes: Record<string, string> = {
    set_diy_online_status:
      'Keep wording brief, for example 听歌中. If QQ returns "set status fail", it rejected the status; choose shorter, simpler wording before another attempt. QQ does not report the specific reason for this rejection.',
    send_group_msg: quoteGuidance,
    send_private_msg: quoteGuidance,
    get_forward_msg:
      'Pass the forward resource id shown in [forwarded chat <id>] (or forward_id in a card), not a regular numeric message_id. Returns native forwarded message data together with a compact readable transcript.',
    set_group_reaction: options.facesEnabled
      ? `code is a QQ system face ID, or the code point of a Unicode emoji. Use ${q('view_face')} to see what a system face looks like before choosing one you do not know.`
      : 'code is a QQ system face ID, or the code point of a Unicode emoji.',
    fetch_custom_face_detail:
      'Returns saved emoji_id values, image URLs, and possibly empty descriptions. Choose based on actual content; do not guess image meanings.',
    send_custom_face:
      `Use an emoji_id from an actual ${q('fetch_custom_face_detail')} result, ${q('add_custom_face')} receipt, or saved sticker an observation names. For a group pass group_id=<actual group ID> and emoji_id=<saved ID>; for a private chat use user_id instead. Specify only one target.`,
    add_custom_face: addCustomFaceGuidance,
    modify_custom_face:
      `Set desc to a concise description of the actual image and its suitable emotional or conversational use. Use the emoji_id returned by a successful ${q('add_custom_face')} or an actual ${q('fetch_custom_face_detail')} result; do not guess image content.`,
    delete_msg:
      'The message_id must come from an actual message event or send receipt; negative values may also be valid.',
    get_qzone_feeds:
      'A post tid may be null. For pagination use next_cursor unchanged; do not invent a missing tid or content.',
    get_qzone_msg_detail:
      'Query using the actual post tid and its owner target_uin. Omitting target_uin refers to your own Qzone. Inline replies may be incomplete.',
    send_qzone_msg:
      'When ugc_right is omitted, the default is visible to everyone; 4 means friends only, 64 means only yourself, and 16 or 128 also requires target_uins. For example, use ugc_right=64 for yourself only; choose a visibility matching the sharing scope.',
    like_qzone:
      'Use tid and target_uin from an actual post; omitting target_uin refers to your own Qzone. abstime may be the actual posting time.',
    send_group_ai_record:
      `Sends the text as an AI voice message to the group directly; group chats only. This is synthesized speech, not singing. Use a character_id from an actual ${q('get_ai_characters')} result unchanged. Keep the text short.`,
    comment_qzone:
      'tid and target_uin identify the post and its author. To reply to a top-level comment, provide both its comment_id and comment_uin (for example, comment_id="0" is valid). For a nested reply, use the parent comment ID and author and provide both target reply_uin and reply_name. Replies do not support images.',
  };

  return rawActions.map(action => {
    let inputSchema = normalizeSnowlumaActionSchema(action);
    if (action.name === 'add_custom_face' && options.stickersEnabled && options.canModifyCustomFace) {
      const baseProps = (inputSchema.properties && typeof inputSchema.properties === 'object'
        ? inputSchema.properties
        : {}) as Record<string, unknown>;
      inputSchema = sanitizeToolSchema({
        ...inputSchema,
        properties: {
          ...baseProps,
          desc: {
            type: 'string',
            minLength: 1,
            maxLength: 500,
            description: `Description of the image as actually seen and its suitable emotional or conversational use, set with ${q('modify_custom_face')} once the save succeeds`,
          },
        },
      } as TSchema) as JsonSchema;
    }

    const extraUsage = usageNotes[action.name];
    const invariants = [
      ...action.invariants,
      ...(action.stream ? ['Streaming results return an array of raw data frames in arrival order.'] : []),
      ...(extraUsage ? [extraUsage] : []),
    ];

    return {
      name: action.name,
      ...(action.category !== undefined ? { category: action.category } : {}),
      ...(action.summary !== undefined ? { summary: action.summary } : {}),
      readOnly: action.readOnly,
      ...(action.stream !== undefined ? { stream: action.stream } : {}),
      inputSchema,
      invariants,
      ...(action.returns !== undefined ? { returns: action.returns } : {}),
      ...(action.returnsSchema !== undefined ? { returnsSchema: action.returnsSchema } : {}),
      ...(action.examples !== undefined ? { examples: action.examples } : {}),
    };
  });
}
