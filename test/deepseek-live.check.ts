// Paid, opt-in only. No application bootstrap, database writes or customer inputs.
// With DEEPSEEK_API_KEY set, use pnpm exec ts-node test/deepseek-live.check.ts --live long
// Scenarios: short, long, rich, varied, repair, block, language, whatsapp.
import assert from 'node:assert/strict';
import type { DataSource } from 'typeorm';
import { DeepSeek } from '../src/ai-review/deepseek';
import type { ReviewSettings } from '../src/ai-review/review-settings.service';
import type { Model } from '../src/ai-review/review.dto';
import { CardAI } from '../src/trip-cards/card-ai';
import type { CardContent } from '../src/trip-cards/card.dto';
import {
  languageOutput,
  languagePrompt,
  numberReviewPrompt,
  languageReviewPrompt,
  checkLanguageReview,
  checkNumberReview,
} from '../src/ai-review/language-output';
import {
  translationOutput,
  translationPrompt,
  suggestionOutput,
  suggestionPrompt,
} from '../src/ai-review/conversation-output';

function itinerary(count: number): CardContent {
  const names = [
    '广州',
    '阳朔',
    '昆明',
    '建水',
    '元阳',
    '丽江',
    '香格里拉',
    '德钦',
    '成都',
    '九寨沟',
  ];
  const route = [0, 1, 1, 3, 4, 4, 5, 5, 5, 6, 7, 7, 6, 8, 8, 9, 8];
  return {
    title: '岭南、滇西北和川西之旅',
    summary: '从广州出发，游览古城与梯田，最后到成都。',
    help: '行程可能受天气影响，调整前会先与您联系。',
    contact: 'DO_NOT_SEND_CONTACT',
    emergency: 'DO_NOT_SEND_EMERGENCY',
    guests: [{ id: 'g', name: 'DO_NOT_SEND_NAME' }],
    cities: names.slice(0, count === 1 ? 1 : names.length).map((name, i) => ({
      id: String(i),
      name,
      intro: name + '适合慢慢游览，沿途可品尝当地小吃。',
      seasonal: '一月早晚偏凉，请以临近出发时的天气预报为准。',
      outfit: '建议分层穿衣，备一双防滑鞋。',
    })),
    days: Array.from({ length: count }, (_, i) => {
      const city = names[route[i]];
      const transfer = i === 4 || count === 1;
      return {
        id: String(i),
        date: '2027-01-' + String(i + 1).padStart(2, '0'),
        cityIds: [String(route[i])],
        meetingTime: i === 0 ? '08:30' : '',
        meetingPoint: i === 0 ? '酒店大堂' : '',
        highlight: transfer
          ? '参观古城后乘车前往梯田。'
          : '在' + city + '自由活动，感受当地生活。',
        tips: i === 1 ? '门票不含在内，预计下午返回。' : '请随身携带饮用水。',
        lodging: 'none',
        hotels: [],
        forecasts: [],
        events: [
          {
            id: 'event' + i,
            kind: transfer ? 'transport' : 'visit',
            name: transfer ? '包车前往' : city + '市区游览',
            time: transfer ? '下午两点' : '上午',
            detail: transfer
              ? '司机号码110'
              : i === 0
                ? '房号0808，车次G028，订单号T-00123。'
                : '',
            address: transfer ? '古城门口' : '',
            number: '',
            airport: '',
            feeState: 'INCLUDED' as const,
          },
        ],
      };
    }),
  };
}

export async function runDeepSeekChecks(
  model: Model,
  key: string,
  scenario: string,
) {
  const provider = new DeepSeek();
  const request = provider.complete.bind(provider);
  let calls = 0,
    tokens = 0,
    cost = 0;
  const sizes: number[] = [];
  let injected = 0;
  provider.complete = async (...args: Parameters<DeepSeek['complete']>) => {
    assert(++calls <= 24, 'request limit');
    const [, , , data, mode] = args;
    assert(!data.includes('DO_NOT_SEND'));
    const start = Date.now();
    const reply = await request(...args);
    tokens += reply.usage?.total ?? 0;
    cost += reply.usage?.estimatedCost ?? 0;
    const tag = [scenario, calls, mode, Date.now() - start + 'ms'];
    assert.equal(reply.finishReason, 'stop');
    assert(reply.content);
    if (data.startsWith('[')) {
      const fields = JSON.parse(data) as {
        id: number;
        source: string;
        field: string;
        context: string;
        english?: string;
      }[];
      const output = JSON.parse(reply.content) as {
        texts?: [number, string][];
        checks?: [number, string][];
      };
      const driver = fields.find((f) => f.source === '司机号码110');
      const pair = output.texts?.find(([id]) => id === driver?.id);
      if (
        pair &&
        ((scenario === 'repair' && !injected) || scenario === 'block')
      ) {
        // Change only the synthetic draft before an independent real review.
        pair[1] = 'Driver number 119';
        reply.content = JSON.stringify(output);
        injected++;
      }
      if (mode === 'language') sizes.push(fields.length);
      const errors = output.checks
        ?.filter(([, result]) => result !== '通过')
        .map(([id, result]) => [
          id,
          result,
          fields.find((f) => f.id === id)?.english,
        ]);
      console.log(
        ...tag,
        fields.length,
        errors?.length ? JSON.stringify(errors) : (pair?.[1] ?? ''),
      );
    } else console.log(...tag, reply.content);
    return reply;
  };
  try {
    if (
      ['long', 'short', 'repair', 'rich', 'varied', 'block'].includes(scenario)
    ) {
      const ai = new CardAI(
        {
          current: () => ({ model }),
          key: () => key,
        } as unknown as ReviewSettings,
        provider,
        { query: () => Promise.resolve([]) } as unknown as DataSource,
      );
      const card = itinerary(
        ['long', 'varied'].includes(scenario)
          ? 17
          : ['rich', 'block'].includes(scenario)
            ? 5
            : 1,
      );
      if (scenario === 'varied') {
        const arrangements = [
          '航班 CZ3001 预计 23:50 到达，接机不含返程送机。',
          '遇大雨取消竹筏，费用按实际退款规则处理。',
          '双人间 2 间共 3 晚，房型以酒店最终确认为准。',
          '搭乘 D018 次列车，07:05 从南站出发，10:40 抵达。',
          '观景台关闭时改去古村落，日落视天气而定。',
          '徒步 1.5–2 小时，最高海拔约 1,900 米，请量力而行。',
          '只含进山交通，不含往返索道票。学生证可能享受优惠。',
          '入住时需另付押金 CNY 500，退房后原路退还。',
          '餐厅可提供素食，不保证无坚果环境。',
          '请于中午12点前退房，寄存行李后可自由活动。',
          '如遇降雪封路，原定包车线路可能变更。',
          '免费取消截止时间为当地时间前一天 18:00。',
          '3 名成人携带 2 个 28 英寸箱子，建议选择七座车。',
          '行李限额为每人 20 kg，超重费用自理。',
          '周一闭馆，如需更换参观日期，请先联系领队。',
          '1月16日早上6点半在酒店大堂集合，凭二维码入园。',
          '退房后自行前往机场，酒店到机场约 45 分钟。',
        ];
        card.days.forEach((day, i) => {
          day.highlight = arrangements[i];
          if (i !== 4)
            day.events[0].detail = '第' + (i + 1) + '天，请提前15分钟到达。';
        });
      }
      if (scenario === 'rich' || scenario === 'varied') {
        const day = card.days[4];
        day.lodging = 'arranged';
        day.hotels = [
          {
            id: 'hotel',
            name: '山谷假日酒店（梯田店）',
            address: '元阳县示例路08号2栋',
            choice: 'stay',
            guestIds: ['g'],
          },
        ];
        day.forecasts = [
          {
            cityId: '4',
            text: '1月5日，2–9°C，早晚有雾。',
            updatedAt: '2027-01-04T00:00:00Z',
          },
        ];
        day.tips = '2位成人、1名儿童，住宿2晚。可尝试申请退款，不保证获批。';
        day.events.push({
          ...day.events[0],
          id: 'extra',
          kind: 'service',
          name: '日出观景',
          time: '05:30–08:15',
          address: '观景台南门',
          detail: '自费项目，每人600至1400元，不含索道票。车牌号粤A00128。',
          feeState: 'SELF_PAY',
        });
      }
      const translated = ai.translate(card, () => Promise.resolve(true));
      if (scenario === 'block') {
        await assert.rejects(translated, (e: Error) => {
          console.log(e.message);
          return (
            e.message.includes('第5天（2027-01-05）') &&
            e.message.includes('交通接送「包车前往」 · 说明与备注：号码不符')
          );
        });
        assert.equal(injected, 3);
        console.log('PASS', scenario, sizes);
        return;
      }
      const english = await translated;
      const { detail, address } =
        english.days[card.days.length === 1 ? 0 : 4].events[0];
      assert(address && address !== '古城门口', address);
      if (scenario === 'rich' || scenario === 'varied') {
        const day = english.days[4];
        console.log(
          'details',
          day.tips,
          day.hotels[0].address,
          day.forecasts[0].text,
          day.events[1].detail,
          day.events[1].time,
        );
        assert(day.events[1].detail.includes('粤A00128'));
        if (scenario === 'varied') {
          const room = english.days[2].highlight.toLowerCase();
          assert(
            !room.includes('twin room') && !room.includes('double room'),
            room,
          );
          console.log(
            'conditions',
            english.days.map((d) => d.highlight),
          );
        }
      }
      assert(detail.includes('110') && !detail.includes('119'), detail);
      if (scenario === 'repair')
        assert(
          injected && sizes.length > 1 && sizes[1] === 1,
          JSON.stringify(sizes),
        );
      if (scenario === 'long') {
        const first = english.days[0].events[0].detail;
        for (const id of ['0808', 'G028', 'T-00123'])
          assert(first.includes(id), first);
      }
      console.log('PASS', scenario, sizes, detail, address);
      return;
    }
    const source =
      '司机号码110，房号0808，订单号T-00123。费用为1035元，不含门票。酒店仍待确认。';
    const ask = async (
      prompt: string,
      input: string,
      mode: Parameters<DeepSeek['complete']>[4],
      signal?: AbortSignal,
    ) =>
      (await provider.complete(key, model, prompt, input, mode, signal))
        .content;
    const review = async (
      input: string,
      result: string,
      mode: 'email' | 'polish' | 'translate',
      signal?: AbortSignal,
    ) => {
      checkNumberReview(
        result,
        await ask(
          numberReviewPrompt(mode, 'zh'),
          JSON.stringify({ source: input, result }),
          'language-review',
          signal,
        ),
      );
    };
    if (scenario === 'language') {
      for (const mode of ['translate', 'polish', 'email'] as const) {
        const input =
          mode === 'email'
            ? 'Dear Sam,\n' + source + '\nBest regards,\nAlex'
            : source;
        const task = {
          input,
          mode,
          direction: 'auto' as const,
          requestId: 'synthetic',
        };
        const draft = languageOutput(
          task,
          await ask(languagePrompt(task), input, 'language'),
        );
        const { result } = draft;
        checkLanguageReview(
          task,
          draft,
          await ask(
            languageReviewPrompt(mode, draft.sourceLanguage),
            JSON.stringify({ source: input, result }),
            'language-review',
          ),
        );
        for (const id of ['110', '0808', 'T-00123', 'RMB 1,035'])
          assert(result.includes(id), result);
        if (mode === 'email') assert.equal(result.split('Alex').length, 2);
      }
    } else if (scenario === 'whatsapp') {
      const translationSignal = AbortSignal.timeout(28000);
      const result = translationOutput(
        await ask(translationPrompt, source, 'translation', translationSignal),
      );
      assert.equal(result.target, 'en');
      await review(source, result.translation, 'translate', translationSignal);
      const signal = AbortSignal.timeout(8000);
      const draft = '您的房号是0808，酒店接送仍待确认。';
      const input = JSON.stringify({
        messages: [
          {
            direction: 'inbound',
            text: 'What is my room number? Is the pickup confirmed?',
          },
        ],
        draft,
      });
      const suggestion = suggestionOutput(
        await ask(suggestionPrompt, input, 'suggestion', signal),
        draft,
      );
      assert.equal(suggestion.mode, 'replace');
      assert(suggestion.suggestion.includes('0808'));
      await review(draft, suggestion.suggestion, 'translate', signal);
    } else throw Error('unknown scenario');
    console.log('PASS', scenario);
  } finally {
    console.log('usage', scenario, calls, tokens, cost.toFixed(6));
  }
}
if (require.main === module) {
  const key = process.env.DEEPSEEK_API_KEY;
  assert(
    key && process.argv[2] === '--live',
    'Paid test requires --live and DEEPSEEK_API_KEY',
  );
  void runDeepSeekChecks(
    'deepseek-flash',
    key,
    process.argv[3] ?? 'long',
  ).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Live check failed');
    process.exitCode = 1;
  });
}
