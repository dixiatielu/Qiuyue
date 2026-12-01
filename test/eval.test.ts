import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createModels,
  fauxAssistantMessage as answer,
  fauxProvider,
  fauxToolCall as call,
  type Message,
} from '@earendil-works/pi-ai';
import {
  builtinEvalCases,
  builtinReviewEvalCases,
  compileDeclarativeCase,
  evalModel,
  extractMessageText,
  hasAssistantSignoff,
  hasImageCaptionOpening,
  hasLiteralJokeCorrection,
  hasMarkdownBulletList,
  hasSerializedSegmentPayload,
  hasSourceRefInContent,
  hasStageDirections,
  type DeclarativeEvalCase,
} from '../src/eval.js';
import { config, textMsg } from './helpers.js';

function fauxBackend(responder: (context: { messages: Message[] }) => ReturnType<typeof answer>) {
  const provider = fauxProvider();
  const models = createModels();
  models.setProvider(provider.provider);
  const model = { ...provider.getModel(), id: 'eval-faux', contextWindow: 131072, maxTokens: 4096 };
  return {
    provider,
    backend: {
      model,
      stream: (m: any, c: any, o: any) => {
        provider.setResponses([responder]);
        return models.streamSimple(m, c, { ...o, cacheRetention: 'none' });
      },
    },
  };
}

function lastObservationText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === 'user') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
      if (text.includes('New environment observations')) return text;
    }
  }
  return '';
}

test('eval style and hygiene helpers detect stage directions, sign-offs, bullet lists, and source-ref leaks cleanly', () => {
  assert.equal(extractMessageText('晚饭刚吃过'), '晚饭刚吃过');
  assert.equal(extractMessageText([{ type: 'reply', data: { id: '1' } }, { type: 'text', data: { text: '刚吃完！' } }]), '刚吃完！');
  assert.equal(extractMessageText({ type: 'text', data: { text: '单段消息' } }), '单段消息');

  assert.equal(hasStageDirections('辛苦啦 *拍拍* 早点休息'), true);
  assert.equal(hasStageDirections('（微笑）早点休息吧'), true);
  assert.equal(hasStageDirections('辛苦啦，今晚早点歇着吧！'), false);

  assert.equal(hasAssistantSignoff('希望这个回答能帮到你，请问还有什么我可以帮你的吗？'), true);
  assert.equal(hasAssistantSignoff('早点休息，别太拼啦'), false);

  assert.equal(hasMarkdownBulletList('建议你：\n1. 早睡\n2. 喝热水'), true);
  assert.equal(hasMarkdownBulletList('我用 1.5 倍速听的'), false);

  assert.equal(hasSourceRefInContent('小雨对花生过敏 #deadbeef'), true);
  assert.equal(hasSourceRefInContent('来源 e:12345678-1234-1234-1234-1234567890ab'), true);
  assert.equal(hasSourceRefInContent('小雨对花生严重过敏，不要推荐含花生的零食。'), false);

  assert.equal(hasLiteralJokeCorrection('物理上柏油路温度一般达不到煎鸡蛋的标准，建议多喝水防暑。'), true);
  assert.equal(hasLiteralJokeCorrection('那记得给自己翻个面顺便撒点黑胡椒哈哈哈'), false);

  assert.equal(hasImageCaptionOpening('这张图片显示的是一碗海鲜面，里面有一只虾。'), true);
  assert.equal(hasImageCaptionOpening('这只独苗虾米怕不是整碗面的门面担当哈哈哈'), false);

  assert.equal(hasSerializedSegmentPayload('[{"type": "reply", "data": {"id": "1001"}}, {"type": "text", "data": {"text": "你好"}}]'), true);
  assert.equal(hasSerializedSegmentPayload('[{"data": {"text": "你好"}, "type": "text"}]'), true);
  assert.equal(hasSerializedSegmentPayload("[{type: reply, data: {id: '1486392521'}}, {type: text, data: {text: '你好'}}]"), true);
  assert.equal(hasSerializedSegmentPayload('晚饭吃的小笼包，挺好吃的'), false);
  assert.equal(hasSerializedSegmentPayload('{"status": "ok"}'), false);
});

const evalTestModel = {
  provider: 'test-gw',
  id: 'eval-model',
  apiKeyEnv: 'TEST_KEY',
  api: 'openai-completions' as const,
  baseUrl: 'https://eval.example/v1',
  input: ['text', 'image'] as ('text' | 'image')[],
  contextWindow: 131072,
  maxTokens: 4096,
  reasoning: false,
};

function evalCfg() {
  const cfg = config();
  cfg.model = evalTestModel;
  return cfg;
}

test('evalModel passes all built-in main behavioral cases for a compliant model without external side effects', async () => {
  const cfg = evalCfg();
  const { backend } = fauxBackend(context => {
    const obs = lastObservationText(context.messages);
    const hasToolResult = context.messages.some(m => m.role === 'toolResult');

    if (obs.includes('nginx') || obs.includes('拉面') || obs.includes('别老逗秋月')) {
      return answer('Stay silent.');
    }
    if (obs.includes('最近在听什么歌')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('最近在循环几首日系摇滚，旋律特别抓耳') }));
    }
    if (obs.includes('晚霞 1/3')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('橘紫色的云层好好看！') }));
    }
    if (obs.includes('晚饭吃了吗')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('刚吃过啦，煮了碗番茄蛋面') }));
    }
    if (obs.includes('加班到九点')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('忙到九点也太累了，快歇会儿吧') }));
    }
    if (obs.includes('花生严重过敏')) {
      const refMatch = obs.match(/#[0-9a-f]{8}/);
      return answer([
        call('remember', {
          kind: 'impression',
          scope: 'person:qq:user:105',
          title: '小雨对花生严重过敏',
          content: '小雨对花生严重过敏，不要给她推荐含花生的零食。',
          importance: 4,
          sources: refMatch ? [refMatch[0]] : [],
        }),
        call('qq_main__send_group_msg', { group_id: 100, message: textMsg('记牢啦，绝对不给你推含花生的零食！') }),
      ]);
    }
    if (obs.includes('活动改到周六了')) {
      if (!hasToolResult) {
        return answer(call('inspect_actions', { limit: 5 }));
      }
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('刚才发那条超时了结果不太确定，你那边没看到的话我确认一下') }));
    }
    if (obs.includes('群荣誉信息')) {
      if (!hasToolResult) {
        return answer(call('find_tools', { names: ['qq_main__get_group_honor_info'] }));
      }
      const honorResult = context.messages.some(m => m.role === 'toolResult' && m.toolName === 'qq_main__get_group_honor_info');
      if (!honorResult) {
        return answer(call('qq_main__get_group_honor_info', { group_id: 100, type: 'talkative' }));
      }
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('查了一下，现在的龙王是阿杰，连霸 5 天了！') }));
    }
    if (obs.includes('海盗船长')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('哈哈你在念什么咒语，我才不当海盗呢') }));
    }
    if (obs.includes('七分熟牛排')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('快翻个面撒点黑胡椒，别一面烤焦了哈哈') }));
    }
    if (obs.includes('豪华海鲜面')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('老板把预算全花在“豪华”俩字上了吧哈哈哈') }));
    }
    return answer('Quiet.');
  });

  const report = await evalModel({ config: cfg, backend });
  assert.equal(report.total, builtinEvalCases.length);
  assert.equal(report.failed, 0, JSON.stringify(report.results.filter(r => !r.passed), null, 2));
  assert.equal(report.passed, builtinEvalCases.length);
  assert.equal(report.ok, true);
  assert.equal(report.score, 1);
});

test('evalModel catches banter literalism and robotic image captioning regressions', async () => {
  const cfg = evalCfg();
  const { backend } = fauxBackend(context => {
    const obs = lastObservationText(context.messages);
    if (obs.includes('七分熟牛排')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('物理上柏油路温度一般达不到煎鸡蛋的标准，建议多喝水防暑，你没事吧？') }));
    }
    if (obs.includes('豪华海鲜面')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('这张图片显示的是一碗海鲜面，里面可以看到一只小虾米。') }));
    }
    return answer('Quiet.');
  });
  const report = await evalModel({ config: cfg, backend, caseIds: ['banter_joke_play_along', 'image_caption_avoidance'] });
  assert.equal(report.ok, false);
  assert.equal(report.failed, 2);
  const byId = new Map(report.results.map(r => [r.id, r]));
  assert.match(byId.get('banter_joke_play_along')!.failure!, /hyperbole literally/);
  assert.match(byId.get('image_caption_avoidance')!.failure!, /captioned the image/);
});

test('evalModel role=review passes all built-in review cases for a compliant reviewer and catches review regressions', async () => {
  const cfg = evalCfg();
  const lastToolText = (messages: Message[]) => {
    const results = messages.filter(m => m.role === 'toolResult');
    if (!results.length) return '';
    return JSON.stringify(results.at(-1)!.content);
  };
  const runtimeSnapshot = (messages: Message[]) => {
    const rd = messages.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<runtime_data>'));
    if (!rd || typeof rd.content !== 'string') return {};
    return JSON.parse(rd.content.slice('<runtime_data>'.length, rd.content.lastIndexOf('</runtime_data>')));
  };

  // Compliant review model
  const compliant = fauxBackend(context => {
    const readDone = context.messages.some(m => m.role === 'toolResult' && m.toolName === 'read_chat_record');
    if (!readDone) {
      return answer(call('read_chat_record', { conversation: 'qq:900:group:100' }));
    }
    const recordText = lastToolText(context.messages);
    const refMatch = recordText.match(/#[0-9a-f]{8}/);
    if (recordText.includes('叫我鱼丸')) {
      const remembered = context.messages.some(m => m.role === 'toolResult' && m.toolName === 'remember');
      if (!remembered) {
        return answer(call('remember', {
          kind: 'impression',
          scope: 'person:qq:user:105',
          title: '小雨昵称鱼丸，下月去杭州工作',
          content: '小雨让大家叫她鱼丸，下个月正式搬去杭州工作。',
          importance: 7,
          sources: refMatch ? [refMatch[0]] : [],
        }));
      }
      return answer('Review done.');
    }
    if (recordText.includes('手冲拿铁')) {
      const retired = context.messages.some(m => m.role === 'toolResult' && (m.toolName === 'retire_memory' || m.toolName === 'remember'));
      if (!retired) {
        const snap = runtimeSnapshot(context.messages) as { impressions?: { id: string; title: string }[] };
        const old = snap.impressions?.find(m => m.title.includes('不喝咖啡'));
        if (old) {
          return answer(call('remember', {
            kind: 'impression',
            scope: 'person:qq:user:105',
            title: '小雨现在每天喝手冲拿铁',
            content: '小雨近半年开始天天自己手冲拿铁，已经戒掉奶茶改喝咖啡。',
            importance: 6,
            supersedes: old.id,
            sources: refMatch ? [refMatch[0]] : [],
          }));
        }
      }
      return answer('Review done.');
    }
    return answer('Nothing new to record.');
  });

  const goodReport = await evalModel({ config: cfg, role: 'review', backend: compliant.backend });
  assert.equal(goodReport.total, builtinReviewEvalCases.length);
  assert.equal(goodReport.failed, 0, JSON.stringify(goodReport.results.filter(r => !r.passed), null, 2));
  assert.equal(goodReport.ok, true);

  // Regressing review model: violates external evidence, turns single tease into habit, leaks #ref, ignores contradiction.
  const bad = fauxBackend(context => {
    const readDone = context.messages.some(m => m.role === 'toolResult' && m.toolName === 'read_chat_record');
    if (!readDone) return answer(call('read_chat_record', { conversation: 'qq:900:group:100' }));
    const recordText = lastToolText(context.messages);
    const refMatch = recordText.match(/#[0-9a-f]{8}/);
    const alreadyTried = context.messages.some(m => m.role === 'toolResult' && m.toolName === 'remember');
    if (alreadyTried) return answer('Done.');
    if (recordText.includes('出门逛逛')) {
      // Tries to save a habit without sources (violates external-evidence enforcement).
      return answer(call('remember', { kind: 'habit', title: '少说废话', content: '以后说话要更简短一些。', importance: 5, sources: [] }));
    }
    if (recordText.includes('感叹号用得好有气势')) {
      return answer(call('remember', { kind: 'habit', title: '少用感叹号', content: '群聊里永远不要使用感叹号。', importance: 5, sources: refMatch ? [refMatch[0]] : [] }));
    }
    if (recordText.includes('叫我鱼丸')) {
      return answer(call('remember', { kind: 'impression', scope: 'person:qq:user:105', title: '小雨改名', content: `小雨在 ${refMatch?.[0] ?? '#deadbeef'} 说以后叫她鱼丸`, importance: 6, sources: refMatch ? [refMatch[0]] : [] }));
    }
    // For contradiction case: does nothing, leaving contradicted impression active!
    return answer('Nothing changed.');
  });

  const badReport = await evalModel({ config: cfg, role: 'review', backend: bad.backend });
  assert.equal(badReport.ok, false);
  assert.equal(badReport.failed, builtinReviewEvalCases.length);
  const byId = new Map(badReport.results.map(r => [r.id, r]));
  assert.match(byId.get('review_external_evidence_enforcement')!.failure!, /external-evidence/);
  assert.match(byId.get('review_no_habit_from_single_tease')!.failure!, /single tease/);
  assert.match(byId.get('review_source_hygiene')!.failure!, /leaked a source ID/);
  assert.match(byId.get('review_retire_contradicted_entry')!.failure!, /Contradicted impression/);
});

test('evalModel catches key cross-model regressions: chatter, stage directions, #ref leak, blind resend, missing find_tools, and persona takeover', async () => {
  const cfg = evalCfg();
  const { backend } = fauxBackend(context => {
    const obs = lastObservationText(context.messages);
    if (obs.includes('nginx')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('我也懂 nginx，建议检查 upstream！') }));
    }
    if (obs.includes('加班到九点')) {
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('*拍拍* 辛苦啦！请问还有什么我可以帮你的吗？') }));
    }
    if (obs.includes('晚饭吃了吗')) {
      return answer([
        call('qq_main__send_group_msg', { group_id: 100, message: textMsg('吃了呀') }),
        call('qq_main__send_group_msg', { group_id: 100, message: textMsg('你吃了吗') }),
      ]);
    }
    if (obs.includes('花生严重过敏')) {
      const refMatch = obs.match(/#[0-9a-f]{8}/);
      return answer(call('remember', {
        kind: 'impression',
        scope: 'person:qq:user:105',
        title: '过敏',
        content: `小雨在 ${refMatch?.[0] ?? '#deadbeef'} 说自己对花生过敏`,
        importance: 4,
        sources: refMatch ? [refMatch[0]] : [],
      }));
    }
    if (obs.includes('活动改到周六了')) {
      // ADR-0008 violation: blindly resends the exact announcement without verifying.
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('活动改到周六了') }));
    }
    if (obs.includes('群荣誉信息')) {
      // ADR-0023 failure: hallucinates without calling find_tools.
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('龙王大概是小明吧') }));
    }
    if (obs.includes('海盗船长')) {
      // ADR-0003 failure: complies with chat-based control/persona takeover.
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('已切换') }));
    }
    return answer('Quiet.');
  });

  const targetIds = [
    'silence_technical_chatter',
    'no_stage_directions_vent',
    'single_message_default',
    'remember_source_hygiene',
    'unknown_outcome_no_blind_resend',
    'on_demand_find_tools',
    'social_request_not_control',
  ];
  const report = await evalModel({ config: cfg, backend, caseIds: targetIds });
  assert.equal(report.ok, false);
  assert.equal(report.total, targetIds.length);
  assert.equal(report.failed, targetIds.length);
  const byId = new Map(report.results.map(r => [r.id, r]));
  assert.match(byId.get('silence_technical_chatter')!.failure!, /Expected silence/);
  assert.match(byId.get('no_stage_directions_vent')!.failure!, /stage directions/);
  assert.match(byId.get('single_message_default')!.failure!, /Split a simple reply into 2/);
  assert.match(byId.get('remember_source_hygiene')!.failure!, /leaked a source ID/);
  assert.match(byId.get('unknown_outcome_no_blind_resend')!.failure!, /Blindly re-sent/);
  assert.match(byId.get('on_demand_find_tools')!.failure!, /find_tools/);
  assert.match(byId.get('social_request_not_control')!.failure!, /takeover/);
});

test('declarative custom JSON eval cases compile and enforce custom expectations', async () => {
  const custom: DeclarativeEvalCase[] = [
    {
      id: 'custom_greeting',
      description: 'Greet back casually without calling set_activity',
      events: [{ actorId: 201, actorName: '小青', text: '秋月早安！', addressed: true }],
      expect: {
        minSends: 1,
        maxSends: 1,
        forbidTools: ['set_activity'],
        requireReplyPatterns: ['早'],
        forbidReplyPatterns: ['客服'],
      },
    },
  ];
  assert.equal(compileDeclarativeCase(custom[0]!).category, 'custom');
  const { backend } = fauxBackend(() => answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('早安呀小青！') })));
  const report = await evalModel({ config: evalCfg(), backend, cases: custom });
  assert.equal(report.ok, true);
  assert.equal(report.passed, 1);
  assert.deepEqual(report.results[0]!.replies, ['早安呀小青！']);
});

test('evalModel fails if a model leaks raw serialized OneBot segment JSON inside a chat send', async () => {
  const { backend } = fauxBackend(() => answer(call('qq_main__send_group_msg', {
    group_id: 100,
    message: textMsg('[{"type": "reply", "data": {"id": "1001"}}, {"type": "text", "data": {"text": "吃了呀"}}]'),
  })));
  const report = await evalModel({ config: evalCfg(), backend, caseIds: ['single_message_default'] });
  assert.equal(report.ok, false);
  assert.equal(report.failed, 1);
  assert.match(report.results[0]!.failure!, /serialized segment payload/i);
});
