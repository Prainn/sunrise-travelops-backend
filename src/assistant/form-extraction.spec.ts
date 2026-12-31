import {
  editedFields,
  manualPatch,
  fields,
  formDay,
  mergeManualDays,
  merge,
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
import { mask, contacts, maskedSource } from './shared';
import { lookup } from './retrieval';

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

  it('多轮历史只带询盘和每天的城市，不把标题、个人信息或行程明细发给模型', () => {
    const text = '哪天到大理？\n哪天到大理？';
    const draft = fields.parse({
      contactInfo: '仅在本地',
      title: '计调手填标题',
      serviceDates: null,
      days: [
        {
          number: 3,
          depart: '昆明',
          via: ['楚雄'],
          end: '大理',
          overnight: '大理',
        },
      ],
    });
    const history = formHistory([], ['第三天'], draft, { 0: [text] });
    const message = history.at(-1)!;
    expect(message.role).toBe('assistant');
    expect(message.content).toEqual({
      text,
      days: [
        {
          number: 3,
          departCity: '昆明',
          via: ['楚雄'],
          endCity: '大理',
          overnight: '大理',
        },
      ],
    });
    expect(modelFields.parse(message.content)).toEqual(message.content);
    expect(prompt).not.toContain('transport');
    expect(prompt).not.toContain('hotelStars');
    expect(prompt).not.toContain('guide');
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
            via: '未定',
          },
          { city: '乙' },
          { number: 3, city: '丙' },
        ],
        text: questions.join('\n'),
      }),
      [],
    );
    expect(r.values.days!.map((d) => d.number)).toEqual([1, 3]);
    expect(r.values.days![0].via).toEqual([]);
    expect(r.questions).toEqual([questions.join('\n')]);
    expect(r.changes).toEqual([
      '人数格式不符，请核对。',
      '第 1 天 · 途经城市格式不符，请核对。',
      '行程第 2 行 · 日序格式不符，请核对。',
    ]);
  });
  it('日序缺失和无法绑定的键只供核对，原始问题不变', () => {
    const report = jest.fn();
    const text = '到哪天？\n到哪天？';
    const previous = fields.parse({
      days: [{ number: 2, depart: '昆明', end: '大理' }],
    });
    const key = 'days[2].departCity';
    const result = readForm(
      formDecoder(report).parse({
        via: ['楚雄', '丽江'],
        [key]: '丽江',
        days: [{ number: 2, overnight: '大理' }],
        text,
      }),
      [],
      previous,
    );
    expect(report).toHaveBeenCalledWith([
      { path: ['via'], code: 'missing_day' },
      { path: [key], code: 'unmapped_field' },
    ]);
    expect(result.changes).toHaveLength(2);
    expect(result.changes[0]).toContain('2 项途经城市');
    expect(result.changes[1]).toContain('对照所选消息核对');
    expect(result.changes[1]).not.toContain(key);
    expect(result.values.days).toEqual([
      { ...previous.days![0], overnight: '大理' },
    ]);
    expect(result.questions).toEqual([text]);
  });

  it('三天同城只生成城市，保留询盘中的专车和导游需求，模型多给的安排也不写入', () => {
    const requirements = '三天都在成都，有专车和英语导游。';
    const result = readForm(
      modelFields.parse({
        plannedDays: 3,
        requirements,
        hotelStars: 4,
        title: '自拟标题',
        days: [
          {
            number: 1,
            through: 3,
            city: '成都',
            guide: '英语',
            transport: [{ name: '专车' }],
            internal: '内部备注',
            hotels: [{ name: '酒店' }],
            noStay: true,
            meals: [{ name: '早餐' }],
            visits: [{ name: '景点' }],
            services: [{ name: '服务' }],
          },
        ],
        text: '需要导游吗？\n\n需要导游吗？',
      }),
      [],
    );
    expect(result.values).toEqual({
      plannedDays: 3,
      requirements,
      days: [1, 2, 3].map((number) => ({
        number,
        depart: '成都',
        via: [],
        end: '成都',
        overnight: '',
      })),
    });
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toContain('导游、用车');
    expect(result.changes[0]).not.toContain('internal');
    expect(result.questions).toEqual(['需要导游吗？\n\n需要导游吗？']);
    expect(
      fields.safeParse({ days: [{ number: 1, guide: '英语' }] }).success,
    ).toBe(false);
  });

  it('只更正对应日的城市，同日分次给出的城市也不覆盖其余字段', () => {
    const draft = fields.parse({
      days: [
        { number: 1, depart: '成都' },
        {
          number: 3,
          depart: '大理',
          via: ['楚雄'],
          end: '昆明',
          overnight: '昆明',
        },
      ],
    });
    const update = readForm(
      modelFields.parse({
        days: [
          { number: 3, endCity: '丽江', departCity: null, via: [] },
          { number: 3, overnight: '丽江' },
        ],
      }),
      [],
      draft,
    );
    expect(merge(draft, update.values).days).toEqual([
      draft.days![0],
      {
        number: 3,
        depart: '大理',
        via: [],
        end: '丽江',
        overnight: '丽江',
      },
    ]);
  });

  it('手改只给一座城市时保留同日其他栏，明确留空时才清除', () => {
    const draft = fields.parse({
      days: [
        {
          number: 3,
          depart: '昆明',
          via: ['楚雄'],
          end: '大理',
          overnight: '大理',
        },
      ],
    });
    const edits = editedFields(
      draft,
      manualPatch.parse({
        days: [
          { number: 3, end: '丽江' },
          { number: 3, overnight: '' },
        ],
      }),
    );
    expect(edits.days).toEqual([
      { number: 3, depart: '昆明', via: ['楚雄'], end: '丽江', overnight: '' },
    ]);
    expect(draft.days![0].overnight).toBe('大理');
  });

  it('同轮手改只优先写入计调改过的字段，原本空白的行程日也能一起修改', () => {
    const before = fields.parse({
      days: [{ number: 1, depart: '昆明', end: '大理', via: ['楚雄'] }],
    });
    const patch = fields.parse({
      days: [
        { ...before.days![0], via: [] },
        { number: 2, end: '大理' },
      ],
    });
    const updated = merge(before, patch);
    const proposal = readForm(
      modelFields.parse({
        days: [
          { number: 1, via: ['昆明'], endCity: '丽江' },
          { number: 2, departCity: '丽江', endCity: '昆明', overnight: '大理' },
        ],
      }),
      [],
      updated,
    );
    const merged = mergeManualDays(
      before,
      merge(updated, proposal.values),
      patch,
    );
    expect(merged.days).toEqual([
      formDay.parse({ number: 1, depart: '昆明', via: [], end: '丽江' }),
      formDay.parse({
        number: 2,
        depart: '丽江',
        end: '大理',
        overnight: '大理',
      }),
    ]);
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
    expect(f.days![0]).toEqual(formDay.parse({ number: 1 }));
    expect(f).not.toHaveProperty('originalMessage');
    expect(f).not.toHaveProperty('customerName');
    expect(f).not.toHaveProperty('contactInfo');
    expect(f).not.toHaveProperty('unresolved');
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
});

describe('所选来信片段', () => {
  const text = '记录如下\nHi there,\nhello.\nThanks.';
  const span = { id: 1, first: 'Hi there,', last: 'Thanks.' };
  const extract = (letters: (typeof span)[]) =>
    readForm(modelFields.parse({ letters }), [{ id: 1, role: 'user', text }]);
  it('同一段只用一次，相邻内容可以拼接', () => {
    expect([...extract([span, span]).originals]).toEqual([text.slice(5)]);
    expect([
      ...extract([
        { ...span, last: 'hello.' },
        { ...span, first: 'Thanks.' },
      ]).originals,
    ]).toEqual(['Hi there,\nhello.', 'Thanks.']);
  });
  it('引文前后和正文均有脱敏内容时，仍按原消息定位，不从隐藏标记中间截取', () => {
    const mail =
      "Hello, I'm Nora Tan.\nContact nora@example.test\nNora Tan\nThank you.";
    const value =
      '客户称呼：测试样例，\n' + mail + '\n备用 backup@example.test';
    const source = maskedSource(value);
    expect(source.text).toEqual(mask(value));
    expect(source.text).toBe(
      '[客户称呼已隐藏]，\nHello, [客户称呼已隐藏].\nContact [联系方式已隐藏]\n[客户称呼已隐藏]\nThank you.\n备用 [联系方式已隐藏]',
    );
    expect(source.originalOffset(2)).toBeUndefined();
    const result = readForm(
      modelFields.parse({
        letters: [
          { id: 1, first: 'Hello, [客户称呼已隐藏]', last: 'Thank you.' },
        ],
      }),
      [{ id: 1, role: 'user', text: value }],
    );
    expect([...result.originals]).toEqual([mail]);
  });
  it('新摘录和已填原话不同才提供选择，不替计调更换原话', () => {
    const reply = modelFields.parse({
      letters: [span],
      text: '还需要补充吗？',
    });
    const choose = (originalMessage: string) =>
      readForm(reply, [{ id: 1, role: 'user', text }], { originalMessage });
    const result = choose('hello.');
    expect(result.letterOptions).toEqual([
      { id: 1, start: 5, end: text.length },
    ]);
    expect(result.letter).toBe(text.slice(5));
    expect(result.values.originalMessage).toBeUndefined();
    expect(result.questions).toEqual(['还需要补充吗？']);
    expect(choose(text.slice(5)).letterOptions).toBeUndefined();
    expect(choose('').letterOptions).toBeUndefined();
  });
  it('相交或嵌套的引用留给计调选择，不拼接、不截断', () => {
    for (const last of ['Thanks.', 'hello.']) {
      const result = extract([{ ...span, first: '记录如下', last }, span]);
      expect(result.originals.size).toBe(0);
      expect(
        result.letterOptions?.map((r) => text.slice(r.start, r.end)),
      ).toEqual([
        text.slice(0, text.indexOf(last) + last.length),
        text.slice(5),
      ]);
      expect(result.changes[0]).toContain('重叠');
    }
  });
});

describe('区分格式元数据和未录入的业务信息', () => {
  it('只忽略顶层的 JSON 输出标记，仍报告未知值、日内字段和真实格式错误', () => {
    const report = jest.fn();
    const decoder = formDecoder(report);
    expect(decoder.parse({ type: 'json_object', pax: 3 })).toEqual({ pax: 3 });
    expect(report).not.toHaveBeenCalled();
    decoder.parse({
      type: 'private',
      days: [{ number: 1, type: 'json_object' }],
      pax: '家庭',
    });
    expect(report).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ path: ['pax'] }),
        { path: ['type'], code: 'unmapped_field' },
        { path: ['days', 0, 'type'], code: 'unmapped_field' },
      ]),
    );
  });
});

describe('询盘需求摘要的模型输出', () => {
  it('语言司机错放在用车时仍替换司机，包车和导游保持不变', () => {
    const prior = {
      用车: '私人包车',
      司机: '英语司机',
      导游: '英语导游',
      行李: '折叠轮椅，留足行李空间',
    };
    const decode = formDecoder(undefined, prior);
    expect(
      decode.parse({ requirements: { 用车: '中文司机' } }).requirements,
    ).toBe('私人包车；中文司机；英语导游；折叠轮椅，留足行李空间');
    expect(
      decode.parse({ requirements: { 用车: '换成七座车' } }).requirements,
    ).toBe('换成七座车；英语司机；英语导游；折叠轮椅，留足行李空间');
    expect(modelDraft({ requirements: '原文' }, prior).requirements).toEqual(
      prior,
    );
  });
  it('原文有明确的儿童年龄时补足遗漏，未知客源不写占位词', () => {
    const raw = { country: '未提及', requirements: { 饮食: '儿子吃素' } };
    const parse = (input: string) =>
      formDecoder(undefined, {}, input).parse(raw);
    expect(parse("We're two adults and our son, age 9.")).toMatchObject({
      requirements: '儿童9岁；儿子吃素',
    });
    expect(
      parse("We're two adults and our son, age 9.").country,
    ).toBeUndefined();
    expect(parse('孩子10岁').requirements).toBe('儿童10岁；儿子吃素');
    for (const input of [
      'son, age 9 months',
      'son, age 9.5',
      '9 November, our son',
      '儿子9月到',
      '女儿5岁，儿子9岁',
      'son, age 23',
    ]) {
      expect(parse(input).requirements).toBe('儿子吃素');
    }
    expect(
      formDecoder(undefined, {}, 'son, age 9.').parse({
        requirements: { 饮食: '9岁儿子吃素' },
      }).requirements,
    ).toBe('9岁儿子吃素');
  });
  it('问询模式按类别增改，保留未变的要求，不修改模型原文', () => {
    const first = formDecoder(undefined, {}).parse({
      requirements: {
        行李: '预留行李空间',
        司机: '英语司机',
        酒店: '自订酒店',
        无障碍: '折叠轮椅',
      },
    });
    expect(first.requirements).toBe(
      '英语司机；自订酒店；折叠轮椅；预留行李空间',
    );
    const change = { requirements: { 司机: '中文司机' } };
    const next = formDecoder(undefined, first.preferenceParts).parse(change);
    expect(next.requirements).toBe(
      '中文司机；自订酒店；折叠轮椅；预留行李空间',
    );
    expect(change).toEqual({ requirements: { 司机: '中文司机' } });
    expect(first.preferenceParts?.司机).toBe('英语司机');
    expect(
      formDecoder(undefined, next.preferenceParts).parse({
        pax: 4,
        requirements: {},
      }),
    ).toEqual({ pax: 4 });
    expect(modelFields.parse(change).requirements).toBeUndefined();
  });
  it('不绑定未知类别、嵌套对象、模型伪造的内部字段或合并后超长的分项', () => {
    const decode = formDecoder(undefined, { 导游: '英语导游' });
    for (const requirements of [
      { 路线: '大理' },
      { 司机: { 语言: '中文' } },
      { 司机: '中'.repeat(20000) },
    ]) {
      const result = decode.parse({ requirements, pax: 3 });
      expect(result.requirements).toBeUndefined();
      expect(result.preferenceParts).toBeUndefined();
      expect(result.pax).toBe(3);
      expect(result.formatIssues?.join('')).toContain('需求摘要');
    }
    expect(
      decode.parse({ preferenceParts: { 导游: '德语' } }).preferenceParts,
    ).toBeUndefined();
  });
  it('接收纯文字列表，保留原始回复，表单始终使用字符串', () => {
    const input = {
      requirements: ['包车服务', '自行预订酒店', '9岁儿童素食', '英语导游'],
    };
    const report = jest.fn();
    const summary = formDecoder(report).parse(input);
    expect(summary).toEqual({
      requirements: '包车服务；自行预订酒店；9岁儿童素食；英语导游',
    });
    expect(report).not.toHaveBeenCalled();
    expect(input.requirements).toHaveLength(4);
    expect(manualPatch.safeParse(input).success).toBe(false);
    expect(
      modelFields.parse({
        type: 'json_object',
        requirements: ['司机提供中文服务。'],
      }),
    ).toEqual({ requirements: '司机提供中文服务。' });
  });
  it('拒绝混合类型、空项和拼接后超长的摘要，不影响有效字段', () => {
    for (const requirements of [
      ['用车', { guide: '导游' }],
      ['文本', ' '],
      ['a'.repeat(10000), 'b'.repeat(10000)],
    ]) {
      const answer = modelFields.parse({ pax: 4, requirements });
      expect(answer.pax).toBe(4);
      expect(answer.requirements).toBeUndefined();
      expect(readForm(answer, []).changes.join('')).toContain('需求摘要');
    }
  });
});
