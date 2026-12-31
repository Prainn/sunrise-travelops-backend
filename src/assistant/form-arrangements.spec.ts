import { arrangeEvents, reconcile } from './form-arrangements';
import {
  fields,
  formDay,
  mergeManualDays,
  merge,
  type Fields,
} from './form-preview';
import {
  formDecoder,
  modelFields,
  prompt,
  readForm,
  originalLetter,
  modelDraft,
  formHistory,
  type SelectedMessage,
} from './form-extraction';
import { mask, contacts } from './shared';
import { lookup } from './retrieval';

function extractionFields(previous: Fields) {
  return {
    parse: (input: unknown) =>
      readForm(modelFields.parse(input), [], previous).values,
  };
}

describe('从所选消息填写独立站询盘和行程', () => {
  it('录入只检查资料，规划和查价仍可检索资源与经验', () => {
    expect(lookup.parse({ scope: 'entry' })).toMatchObject({
      resources: false,
      knowledge: false,
    });
    expect(lookup.parse({ scope: 'recommend' })).toMatchObject({
      resources: true,
      knowledge: true,
    });
  });
  it.each([
    "Hi, I'm Nora Tan.",
    'Hello, I’m Nora Tan from Singapore.',
    'My name is Nora Tan and we will arrive on 2027-04-14.',
    '客户称呼填 Nora Tan，邮箱后补',
    '客户称呼改为 Nora Tan',
  ])('识别称呼并在送入模型前遮盖 %s', (text) => {
    const line = text + '\nnora@example.test';
    expect(contacts(line)).toEqual({
      customerName: 'Nora Tan',
      contactInfo: 'nora@example.test',
    });
    expect(mask(line)).not.toMatch(/Nora|Tan|@/);
  });
  it('普通的自我描述、服务日期和证件不填作姓名或电话', () => {
    expect(
      contacts('I am travelling to Dali on 2027-04-14. 护照 E12345678'),
    ).toEqual({});
  });

  it('在本地还原所选消息中的客户原信，不采用助手回复或假造的引文', () => {
    const letter =
      "Hi, I'm Nora Tan. Two guests.\n\nRegards,\nNora Tan\nnora@example.test";
    const safe = mask(letter);
    expect(safe).not.toContain('Nora');
    const messages: SelectedMessage[] = [
      { id: 1, role: 'user', text: '客户来信\n' + letter + '\n我的说明' },
      { id: 2, role: 'assistant', text: letter },
    ];
    const quote = {
      id: 1,
      first: 'Hi, [客户称呼已隐藏].',
      last: 'Regards,\n[客户称呼已隐藏]\n[联系方式已隐藏]',
    };
    expect(originalLetter(messages, quote)).toBe(letter);
    const wrapped = {
      ...quote,
      last: 'Regards, [客户称呼已隐藏] [联系方式已隐藏]',
    };
    expect(originalLetter(messages, wrapped)).toBe(letter);
    expect(
      originalLetter(
        [{ ...messages[0], text: letter + '\n' + letter }],
        wrapped,
      ),
    ).toBeUndefined();
    expect(
      originalLetter(messages, { ...wrapped, first: 'Hi,[客户称呼已隐藏].' }),
    ).toBeUndefined();
    expect(originalLetter(messages, { ...quote, id: 2 })).toBeUndefined();
    expect(
      originalLetter(messages, { ...quote, last: 'See you!' }),
    ).toBeUndefined();
    expect(
      originalLetter([{ ...messages[0], text: letter + '\n' + letter }], quote),
    ).toBeUndefined();
    const result = readForm(
      modelFields.parse({ letters: [quote, { ...quote, id: 2 }] }),
      messages,
    );
    expect([...result.originals]).toEqual([letter]);
    expect(result.changes).toHaveLength(1);
  });

  it('保留每条消息、身份和顺序，正文里的日序不决定分段', () => {
    const selected: SelectedMessage[] = [
      { id: 1, role: 'assistant', text: 'D1\n第一天\n第二天' },
      { id: 2, role: 'user', text: '最新安排' },
      { id: 3, role: 'user', text: 'x'.repeat(20000) },
    ];
    const notes = ['只改第三天', '法语', '只改送站路线'];
    const questions = ['第三天用什么语言？', '需要用车吗？'];
    expect(
      formHistory(
        selected,
        notes,
        { pax: 2, originalMessage: '未脱敏原信', country: '西班牙' },
        { 1: questions },
      ),
    ).toEqual([
      { role: 'user', content: { messages: selected } },
      { role: 'user', content: { note: notes[0] } },
      { role: 'assistant', content: { text: questions.join('\n') } },
      { role: 'user', content: { note: notes[1] } },
      { role: 'assistant', content: { pax: 2, country: '西班牙' } },
    ]);
  });

  it('最后一条助手消息同时包含当前逐日字段和原话，无需把表单塞入计调的补充', () => {
    const text = '这一段需要用车吗？\n还是只安排导游？';
    const draft = fields.parse({
      contactInfo: '仅在本地',
      serviceDates: null,
      days: [
        {
          number: 3,
          depart: '成都',
          end: '成都',
          guide: '法语',
          transport: [
            { name: '接站', from: '成都', to: '成都', mode: 'private_vehicle' },
          ],
        },
      ],
    });
    const history = formHistory([], ['只改第三天的时间'], draft, { 0: [text] });
    const message = history.at(-1)!;
    expect(message.role).toBe('assistant');
    const sent = JSON.parse(JSON.stringify(message.content)) as unknown;
    expect(sent).toMatchObject({
      text,
      days: [
        {
          number: 3,
          guide: '法语',
          departCity: '成都',
          endCity: '成都',
          transport: [{ fromCity: '成都', toCity: '成都' }],
        },
      ],
    });
    expect(sent).not.toHaveProperty('serviceDates');
    expect(sent).not.toHaveProperty('contactInfo');
    expect(sent).not.toHaveProperty('draft');
    expect(modelFields.parse(sent)).toEqual(sent);
  });

  it('单个字段类型错误仍能保留可用字段、其他日程和原始问题', () => {
    const questions = ['请确定人数。', '导游讲哪种语言？', '请确定人数。'];
    const r = readForm(
      modelFields.parse({
        plannedDays: 3,
        pax: '两人',
        days: [
          {
            number: 1,
            city: '甲',
            hotels: [{ stars: 4, breakfast: '不确定' }],
          },
          { city: '乙' },
          { number: 3, city: '丙' },
        ],
        text: questions.join('\n'),
      }),
      [],
    );
    expect(r.values.days!.map((d) => d.number)).toEqual([1, 3]);
    expect(r.values.days![0].hotels[0]).toMatchObject({ tier: 'B' });
    expect(r.questions).toEqual([questions.join('\n')]);
    expect(r.changes).toEqual([
      '人数格式不符，请核对。',
      '第 1 天 · 酒店第 1 项 · 是否含早格式不符，请核对。',
      '行程第 2 行 · 日序格式不符，请核对。',
    ]);
  });
  it('指出没有对应行程日的明细，保留原提问，不代填或改写逐日安排', () => {
    const report = jest.fn();
    const text = '到哪天？\n到哪天？';
    const previous = fields.parse({
      days: [{ number: 2, guide: '法语', visits: [{ name: '公园' }] }],
    });
    const result = readForm(
      formDecoder(report).parse({
        visits: [{ name: '景点一' }, { name: '景点二' }],
        guide: '英语',
        hotels: [],
        text,
        days: [{ number: 2, internal: '下午到站' }],
      }),
      [],
      previous,
    );
    expect(report).toHaveBeenCalledWith([
      { path: ['visits'], code: 'missing_day' },
      { path: ['guide'], code: 'missing_day' },
    ]);
    expect(result.changes).toHaveLength(2);
    expect(result.changes[0]).toContain('2 项景点');
    expect(result.changes[1]).toContain('导游语言');
    expect(result.values.days).toEqual([
      { ...previous.days![0], internal: '下午到站' },
    ]);
    expect(result.questions).toEqual([text]);
  });
  it('更正中的陌生键原样反馈，不把路径当作下标写入表单', () => {
    const report = jest.fn();
    const decode = formDecoder(report);
    const key = 'days[2].guide';
    const original = fields.parse({
      days: [1, 2, 3].map((number) => ({ number, guide: '英语' })),
    });
    const correction = readForm(decode.parse({ [key]: '法语' }), [], original);
    expect(merge(original, correction.values)).toEqual(original);
    expect(report).toHaveBeenCalledWith([
      { path: [key], code: 'unmapped_field' },
    ]);
    expect(correction.changes[0]).toContain(key);
    const mixed = readForm(
      decode.parse({
        days: [{ number: 3, guide: '法语', extra: 'unknown' }],
        text: '还有别的要求吗？',
      }),
      [],
      original,
    );
    expect(mixed.values.days![0].guide).toBe('法语');
    expect(mixed.questions).toEqual(['还有别的要求吗？']);
    expect(report).toHaveBeenLastCalledWith([
      { path: ['days', 0, 'extra'], code: 'unmapped_field' },
    ]);
    expect(mixed.changes).toHaveLength(1);
  });
  it('同城、专车和导游适用三天，字段之外的字句不决定行程', () => {
    const questions = ['客人从哪里来？', '有几位？', '客人从哪里来？'];
    const result = readForm(
      modelFields.parse({
        plannedDays: 3,
        destinations: ['成都'],
        days: [
          {
            number: 1,
            through: 3,
            city: '成都',
            guide: '英语',
            transport: [
              {
                name: '市内专车',
                mode: 'private_vehicle',
                fromCity: '成都',
                toCity: '成都',
              },
            ],
          },
        ],
        text: questions.join('\n'),
      }),
      [{ role: 'user', id: 1, text: '三天都在成都，有专车和英语导游' }],
    );
    const f = result.values;
    reconcile(f, {});
    expect(f.destinations).toEqual(['成都']);
    expect(f.pax).toBeUndefined();
    expect(f.days).toHaveLength(3);
    for (const day of f.days!) {
      expect(day).toMatchObject({
        depart: '成都',
        end: '成都',
        guide: '英语',
        visits: [],
        hotels: [],
        transport: [
          { from: '成都', to: '成都', mode: 'private_vehicle', fee: 'UNKNOWN' },
        ],
      });
    }
    expect(result.questions).toEqual([questions.join('\n')]);
    expect(f).not.toHaveProperty('questions');
  });
  it('摘要、提问、内部备注和消息里的关键词都不改写字段或补服务', () => {
    const text =
      '全程专车和英语导游，酒店含早，第三天送机，航班19:20，内部成本。';
    const result = readForm(
      modelFields.parse({
        title: '保留询盘原名',
        requirements: text,
        text,
        plannedDays: 3,
        days: [
          { number: 1, city: '重庆', internal: text, hotels: [{ name: '乙' }] },
        ],
      }),
      [{ id: 1, role: 'user', text }],
    );
    const f = result.values;
    reconcile(f, {
      requirements: '甲',
      days: [formDay.parse({ number: 1, hotels: [{ name: '甲' }] })],
    });
    expect(f.days).toHaveLength(1);
    expect(f.days![0]).toMatchObject({
      guide: '',
      transport: [],
      internal: text,
    });
    expect(f.days![0].hotels[0].breakfast).toBeUndefined();
    expect(f.requirements).toBe(text);
    expect(f.title).toBe('保留询盘原名');
    expect(result.questions).toEqual([text]);
  });
  it('逐日读取酒店、交通和语种，保留手填路线和房间详情', () => {
    const result = readForm(
      modelFields.parse({
        plannedDays: 3,
        hotelStars: 4,
        days: [
          {
            number: 1,
            city: '成都',
            guide: '英语',
            overnight: '成都',
            transport: [{ mode: 'private_vehicle', pickup: true }],
            hotels: [
              { name: '甲', stars: 4, breakfast: true, room: '双床房 1 间' },
            ],
          },
          {
            number: 2,
            guide: '法语',
            city: '成都',
            transport: [{ name: '专车', mode: 'private_vehicle' }],
            overnight: '成都',
            hotels: [
              { name: '乙', room: '大床房 2 间', breakfast: false, stars: 5 },
            ],
          },
          {
            number: 3,
            noStay: true,
            city: '成都',
            guide: '英语',
            transport: [{ mode: 'private_vehicle', dropoff: true }],
          },
        ],
      }),
      [],
    );
    const f = result.values;
    expect(result.tier).toBe('B');
    reconcile(f, {});
    expect(f.days![0].hotels[0]).toMatchObject({
      name: '甲',
      room: '双床房 1 间',
      breakfast: true,
      tier: 'B',
    });
    expect(f.days![1]).toMatchObject({
      guide: '法语',
      hotels: [
        { name: '乙', room: '大床房 2 间', breakfast: false, tier: 'A' },
      ],
    });
    expect(f.days![2].hotels).toEqual([]);
    expect(f.days!.map((d) => d.transport.length)).toEqual([1, 1, 1]);
    expect(f.days![0].transport[0]).toMatchObject({
      pickup: true,
      from: '',
      to: '',
      mode: 'private_vehicle',
    });
    expect(f.days![2].transport[0]).toMatchObject({
      dropoff: true,
      from: '',
      to: '',
    });
    const patch = structuredClone(f);
    patch.days![1].transport = [];
    reconcile(patch, f, { patch });
    expect(patch.days![1].transport).toEqual([]);
  });

  it('改第三天的语种，再改交通，各天城市和语种都不被总述覆盖', () => {
    expect(prompt).not.toContain('daily');
    const previous = fields.parse({
      plannedDays: 4,
      days: [1, 2, 3, 4].map((number) => ({
        number,
        guide: '英语',
        depart: number <= 2 ? '甲' : '乙',
        end: number < 2 ? '甲' : '乙',
      })),
    });
    const first = merge(
      previous,
      extractionFields(previous).parse({
        days: [{ number: 3, guide: '法语' }],
        daily: {
          city: '甲到乙共四天',
          guide: '仅第三天法语',
          privateCar: [true, true, true, true],
        },
      }),
    );
    const draft = merge(
      first,
      extractionFields(first).parse({
        days: [
          {
            number: 3,
            transport: [
              {
                name: '专车',
                mode: 'private_vehicle',
                fromCity: '乙',
                toCity: '乙',
              },
            ],
          },
        ],
      }),
    );
    reconcile(draft, first);
    expect(draft.days.map((d) => d.guide)).toEqual([
      '英语',
      '英语',
      '法语',
      '英语',
    ]);
    expect(draft.days.map((d) => [d.depart, d.end])).toEqual([
      ['甲', '甲'],
      ['甲', '乙'],
      ['乙', '乙'],
      ['乙', '乙'],
    ]);
    expect(draft.days[2].transport).toMatchObject([
      { mode: 'private_vehicle', from: '乙', to: '乙' },
    ]);
    expect(previous.days![2].guide).toBe('英语');
    expect(modelDraft(draft)).not.toHaveProperty('daily');
  });

  it('助手只能提供表单字段，不能指定负责人、私人信息、资源 ID 或人工标记', () => {
    const privateId = 'f234a238-3b5f-42e5-8a02-41f2b898ad87';
    const parsed = modelFields.parse({
      ownerId: privateId,
      contactInfo: 'not-reliable',
      customerName: '不可信',
      originalMessage: '虚构的原话',
      unresolved: ['不能保存'],
      country: '日本',
      days: [
        {
          number: 1,
          visits: [{ name: '翠湖', manual: true, refId: privateId }],
          hotels: [{ name: '甲', refId: privateId }],
        },
      ],
    });
    expect(JSON.stringify(parsed)).not.toContain(privateId);
    const f = readForm(parsed, []).values;
    expect(f.days![0].visits[0].manual).toBe(false);
    expect(f).not.toHaveProperty('originalMessage');
    expect(f).not.toHaveProperty('customerName');
    expect(f).not.toHaveProperty('contactInfo');
    expect(f).not.toHaveProperty('unresolved');
    f.days![0].visits[0].refId = privateId;
    const draft = modelDraft({
      ...f,
      customerName: '客户',
      originalMessage: '原信',
      contactInfo: '私人电话',
    });
    expect(draft).not.toHaveProperty('questions');
    expect(JSON.stringify(draft)).not.toMatch(
      /原信|私人电话|客户|refId|manual/,
    );
  });
  it('只补酒店时保留路线、导游和手填备注，显式删除的项目才清空', () => {
    const old = fields.parse({
      days: [
        {
          number: 3,
          depart: '昆明',
          end: '大理',
          overnight: '大理',
          guide: '英语',
          internal: '上午到站，留足午餐时间',
          visits: [{ name: '古城', order: 3 }],
          transport: [
            {
              name: '高铁二等座',
              mode: 'hsr',
              from: '昆明',
              to: '大理',
              order: 1,
            },
            {
              name: '专车接站',
              mode: 'private_vehicle',
              from: '大理',
              to: '大理',
              order: 2,
            },
          ],
          services: [{ name: '寄存行李' }],
          meals: [{ name: '午餐', slot: 'lunch' }],
          hotels: [
            { name: '', room: '双床房 1 间', tier: 'B', breakfast: true },
          ],
        },
      ],
    });
    const delta = extractionFields(old).parse({
      title: '昆明大理六日询盘',
      days: [{ number: 3, hotels: [{ name: '大理云舍酒店' }] }],
    });
    const newer = merge(old, delta);
    expect(newer.title).toBe('昆明大理六日询盘');
    expect(newer.days).toEqual([
      {
        ...old.days![0],
        hotels: [
          {
            name: '大理云舍酒店',
            room: '双床房 1 间',
            tier: 'B',
            breakfast: true,
          },
        ],
      },
    ]);
    const removed = extractionFields(newer).parse({
      days: [{ number: 3, visits: [] }],
    });
    expect(removed.days).toEqual([{ ...newer.days[0], visits: [] }]);
    expect(old.days![0].hotels[0].name).toBe('');
  });
  it('同一晚手填早餐、手动删除景点与补充说明换酒店同时发生时只以实际改过的字段为准', () => {
    const old = fields.parse({
      days: [
        {
          number: 2,
          overnight: '大理',
          visits: [{ name: '古城' }],
          hotels: [{ name: '甲', room: '双床房', tier: 'B' }],
        },
      ],
    });
    const patch = structuredClone(old);
    patch.days![0].hotels[0].breakfast = true;
    patch.days![0].visits = [];
    const proposed = merge(
      old,
      extractionFields(old).parse({
        days: [
          {
            number: 2,
            guide: '英语',
            visits: [{ name: '喜洲' }],
            hotels: [{ name: '乙', breakfast: false }],
          },
        ],
      }),
    );
    const combined = merge(proposed, mergeManualDays(old, proposed, patch));
    expect(combined.days[0]).toMatchObject({
      guide: '英语',
      visits: [],
      hotels: [{ name: '乙', room: '双床房', breakfast: true, tier: 'B' }],
    });
    patch.days![0].hotels[0].name = '丙';
    expect(mergeManualDays(old, proposed, patch).days![0].hotels[0].name).toBe(
      '丙',
    );
  });
  it('住宿城市和不住宿同时出现时保留双方，未提到的酒店与标记不自动重置', () => {
    const old = fields.parse({
      days: [
        {
          number: 2,
          overnight: '大理',
          hotels: [{ name: '甲' }],
          guide: '英语',
        },
      ],
    });
    const conflict = extractionFields(old).parse({
      days: [{ number: 2, noStay: true }],
    });
    expect(conflict.days![0]).toMatchObject({
      overnight: '大理',
      hotels: [{ name: '甲' }],
      noStay: true,
      guide: '英语',
    });
    const same = extractionFields(conflict).parse({
      days: [{ number: 2, guide: '法语', overnight: '大理' }],
    });
    expect(same.days![0]).toMatchObject({
      noStay: true,
      hotels: [{ name: '甲' }],
      guide: '法语',
    });
    const resolved = extractionFields(same).parse({
      days: [{ number: 2, noStay: false, hotels: [] }],
    });
    expect(resolved.days![0]).toMatchObject({
      overnight: '大理',
      hotels: [],
      noStay: false,
      guide: '法语',
    });
  });
  it('单城接送不替计调填写交通段缺失的城市，不从项目反填路线', () => {
    const f = readForm(
      modelFields.parse({
        days: [
          {
            number: 1,
            city: '昆明',
            transport: [
              {
                name: '机场接机',
                mode: 'private_vehicle',
                pickup: true,
                toCity: '昆明',
              },
            ],
          },
          {
            number: 2,
            transport: [
              {
                name: '送机',
                mode: 'private_vehicle',
                dropoff: true,
                fromCity: '昆明',
              },
            ],
          },
        ],
      }),
      [],
    ).values;
    const original = structuredClone(f);
    reconcile(f, {});
    expect(f).toEqual(original);
    expect(f.days![0].transport[0]).toMatchObject({ from: '', to: '昆明' });
    expect(f.days![1]).toMatchObject({
      depart: '',
      end: '',
      transport: [{ from: '昆明', to: '' }],
    });
  });
  it('按模型给出的先后顺序填写交通和景点。路线冲突只提示，不重排或另加车辆', () => {
    const d = formDay.parse({
      number: 3,
      depart: '成都',
      end: '重庆',
      visits: [
        { name: '人民公园', order: 2 },
        { name: '洪崖洞', order: 4 },
      ],
      transport: [
        { name: '高铁二等座', from: '成都', to: '重庆', mode: 'hsr', order: 1 },
        {
          name: '接站',
          from: '重庆',
          to: '重庆',
          mode: 'private_vehicle',
          order: 3,
        },
      ],
    });
    const original = structuredClone(d);
    reconcile({ days: [d] }, {});
    const result = arrangeEvents(
      d,
      'a',
      [
        { id: 'park', city: 'a' },
        { id: 'view', city: 'b' },
      ],
      [
        { id: 'train', fromCityId: 'a', toCityId: 'b' },
        { id: 'car', fromCityId: 'b', toCityId: 'b' },
      ],
    );
    expect(result).toEqual({
      ids: ['train', 'park', 'car', 'view'],
      conflict: true,
    });
    expect(d).toEqual(original);
  });
  it('往返、途经地和手工修改的路线保持原样', () => {
    const day = formDay.parse({
      number: 1,
      depart: '甲',
      end: '甲',
      via: ['乙'],
      visits: [{ name: '公园', order: 2 }],
      transport: [
        { name: '高铁', from: '甲', to: '乙', mode: 'hsr', order: 1 },
        { name: '高铁', from: '乙', to: '甲', mode: 'hsr', order: 3 },
      ],
    });
    const f = { days: [day] };
    const original = structuredClone(f);
    reconcile(f, {});
    expect(f).toEqual(original);
    day.transport = [];
    day.via = [];
    const patch = structuredClone(f);
    reconcile(f, original, { patch });
    expect(f).toEqual(patch);
  });
  it('标出还没抵达就游览、已经离开才游览以及提前接站', () => {
    const from = '成都',
      to = '重庆';
    for (const [city, visit, train, pickup] of [
      [to, 1, 2, 3],
      [from, 3, 1, 2],
      [to, 3, 2, 1],
    ] as const) {
      const day = formDay.parse({
        number: 1,
        visits: [{ name: '景区', order: visit }],
        transport: [
          { name: '高铁', mode: 'hsr', from, to, order: train },
          {
            name: '专车接站',
            mode: 'private_vehicle',
            from: to,
            to,
            order: pickup,
          },
        ],
      });
      expect(
        arrangeEvents(
          day,
          from,
          [{ id: 'visit', city }],
          [
            { id: 'train', fromCityId: from, toCityId: to },
            { id: 'pickup', fromCityId: to, toCityId: to },
          ],
        ).conflict,
      ).toBe(true);
    }
  });
});
