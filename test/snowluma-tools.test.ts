import { snowlumaToolsPlugin } from '../src/plugins/snowluma-tools.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Compile } from 'typebox/compile';
import { SnowLumaActionError as SnowLumaApiError } from '../src/adapters/snowluma/index.js';
const unsupportedActions = ['unsupported_test_action', '.compatibility_action'];
import { fauxAssistantMessage as answer, fauxToolCall as call, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import { allowedSnowLumaAction, findSnowLumaAction, getSnowLumaCatalog } from '../src/adapters/snowluma/catalog.js';
import { sanitizeToolSchema } from '../src/schema.js';
import { loadConfig } from '../src/config.js';
import { config, event, fixture, qqEvent, textMsg } from './helpers.js';

test('generated native tools expose canonical native names and schemas directly', async () => {
  const f = fixture();
  f.brain.thought.lifeOnly = false;
  try {
    assert.equal(snowlumaCatalog.length, 212);
    assert.equal(new Set(snowlumaCatalog.map(action => action.name)).size, snowlumaCatalog.length);
    for (const action of snowlumaCatalog) {
      Compile(action.inputSchema);
      assert.match(action.name, /^[a-zA-Z0-9_-]{1,64}$/);
      const tool = f.tools.current().find(tool => tool.name === `qq_main__${action.name}`)!;
      assert.ok(tool, action.name);
      // Every declared schema is sanitized (no additionalProperties: true, no untyped properties);
      // add_custom_face also takes the description it is saved with, and untyped SnowLuma fields gain explicit types.
      const sanitized = sanitizeToolSchema(action.inputSchema) as Record<string, any>;
      assert.doesNotMatch(JSON.stringify(tool.parameters), /"additionalProperties":true/);
      for (const [key, prop] of Object.entries((tool.parameters as any).properties ?? {})) {
        const schema = prop as Record<string, unknown>;
        assert.ok(typeof schema.type === 'string' || Array.isArray(schema.enum) || Object.hasOwn(schema, 'const'), `${action.name}.${key} must declare a scalar top-level type`);
        assert.equal(schema.anyOf, undefined, `${action.name}.${key} must not expose a mixed top-level anyOf`);
        assert.equal(schema.oneOf, undefined, `${action.name}.${key} must not expose a mixed top-level oneOf`);
      }
      if (action.name === 'add_custom_face') assert.deepEqual({ ...tool.parameters, properties: { ...(tool.parameters as any).properties, desc: undefined } }, { ...sanitized, properties: { ...sanitized.properties, desc: undefined } });
      else if (['send_group_msg', 'send_private_msg', 'send_msg'].includes(action.name)) {
        const msg = (tool.parameters as any).properties.message;
        assert.equal(msg.type, 'array', action.name);
        assert.equal(msg.items?.type, 'object', action.name);
        assert.equal(msg.anyOf, undefined, action.name);
        assert.deepEqual({ ...tool.parameters, properties: { ...(tool.parameters as any).properties, message: undefined } }, { ...sanitized, properties: { ...sanitized.properties, message: undefined } });
      } else if (['create_flash_task', 'download_file', 'get_group_file_url', 'comment_qzone_public_feed', 'reply_qzone_public_feed', 'send_forward_msg', 'send_group_forward_msg', 'send_private_forward_msg', 'upload_forward_msg'].includes(action.name)) {
        assert.deepEqual(Object.keys((tool.parameters as any).properties ?? {}).sort(), Object.keys(sanitized.properties ?? {}).sort(), action.name);
      } else assert.deepEqual(tool.parameters, sanitized);
      const common = ['send_group_msg', 'send_private_msg', 'set_group_reaction', 'group_poke', 'get_msg', 'get_forward_msg', 'fetch_custom_face_detail', 'send_custom_face', 'add_custom_face', 'modify_custom_face', 'delete_msg', 'get_qzone_feeds', 'get_qzone_msg_detail', 'send_qzone_msg', 'like_qzone', 'comment_qzone', 'get_ai_characters', 'send_group_ai_record', 'set_diy_online_status'].includes(action.name);
      // A seldom-used interface says what it is and no more, and is loaded on demand where the model's API can do that (ADR-0023).
      if (!common) assert.equal(tool.description.replaceAll('qq_main__', ''), action.summary ?? action.name);
      assert.equal((tool as { defer?: boolean }).defer ?? false, !common, action.name);
      assert.equal(findSnowLumaAction(action.name), action);
    }
  } finally { f.store.close(); }
});

test('the native-tool plugin can be switched off while perception, memory, and other plugins continue', async () => {
  const f = fixture(); f.brain.thought.lifeOnly = false;
  try {
    const held = f.tools.current().find(tool => tool.name === "qq_main__send_group_msg")!;
    f.cfg.plugins['qq-main-snowluma-tools'] = false;
    const offered = new Set(f.tools.current().map(tool => tool.name));
    assert.ok(snowlumaCatalog.every(action => !offered.has(`qq_main__${action.name}`)));
    assert.ok(offered.has('find_tools'));
    assert.ok(offered.has('remember') && offered.has('recall') && offered.has('qq_main__view_face') && offered.has('qq_main__share_qzone_feed'));
    await assert.rejects(held.execute('held', { group_id: 100, message: 'stale' }), /Plugin qq-main-snowluma-tools is disabled/);
    assert.deepEqual(f.sent, []); assert.equal(f.store.actions().length, 0);
    event(f.store, 'A message still arrives');
    f.faux.setResponses([answer('Observed')]); await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.pending(), 0); assert.equal(f.faux.state.callCount, 1);
    f.store.setSetting('lifeEnabled', true); f.store.schedule('Free time', 'life', Date.now()); f.store.enqueueDue();
    f.faux.setResponses([context => {
      const observation = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations')));
      assert.match(observation, /Write or reread your diary/);
      assert.match(observation, /Share a Qzone post/);
      assert.doesNotMatch(observation, /Browse friends' Qzone feeds|Change your QQ signature|Collect or organize saved stickers/);
      return answer('Rest');
    }]);
    await f.brain.run(f.store.claim(10)!);
    f.cfg.plugins['qq-main-snowluma-tools'] = true;
    assert.ok(f.tools.current().some(tool => tool.name === "qq_main__send_group_msg"));
  } finally { f.store.close(); }
});

test('common social tools include guidance for real identifiers and space visibility', () => {
  const f = fixture();
  try {
    const descriptions = new Map(f.tools.current().map(tool => [tool.name, tool.description]));
    for (const name of ['fetch_custom_face_detail', 'send_custom_face', 'add_custom_face', 'modify_custom_face', 'delete_msg', 'get_qzone_feeds', 'get_qzone_msg_detail', 'send_qzone_msg', 'like_qzone', 'comment_qzone']) {
      assert.match(descriptions.get(`qq_main__${name}`)!, new RegExp(`SnowLuma native interface qq_main__${name}`));
    }
    assert.match(descriptions.get('qq_main__send_custom_face')!, /fetch_custom_face_detail.*actual/);
    assert.match(descriptions.get('qq_main__add_custom_face')!, /desc.*actually saw.*once the save succeeds.*modify_custom_face.*same batch/);
    assert.match(descriptions.get('qq_main__modify_custom_face')!, /desc.*actual image.*emoji_id/);
    assert.match(descriptions.get('qq_main__delete_msg')!, /negative values may also be valid/);
    assert.match(descriptions.get('qq_main__send_qzone_msg')!, /default is visible to everyone.*64 means only yourself.*target_uins/);
    assert.match(descriptions.get('qq_main__comment_qzone')!, /parent comment ID.*reply_uin.*reply_name/);
  } finally { f.store.close(); }
});

test('find_tools documents a tool by its own or its native name, suggests near names, and knows nothing of a denied tool', async () => {
  const f = fixture();
  f.brain.thought.lifeOnly = false;
  try {
    const find = async (names: string[]) => JSON.parse(((await f.tools.current().find(tool => tool.name === 'find_tools')!.execute('find', { names })).content[0] as { text: string }).text);
    const found = await find(['qq_main__get_group_member_info', 'qq_main__get_forward_msg', 'send_private_msg', 'remember']);
    assert.deepEqual(found.tools.map((tool: { name: string; status: string }) => [tool.name, tool.status]), [['qq_main__get_group_member_info', 'available'], ['qq_main__get_forward_msg', 'available'], ['qq_main__send_private_msg', 'available'], ['remember', 'available']]);
    // Deferred tools carry only their summary in the declaration; find_tools adds full catalog documentation.
    const memberInfo = findSnowLumaAction('get_group_member_info');
    assert.equal(found.tools[0].description, memberInfo.summary);
    assert.deepEqual(found.tools[0].documentation, JSON.parse(JSON.stringify({ category: memberInfo.category, returns: memberInfo.returns, returnsSchema: memberInfo.returnsSchema, examples: memberInfo.examples, invariants: memberInfo.invariants, readOnly: memberInfo.readOnly, stream: false })));
    const forward = findSnowLumaAction('get_forward_msg');
    assert.match(found.tools[1].description, /compact readable transcript/);
    assert.deepEqual(found.tools[1].documentation, JSON.parse(JSON.stringify({ category: forward.category, returns: forward.returns, returnsSchema: forward.returnsSchema, examples: forward.examples, invariants: forward.invariants, readOnly: forward.readOnly, stream: false })));
    assert.match(found.tools[2].description, /To quote a message/);
    assert.equal('documentation' in found.tools[3], false);
    assert.equal('note' in found, false);
    const missing = await find(['qq_main__get_forward', 'Martian weather']);
    assert.deepEqual(missing.tools, []);
    assert.ok(missing.unknown[0].similar.includes('qq_main__get_forward_msg'));
    assert.deepEqual(missing.unknown[1], { name: 'Martian weather', similar: [] });
    f.cfg.adapters[0]!.tools = { allow: '*', deny: ['send_private_msg'] };
    assert.ok(!f.tools.current().some(tool => tool.name === "qq_main__send_private_msg"));
    assert.deepEqual((await find(['qq_main__send_private_msg'])).tools, []);
  } finally { f.store.close(); }
});

test('names outside the catalog cannot be found or described and canonical schemas omit duplicate fields', async () => {
  const f = fixture();
  f.brain.thought.lifeOnly = false;
  try {
    const names = new Set(snowlumaCatalog.map(action => action.name));
    const find = f.tools.current().find(tool => tool.name === 'find_tools')!;
    for (const name of unsupportedActions) {
      assert.throws(() => findSnowLumaAction(name), /Unknown/);
      const answer = JSON.parse(((await find.execute('find', { names: [name, `qq_main__${name}`] })).content[0] as { text: string }).text);
      assert.deepEqual([answer.tools, answer.unknown.length], [[], 2]);
    }
    assert.doesNotMatch(JSON.stringify(snowlumaCatalog), /"aliases"|兼容/);
    const notice = findSnowLumaAction('_get_group_notice').returnsSchema as any;
    assert.ok(notice.items.properties.message.properties.image);
    assert.ok(!notice.items.properties.message.properties.images);
    assert.ok(!notice.items.properties.message.required.includes('images'));
    const task = findSnowLumaAction('create_flash_task').returnsSchema as any;
    assert.ok(task.properties.fileset_id); assert.ok(!task.properties.task_id);
    assert.ok(!task.required.includes('task_id'));
    const credentials = findSnowLumaAction('get_credentials').returnsSchema as any;
    assert.ok(credentials.properties.token); assert.ok(!credentials.properties.csrf_token);
    assert.ok(!credentials.required.includes('csrf_token'));
    assert.ok(!(findSnowLumaAction('fetch_custom_face_detail').returnsSchema as any).items.properties.resId);
    assert.ok(!(findSnowLumaAction('get_group_share_link').inputSchema as any).properties.src_id);
    const user = findSnowLumaAction('get_stranger_info').returnsSchema as any;
    assert.ok(user.properties.qq_level); assert.ok(user.properties.extStatus);
    for (const name of ['qqLevel', 'level', 'ext_status', 'is_vip']) assert.ok(!user.properties[name]);
  } finally { f.store.close(); }
});

test('all interfaces are callable and detail queries leave the model tool prefix unchanged across turns and restart', async () => {
  const f = fixture(); let prefix: ReturnType<typeof getCurrentTools> = [];
  try {
    event(f.store, 'Look at Qzone and forwarded messages');
    f.faux.setResponses([
      context => { prefix = structuredClone(getCurrentTools(context.messages)); assert.ok(prefix.some(tool => tool.name === "qq_main__get_forward_msg")); return answer(call("find_tools", { names: ['get_forward_msg', 'qq_main__get_qzone_msg_list'] })); },
      context => {
        assert.deepEqual(getCurrentTools(context.messages), prefix);
        assert.match(JSON.stringify(context.messages.at(-1)), /returnsSchema/);
        assert.ok(context.messages.length && JSON.stringify(context).length < f.cfg.limits.contextTokens * 8);
        return answer([call("qq_main__get_forward_msg", { id: 'forward:1' }), call("qq_main__get_qzone_msg_list", { target_uin: 7, num: 5 })]);
      },
      answer(call("find_tools", { names: ['qq_main__get_group_member_info'] })),
      context => {
        assert.deepEqual(getCurrentTools(context.messages), prefix);
        return answer('Observe first');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent.map(item => item.kind), ['get_forward_msg', 'get_qzone_msg_list']);
    assert.equal(f.store.actions().length, 0);
    assert.ok(f.store.recent(10).some(item => item.kind === 'adapter:qq_main:get_forward_msg'));
    f.restart(); event(f.store, 'A new run');
    f.faux.setResponses([context => { assert.deepEqual(getCurrentTools(context.messages), prefix); return answer('Rest'); }]);
    await f.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});

test('native sends preserve rich messages, optional fields, private targets and raw results', async () => {
  const f = fixture();
  const message = [{ type: 'image', data: { file: 'base64://aGVsbG8=', summary: 'Image' } }, { type: 'face', data: { id: '14' } }];
  try {
    event(f.store);
    f.faux.setResponses([answer(call("qq_main__send_group_msg", { group_id: 999, message: message as any, auto_escape: false, custom_field: { keep: true } }))]);
    await f.brain.run(f.store.claim(10)!);
    // The send ended that thought; its raw receipt comes with the next one.
    event(f.store, 'Next');
    f.faux.setResponses([
      context => {
        const result = context.messages.filter(item => item.role === 'toolResult').at(-1)!;
        assert.equal(result.content[0]?.type, 'text');
        assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), { message_id: -42 });
        return answer(call("find_tools", { names: ['qq_main__send_private_msg'] }));
      },
      answer(call("qq_main__send_private_msg", { user_id: 7, message: textMsg('Private greeting') })),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent[0], { kind: 'send_group_msg', args: { group_id: 999, message, auto_escape: false, custom_field: { keep: true } } });
    assert.deepEqual(f.sent[1], { kind: 'send_private_msg', args: { user_id: 7, message: textMsg('Private greeting') } });
    assert.equal(f.store.actions().length, 2);
  } finally { f.store.close(); }
});

test('a quote must name a message received in that chat or one she sent; any other is refused before it is recorded or sent', async () => {
  const f = fixture();
  const quote = (id: string, text: string) => [{ type: 'reply', data: { id } }, { type: 'text', data: { text } }];
  try {
    f.store.receive(qqEvent({ key: 'quoted', kind: 'message', at: Date.now(), text: 'Quote me', groupId: 100, actorId: 7, payload: { message_id: 555, message: [{ type: 'text', data: { text: 'Quote me' } }] } }, f.store));
    f.faux.setResponses([
      answer(call('qq_main__send_group_msg', { group_id: 100, message: quote('-2030972094', 'Made up') as any })),
      context => {
        assert.match(JSON.stringify(context.messages.at(-1)), /Message -2030972094 is neither a message in this chat nor one you sent, so nothing was sent/);
        return answer(call('qq_main__send_group_msg', { group_id: 200, message: quote('555', 'Wrong chat') as any }));
      },
      answer(call('qq_main__send_group_msg', { group_id: 100, message: quote('555', 'Right') as any })),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent.map(item => item.args.message), [quote('555', 'Right')]);
    assert.equal(f.store.actions().length, 1);
    // The receipt of her own send can be quoted, and direct CQ-code strings are still checked defensively if ever passed to execute().
    event(f.store, 'Next');
    f.faux.setResponses([answer([
      call('qq_main__send_group_msg', { group_id: 100, message: quote('-42', 'Mine') as any }),
      call('qq_main__send_group_msg', { group_id: 100, message: textMsg('[CQ:reply,id=1]literal') }),
    ])]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent.slice(1).map(item => item.args.message), [quote('-42', 'Mine'), textMsg('[CQ:reply,id=1]literal')]);
    // Direct execute() still refuses unknown CQ quotes and accepts auto_escape strings.
    const sendTool = f.tools.current().find(tool => tool.name === 'qq_main__send_group_msg')!;
    await assert.rejects(sendTool.execute('cq-bad', { group_id: 100, message: '[CQ:reply,id=1110356343]Made up in CQ' }), /Message 1110356343 is neither/);
    await sendTool.execute('cq-escaped', { group_id: 100, message: '[CQ:reply,id=1]literal', auto_escape: true });
    assert.equal(f.sent.at(-1)?.args.message, '[CQ:reply,id=1]literal');
  } finally { f.store.close(); }
});

test('stringified JSON segment arrays on send_group_msg are rejected by schema validation before dispatch', async () => {
  const f = fixture();
  try {
    event(f.store, 'Hi');
    f.faux.setResponses([
      answer(call('qq_main__send_group_msg', { group_id: 100, message: '[{"type":"text","data":{"text":"Hello"}}]' })),
      context => {
        const result = context.messages.findLast(m => m.role === 'toolResult')!;
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /message.*array/i);
        return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Hello') }));
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent.map(item => item.args.message), [textMsg('Hello')]);
  } finally { f.store.close(); }
});

test('Qzone images are sent as JPEG, and the action records the URL actually sent', async () => {
  const f = fixture();
  const avif = 'https://m.qpic.cn/psc?/V52K/bqQf!/b&ek=1&pt=0&bo=QAZV!&t=8&tl=17&vuin=900#sce=5-1-1&rf=v1';
  const jpeg = 'https://m.qpic.cn/psc?/V52K/bqQf!/b&ek=1&pt=0&bo=QAZV!&tl=17&vuin=900#sce=5-1-1&rf=v1';
  const node = (file: string) => [{ type: 'node', data: { content: [{ type: 'image', data: { url: file } }, { type: 'text', data: { text: 't=5' } }] } }];
  try {
    event(f.store);
    f.faux.setResponses([
      answer([
        call("qq_main__send_private_msg", { user_id: 7, message: [{ type: 'image', data: { file: avif } }] }),
        call("qq_main__send_private_forward_msg", { user_id: 7, messages: node('https://a1.qpic.cn/psc?/x!/c&t=5') as any }),
        call("qq_main__send_group_msg", { group_id: 100, message: [{ type: 'image', data: { file: 'https://example.com/a.png?t=8' } }] }),
        call("qq_main__add_custom_face", { file: avif }),
        call("qq_main__send_qzone_msg", { content: avif, images: [avif, 'https://example.com/a.png?t=8'] }),
      ]),
      answer('Done'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent[0]!.args.message, [{ type: 'image', data: { file: jpeg } }]);
    assert.deepEqual(f.sent[1]!.args.messages, node('https://a1.qpic.cn/psc?/x!/c'));
    assert.deepEqual(f.sent[2]!.args.message, [{ type: 'image', data: { file: 'https://example.com/a.png?t=8' } }]);
    assert.deepEqual(f.sent[3]!.args, { file: jpeg });
    assert.deepEqual(f.sent[4]!.args, { content: avif, images: [jpeg, 'https://example.com/a.png?t=8'] });
    assert.deepEqual(f.store.actions().find(action => action.kind === 'qq_main__send_private_msg')!.args, { user_id: 7, message: [{ type: 'image', data: { file: jpeg } }] });
    assert.deepEqual(f.store.actions().find(action => action.kind === 'qq_main__add_custom_face')!.args, { file: jpeg });
    assert.deepEqual(f.store.actions().find(action => action.kind === 'qq_main__send_qzone_msg')!.args, { content: avif, images: [jpeg, 'https://example.com/a.png?t=8'] });
  } finally { f.store.close(); }
});

test('permissions use exact action names, hide denied tools and block detail queries or direct invocation', async () => {
  const f = fixture();
  f.brain.thought.lifeOnly = false;
  try {
    f.cfg.adapters[0]!.tools = { allow: '*', deny: ['fetch_ptt_text', 'send_group_msg', 'send_packet'] };
    assert.ok(!f.tools.current().some(tool => tool.name === "qq_main__send_group_msg"));
    assert.equal(allowedSnowLumaAction(findSnowLumaAction('fetch_ptt_text'), f.cfg.adapters[0]!.tools), false);
    assert.equal(allowedSnowLumaAction(findSnowLumaAction('send_packet'), f.cfg.adapters[0]!.tools), false);
    const denied = JSON.parse(((await f.tools.current().find(tool => tool.name === 'find_tools')!.execute('find', { names: ['qq_main__fetch_ptt_text'] })).content[0] as { text: string }).text);
    assert.deepEqual(denied.tools, []); assert.match(denied.hint, /not enabled/);
    f.cfg.adapters[0]!.tools = { allow: [], deny: [] };
    assert.ok(!f.tools.current().some(tool => snowlumaCatalog.some(action => action.name === tool.name)));
    event(f.store); f.faux.setResponses([answer(call("qq_main__send_group_msg", { group_id: 100, message: textMsg('Must not run') })), answer('Rest')]);
    await f.brain.run(f.store.claim(10)!); assert.equal(f.sent.length, 0);
  } finally { f.store.close(); }
});

test('unknown writes remain deduplicated at the budget limit and read queries still work', async () => {
  const attempted: string[] = [];
  const f = fixture({ execute: async action => { attempted.push(action); if (action === 'send_group_msg') throw new Error('receipt lost'); return { message_id: -42 }; } });
  f.cfg.limits.actionsPerHour = 1;
  try {
    event(f.store); f.faux.setResponses([
      answer(call("qq_main__send_group_msg", { group_id: 100, message: textMsg('Hello') })),
      answer(call("qq_main__get_msg", { message_id: -42 })),
      answer(call("qq_main__send_group_msg", { message: textMsg('Hello'), group_id: 100 })),
      answer(call("qq_main__group_poke", { group_id: 100, user_id: 7 })), answer('Done'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(attempted, ['send_group_msg', 'get_msg']);
    assert.equal(f.store.actions()[0]?.status, 'unknown'); assert.equal(f.store.hourlyActions(), 1);
  } finally { f.store.close(); }
});

test('native failures retain SnowLuma error envelopes and definite failure outcomes', async () => {
  const response = { status: 'failed' as const, retcode: 1403, data: { reason: 'denied' }, wording: 'Permission denied' };
  const f = fixture({ execute: async () => { throw new SnowLumaApiError(response); } });
  try {
    event(f.store); f.faux.setResponses([
      answer(call("qq_main__group_poke", { group_id: 100, user_id: 7 })),
      context => { assert.match(JSON.stringify(context), /Permission denied/); return answer(call("qq_main__get_msg", { message_id: -42 })); }, answer('Done'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.actions()[0]?.status, 'failed'); assert.deepEqual(f.store.actions()[0]?.result, response);
  } finally { f.store.close(); }
});

test('QQ status rejection is a failure while uncertain status and message errors stay unknown', async () => {
  const rejected = { status: 'failed' as const, retcode: 100, data: null, wording: 'set status fail' };
  for (const { name, args, error, outcome } of [
    { name: 'set_diy_online_status', args: { face_id: 21, face_type: 1, wording: '微调《夜航星》混音中🎧' }, error: new SnowLumaApiError(rejected), outcome: 'failed' },
    { name: 'set_diy_online_status', args: { face_id: 21, wording: '听歌中' }, error: new Error('receipt lost'), outcome: 'unknown' },
    { name: 'set_diy_online_status', args: { face_id: 21, wording: '听歌中' }, error: new SnowLumaApiError({ ...rejected, wording: 'set online status failed (network/timeout)' }), outcome: 'unknown' },
    { name: 'send_group_msg', args: { group_id: 100, message: 'Hello' }, error: new SnowLumaApiError(rejected), outcome: 'unknown' },
  ]) {
    const f = fixture({ execute: async () => { throw error; } });
    f.brain.thought.lifeOnly = false;
    try {
      const tool = f.tools.current().find(tool => tool.name === `qq_main__${name}`)!;
      await assert.rejects(tool.execute('call', args), failure => {
        const result = JSON.parse((failure as Error).message);
        assert.equal(result.outcome, outcome, `${name}: ${error.message}`);
        assert.deepEqual(result.error, error instanceof SnowLumaApiError ? error.response : { message: error.message });
        return true;
      });
      assert.equal(f.store.actions()[0]?.status, outcome);
    } finally { f.store.close(); }
  }
});

test('large native results are retained with provenance and can be read in chunks', async () => {
  const raw = { group_id: 100, message_id: -42, content: 'Large result '.repeat(10000) };
  const f = fixture({ execute: async () => raw });
  try {
    event(f.store); f.faux.setResponses([
      answer(call("qq_main__get_msg", { message_id: -42 })),
      context => {
        const result = context.messages.filter(item => item.role === 'toolResult').at(-1)!;
        assert.match(JSON.stringify(result), /Result truncated/);
        assert.ok(JSON.stringify(result).length < 14000);
        const source = f.store.recent(10).find(item => item.kind === 'adapter:qq_main:get_msg')!;
        assert.deepEqual(source.payload.result, raw);
        return answer(call('read_event', { id: source.id, offset: 8000 }));
      },
      context => {
        const lastResult = context.messages.findLast(message => message.role === 'toolResult');
        assert.equal(lastResult?.role, 'toolResult');
        if (lastResult?.role === 'toolResult') {
          assert.equal(lastResult.toolName, 'read_event');
          assert.ok(context.messages.some(message => message.role === 'assistant' && message.content.some(item => item.type === 'toolCall' && item.id === lastResult.toolCallId)));
        }
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});

test('configuration validates native permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-native-config-'));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, raw.personaFile), readFileSync(new URL('../persona.example.md', import.meta.url)));
  try {
    writeFileSync(path, JSON.stringify(raw)); assert.equal(loadConfig(path).adapters[0]!.tools.allow, '*');
    raw.adapters[0]!.groups = []; writeFileSync(path, JSON.stringify(raw)); assert.deepEqual(loadConfig(path).adapters[0]!.groups, []);
    raw.adapters[0]!.groups = [-1]; writeFileSync(path, JSON.stringify(raw)); assert.throws(() => loadConfig(path), /positive QQ group IDs/);
    raw.adapters[0]!.groups = [];
    raw.adapters[0]!.tools.allow = ['made_up_action']; writeFileSync(path, JSON.stringify(raw)); assert.throws(() => snowlumaToolsPlugin(loadConfig(path), loadConfig(path).adapters[0]!), /Unknown|Invalid/);
    raw.adapters[0]!.tools.allow = []; raw.adapters[0]!.tools.deny = ['ocr_image']; writeFileSync(path, JSON.stringify(raw)); assert.deepEqual(loadConfig(path).adapters[0]!.tools.allow, []);
    const names = new Set(snowlumaCatalog.map(action => action.name));
    for (const name of unsupportedActions) {
      raw.adapters[0]!.tools.deny = [name]; writeFileSync(path, JSON.stringify(raw)); assert.throws(() => snowlumaToolsPlugin(loadConfig(path), loadConfig(path).adapters[0]!), /Unknown|Invalid/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('usage budgets default to unlimited, support explicit caps, and reject invalid values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-budget-config-'));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, raw.personaFile), readFileSync(new URL('../persona.example.md', import.meta.url)));
  const load = () => { writeFileSync(path, JSON.stringify(raw)); return loadConfig(path); };
  try {
    delete raw.limits.modelCallsPerDay; delete raw.limits.actionsPerHour;
    delete raw.limits.runTimeoutMs; delete raw.limits.maxTurnsPerRun;
    const defaults = load();
    assert.equal(defaults.limits.modelCallsPerDay, null); assert.equal(defaults.limits.actionsPerHour, null);
    assert.equal(defaults.limits.runTimeoutMs, null); assert.equal(defaults.limits.maxTurnsPerRun, null);
    raw.limits.modelCallsPerDay = 200; raw.limits.actionsPerHour = 30;
    raw.limits.runTimeoutMs = 120000; raw.limits.maxTurnsPerRun = 12;
    const capped = load();
    assert.equal(capped.limits.modelCallsPerDay, 200); assert.equal(capped.limits.actionsPerHour, 30);
    assert.equal(capped.limits.runTimeoutMs, 120000); assert.equal(capped.limits.maxTurnsPerRun, 12);
    raw.limits.modelCallsPerDay = null; raw.limits.actionsPerHour = null;
    raw.limits.runTimeoutMs = null; raw.limits.maxTurnsPerRun = null;
    const unlimited = load();
    assert.equal(unlimited.limits.modelCallsPerDay, null); assert.equal(unlimited.limits.actionsPerHour, null);
    assert.equal(unlimited.limits.runTimeoutMs, null); assert.equal(unlimited.limits.maxTurnsPerRun, null);
    for (const name of ['modelCallsPerDay', 'actionsPerHour', 'runTimeoutMs', 'maxTurnsPerRun']) {
      for (const value of [0, -1, 1.5, 'unlimited', false, Number.MAX_SAFE_INTEGER + 1]) {
        raw.limits[name] = value;
        assert.throws(load, new RegExp(name));
      }
      raw.limits[name] = null;
    }
    raw.limits.outputReserveTokens = null; assert.throws(load, /outputReserveTokens/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('set_diy_online_status and set_self_longnick return unchanged noop without dispatching when value matches last successful action', async () => {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  const f = fixture({ execute: async (action, params) => { calls.push({ action, params }); return { ok: true }; } });
  f.brain.thought.lifeOnly = false;
  try {
    const statusTool = f.tools.current().find(tool => tool.name === 'qq_main__set_diy_online_status')!;
    const nickTool = f.tools.current().find(tool => tool.name === 'qq_main__set_self_longnick')!;
    const first = await statusTool.execute('c1', { face_id: 21, wording: '听歌中' });
    assert.equal((first.details as any).noop, undefined);
    assert.equal(calls.length, 1);
    const repeat = await statusTool.execute('c2', { face_id: 21, wording: ' 听歌中 ' });
    assert.equal((repeat.details as any).noop, true);
    assert.match((repeat.content[0] as { text: string }).text, /"unchanged":true/);
    assert.equal(calls.length, 1);
    const changed = await statusTool.execute('c3', { face_id: 21, wording: '画画中' });
    assert.equal((changed.details as any).noop, undefined);
    assert.equal(calls.length, 2);

    await nickTool.execute('n1', { longNick: '今天晴天' });
    assert.equal(calls.length, 3);
    const repeatNick = await nickTool.execute('n2', { long_nick: '今天晴天' });
    assert.equal((repeatNick.details as any).noop, true);
    assert.equal(calls.length, 3);
  } finally { f.store.close(); }
});

test('get_forward_msg is in common tools, preserves native fields, and appends a readable transcript', async () => {
  const payload = {
    messages: [
      {
        user_id: 7,
        time: 1764500000,
        sender: { user_id: 7, nickname: 'Lin', card: '阿林' },
        message: [
          { type: 'text', data: { text: '看这个视频' } },
          { type: 'json', data: { data: JSON.stringify({ meta: { detail_1: { title: '哔哩哔哩', desc: '雨夜白噪音', qqdocurl: 'https://b23.tv/rain' } } }) } },
        ],
      },
      {
        user_id: 8,
        time: 1764500060,
        sender: { user_id: 8, nickname: 'Momo' },
        message: [
          { type: 'image', data: { url: 'https://example.com/pic.png', summary: '雨景' } },
          { type: 'face', data: { id: '212' } },
          {
            type: 'forward',
            data: {
              id: 'nested-1',
              content: [{ type: 'node', data: { user_id: 9, nickname: 'K', content: [{ type: 'text', data: { text: '嵌套消息' } }] } }],
            },
          },
        ],
      },
    ],
  };
  const f = fixture({ execute: async action => action === 'get_forward_msg' ? payload : { message_id: -1 } });
  f.brain.thought.lifeOnly = false;
  f.store.setSetting('faces', { '212': { name: '托腮' } });
  try {
    const tool = f.tools.declared().find(item => item.name === 'qq_main__get_forward_msg');
    assert.ok(tool, 'get_forward_msg is declared up front in common tools');
    const result = await tool.execute('fwd-1', { id: 'res-123' });
    // Native JSON payload stays intact in content[0].
    assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), payload);
    // Compact readable transcript is attached cleanly alongside native fields.
    const transcript = (result.content[1] as { text: string }).text;
    assert.match(transcript, /^Forwarded chat \(2 messages, times \+08:00\):/);
    assert.match(transcript, /阿林\(7\): 看这个视频\[card 哔哩哔哩: 雨夜白噪音 \| https:\/\/b23\.tv\/rain\]/);
    assert.match(transcript, /Momo\(8\): \[image 雨景 https:\/\/example\.com\/pic\.png\]\[face 212 托腮\]\[forwarded chat \(1 message\)\]/);
    assert.match(transcript, /  K\(9\): 嵌套消息/);
    assert.match((result.content[2] as { text: string }).text, /Local execution information:/);
  } finally { f.store.close(); }
});

test('fetch_ptt_text guidance appears in platform notes and voice observations only when allowed', () => {
  const f = fixture();
  try {
    const notes = f.plugins.platformNotes().join('\n');
    assert.match(notes, /qq_main__fetch_ptt_text.*auto-transcription.*never claim you heard/i);
    const voice = f.store.receive(qqEvent({
      key: 'qq:voice:hint', kind: 'message', at: Date.now(), text: '[record]', groupId: 100, actorId: 7,
      payload: { message_id: 77, message: [{ type: 'record', data: { file: 'a.amr' } }] },
    }, f.store))!;
    const obsNotes = f.plugins.observation([voice], f.brain.thought).join('\n');
    assert.match(obsNotes, /qq_main__fetch_ptt_text.*auto-transcription.*never claim you heard/i);
    // Own voice echoes do not trigger the incoming voice hint.
    const ownVoice = f.store.receive(qqEvent({
      key: 'qq:voice:own', kind: 'message', at: Date.now(), text: '[record]', groupId: 100, actorId: 900,
      payload: { message_id: 78, post_type: 'message_sent', message: [{ type: 'record', data: { file: 'b.amr' } }] },
    }, f.store))!;
    assert.equal(f.plugins.observation([ownVoice], f.brain.thought).some(line => line.includes('fetch_ptt_text')), false);
    // Denying fetch_ptt_text suppresses observation guidance immediately.
    f.cfg.adapters[0]!.tools = { allow: '*', deny: ['fetch_ptt_text'] };
    assert.equal(f.plugins.observation([voice], f.brain.thought).some(line => line.includes('fetch_ptt_text')), false);
  } finally { f.store.close(); }

  // When fetch_ptt_text is denied at startup, platformNotes also omits it.
  const deniedCfg = config();
  deniedCfg.adapters[0]!.tools = { allow: '*', deny: ['fetch_ptt_text'] };
  const deniedPlugin = snowlumaToolsPlugin(deniedCfg, deniedCfg.adapters[0]!);
  assert.equal((deniedPlugin.promptNotes ?? []).some(line => line.includes('fetch_ptt_text')), false);
});

const snowlumaCatalog = getSnowLumaCatalog().actions;
