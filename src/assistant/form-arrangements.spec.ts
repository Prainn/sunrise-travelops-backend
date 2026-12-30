import {
  arrangeEvents,
  contacts,
  introducedCountry,
  orderTransferDay,
  correspondence,
  reconcile,
  requestedTier,
  statedHotel,
} from './form-arrangements';
import {
  fields,
  formDay,
  extractionFields,
  mergeManualDays,
  merge,
  modelFields,
  summarySaysNoStay,
} from './form-preview';
import { mask } from './shared';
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
  it.each([
    [
      "Hi, I'm Grace Wilson from Singapore. My parents and I are flying to Kunming.",
      'singapore',
    ],
    ["We're from New Zealand, flying from Australia.", 'new zealand'],
    ['We fly from Singapore to Kunming.', undefined],
    ["I'm Grace Wilson from Singapore. 客户国家改为马来西亚。", undefined],
    ["I'm from Singapore. We're from Canada.", undefined],
  ])('国家只取明确且唯一的自述 %s', (text, expected) => {
    expect(introducedCountry(text)).toBe(expected);
  });
  it('只在首次录入合并未定价、无独立内容的同城专车，保留已编辑、分段或单列的用车', () => {
    const source = '每天市内用专车';
    const buildDay = () =>
      formDay.parse({
        number: 1,
        depart: '昆明',
        end: '昆明',
        transport: [
          {
            name: '专车接机',
            pickup: true,
            from: '昆明',
            to: '昆明',
            mode: 'private_vehicle',
          },
        ],
        services: [{ name: '市内专车' }, { name: '欢迎晚宴' }],
      });
    const day = buildDay();
    const f = { days: [day], country: '澳大利亚' };
    expect(reconcile(f, {}, source).changes.join('')).toMatch(/只记了一次/);
    expect(day.services.map((i) => i.name)).toEqual(['欢迎晚宴']);
    expect(day.transport[0].pickup).toBe(true);
    const split = buildDay();
    expect(
      reconcile({ days: [split] }, {}, source + '。另派一辆车').changes.join(
        '',
      ),
    ).toMatch(/是否重复/);
    expect(split.services.length).toBe(2);
    const charged = buildDay();
    charged.services[0].fee = 'INCLUDED';
    reconcile({ days: [charged] }, {}, source);
    expect(charged.services.length).toBe(2);
    const ambiguous = buildDay();
    ambiguous.services = [];
    ambiguous.transport.push({
      ...ambiguous.transport[0],
      name: '市内专车',
      pickup: false,
      order: 3,
    });
    ambiguous.visits = [
      {
        name: '翠湖',
        order: 2,
        manual: false,
        description: '',
        fee: 'UNKNOWN',
        show: false,
      },
    ];
    const next = { days: [ambiguous] };
    expect(reconcile(next, {}, source).changes.join('')).toMatch(/是否重复/);
    expect(
      reconcile(next, next, source, { country: '新加坡' }).changes.join(''),
    ).toMatch(/是否重复/);
    expect(ambiguous.transport.length).toBe(2);
    const handEdited = buildDay();
    expect(
      reconcile({ days: [handEdited] }, f, source, {
        days: [handEdited],
      }).changes.join(''),
    ).toMatch(/是否重复/);
    expect(handEdited.services.length).toBe(2);
    expect(
      reconcile(f, f, "I'm from Singapore.", { country: '澳大利亚' }).origin,
    ).toBeUndefined();
  });
  it('多间房分别保留，手改房型后提醒检查旧摘要', () => {
    const day = formDay.parse({
      number: 1,
      hotels: [{ name: '酒店', room: '大床房1间、单间1间', breakfast: true }],
    });
    const f = { days: [day], requirements: '四星含早，大床房1间、单间1间。' };
    reconcile(f, {}, 'One double room and one single room with breakfast.');
    expect(day.hotels[0].room).toBe('大床房1间、单间1间');
    const after = structuredClone(f);
    after.days[0].hotels[0].room = '双床房两间';
    expect(
      reconcile(after, f, '', { days: after.days }).changes.join(''),
    ).toMatch(/核对需求摘要/);
  });
  it('只恢复原信写明且当晚城市能唯一匹配的酒店全名', () => {
    const option = {
      nameZh: '成都竹里酒店',
      nameEn: 'Zhuli Hotel',
      status: 'enabled' as const,
    };
    const source = '酒店用成都竹里酒店、重庆山城酒店。';
    const restore = (letter: string, rows = [option]) =>
      statedHotel(letter, '成都', '竹里酒店', rows);
    expect(restore(source)).toBe('成都竹里酒店');
    expect(restore('酒店用竹里酒店')).toBeUndefined();
    expect(restore('不要成都竹里酒店，改住其他酒店。')).toBeUndefined();
    expect(restore(source, [option, option])).toBeUndefined();
    expect(
      restore(source, [option, { ...option, nameZh: '竹里酒店' }]),
    ).toBeUndefined();
    expect(restore('成都竹里酒店、竹里酒店两家比较一下。')).toBeUndefined();
    expect(
      statedHotel(source, '成都', '竹里酒店', [
        { ...option, status: 'disabled' },
      ]),
    ).toBeUndefined();
  });
  it('普通的自我描述、服务日期和证件不填作姓名或电话', () => {
    expect(
      contacts('I am travelling to Dali on 2027-04-14. 护照 E12345678'),
    ).toEqual({});
  });
  it('分别保存来信和计调说明，不将整段混合文本写为原话', () => {
    const original = 'Hello, my name is Amy Lee. Two guests. amy@example.test';
    expect(
      correspondence([
        '独立站来信，请排四天。\n\n' + original + '\n\n酒店由我推荐',
        '我补充，改住南门。',
      ]),
    ).toEqual({
      originalMessage: original,
      contactChannel: 'Email',
      acquisitionSource: '独立站',
    });
    expect(correspondence(['我建议客人明天出发，电话另发'])).toEqual({});
    expect(
      correspondence([
        '客户原话：想在成都住两晚。\n\n计调另查酒店',
        '原信：请增加接机。',
      ]).originalMessage,
    ).toBe('想在成都住两晚。\n\n请增加接机。');
  });
  it('单独粘贴独立站邮件时，区分邮件来源、补充来信和计调意见', () => {
    const first =
      'Hello, I’m Clara Stone from Australia. Write to clara@example.test.';
    const reply = 'Our flight leaves at 19:45.';
    expect(
      correspondence([
        '独立站邮件，请排期。\n\n' + first,
        '确认。酒店是备选。\n\n客户原话：' + reply,
      ]),
    ).toEqual({
      acquisitionSource: '独立站',
      contactChannel: 'Email',
      originalMessage: first + '\n\n' + reply,
    });
    expect(correspondence(['并非独立站邮件'])).toEqual({
      contactChannel: 'Email',
    });
  });
  it('多段英文原信保留空行，不把后面另起一段的计调安排带给客户', () => {
    const mail =
      "Hello, I'm Ada Lane.\n\nA friend and I need a room.\n\nEmail ada@example.test.";
    for (const tag of ['来自独立站邮件。\n\n', '客户原话：', '']) {
      expect(
        correspondence([tag + mail + '\n\n请加接送站']).originalMessage,
      ).toBe(mail);
    }
    expect(
      correspondence(['Hello, send a quote.\n\n计调信箱 staff@example.test'])
        .originalMessage,
    ).toBeUndefined();
  });
  it('保留航班起飞时间的含义，明确床型不再写待定', () => {
    const draft = { requirements: '7月12日18:35从昆明起飞送机。' };
    reconcile(draft, {}, '');
    expect(draft.requirements).toBe('7月12日送机，航班 18:35 从昆明起飞。');
    const manual = { requirements: '18:35起飞送机。' };
    reconcile(manual, {}, '', manual);
    expect(manual.requirements).toBe('18:35起飞送机。');
    const check = (text: string, source: string) => {
      const f = { requirements: text };
      reconcile(f, {}, source);
      return f.requirements;
    };
    expect(
      check('18:50送机。', 'Our flight on June 11 now leaves at 18:50.'),
    ).toBe('送机，航班 18:50 起飞。');
    expect(check('18:50送机。', '客人指定18:50送机。')).toBe('18:50送机。');
    expect(
      check('14:00 专车送机。航班 18:50 起飞。', 'We fly home at 18:50.'),
    ).toBe('14:00 专车送机。航班 18:50 起飞。');
    expect(check('5月14日18:45航班送机。', '14号回程航班改成18:45起飞。')).toBe(
      '5月14日送机，航班 18:45 起飞。',
    );
    expect(check('18:45专车送机。', '航班20:45起飞。')).toBe('18:45专车送机。');
    expect(check('回程航班16:10起飞，14:00送机。', '14:00送机。')).toBe(
      '回程航班16:10起飞，14:00送机。',
    );
  });
  it('区分用问句订含早房、询价与后续确认，保留按晚填写的早餐', () => {
    function checked(
      source: string,
      manual = false,
      breakfasts = [true, true],
    ) {
      const f = fields.parse({
        days: breakfasts.map((breakfast, i) => ({
          number: i + 1,
          hotels: [{ name: '客栈', breakfast }],
        })),
      });
      reconcile(f, {}, source, manual ? f : undefined);
      return f.days!.map((day) => day.hotels[0].breakfast);
    }
    const room =
      'Could we have one double room in four-star hotels with breakfast?';
    expect(checked(room)).toEqual([true, true]);
    expect(
      checked('Is breakfast included?\n第一晚含早，第二晚不含早。', false, [
        true,
        false,
      ]),
    ).toEqual([true, false]);
    expect(checked(room + '\n两晚都含早。')).toEqual([true, true]);
    expect(checked('第一晚含早。\n早餐待确认。')).toEqual([
      undefined,
      undefined,
    ]);
    expect(checked('Does this room come with breakfast?')).toEqual([
      undefined,
      undefined,
    ]);
    expect(checked('Is breakfast included?', true, [true, false])).toEqual([
      true,
      false,
    ]);
  });
  it('同一批补早餐后更新待定摘要，各晚不同或手写例外时请计调核对', () => {
    const originalMessage = '早餐还没确定；确认后再回复。';
    const before = fields.parse({
      requirements: '共两晚，早餐未定。',
      originalMessage,
      days: [1, 2].map((number) => ({ number, hotels: [{ name: '甲店' }] })),
    });
    for (const choice of [false, true]) {
      const current = structuredClone(before);
      current.days![0].hotels[0].breakfast = choice;
      reconcile(current, before, originalMessage, {
        days: current.days!.slice(0, 1),
      });
      expect(current.requirements).toBe(before.requirements);
      current.days![1].hotels[0].breakfast = choice;
      const checked = reconcile(current, before, originalMessage, {
        days: current.days,
      });
      expect(checked.issues).toEqual([]);
      expect(current.requirements).toBe(
        choice ? '共两晚，含早餐。' : '共两晚，不含早餐。',
      );
      expect(current.originalMessage).toBe(originalMessage);
      expect(checked.changes.join('')).toMatch(/需求摘要已同步更新/);
    }
    const mixed = structuredClone(before);
    mixed.days![0].hotels[0].breakfast = true;
    mixed.days![1].hotels[0].breakfast = false;
    expect(
      reconcile(mixed, before, originalMessage, {
        days: mixed.days,
      }).issues.join(''),
    ).toMatch(/需求摘要.*待定/);
    mixed.days![1].hotels[0].breakfast = true;
    expect(
      reconcile(mixed, before, originalMessage, mixed).issues.join(''),
    ).toMatch(/需求摘要.*待定/);
    expect(mixed.requirements).toBe(before.requirements);
    const generated = modelFields.parse({
      requirements: '三天；四星含早; 不购物。',
    });
    expect(generated.requirements).toBe('三天。四星含早。不购物。');
    expect(modelFields.parse({ requirements: 'A; B' }).requirements).toBe(
      'A; B',
    );
  });
  it('一间大床和一间双床不互译，保留间数、客人原文和人工填写的例外', () => {
    const source =
      'Could we have one double room in four-star hotels with breakfast?';
    const wrong = '全程一间双床房，含早餐。';
    const sameBed = (text: string, requested: string) => {
      const f = fields.parse({
        requirements: text,
        days: [{ number: 1, hotels: [{ name: '测试', room: '双床房' }] }],
      });
      reconcile(f, {}, requested);
      return f.requirements;
    };
    expect(sameBed('大床房 1 间。', 'One twin room.')).toBe('双床房 1 间。');
    expect(sameBed(wrong, 'One double bed, please.')).toBe(
      '全程一间大床房，含早餐。',
    );
    for (const mixed of [
      'A double room with two single beds.',
      'One double room and one twin room.',
      '第一晚一间大床房。',
      '不是大床房。',
      'one double room on the second night.',
    ])
      expect(sameBed(wrong, mixed)).toBe(wrong);
    expect(sameBed('不要双床房。', source)).toBe('不要双床房。');
    const initial = () =>
      fields.parse({
        originalMessage: source,
        requirements: wrong,
        days: [
          {
            number: 1,
            hotels: [{ name: '一号', room: '双床房 1 间', breakfast: true }],
          },
        ],
      });
    const f = initial();
    const check = reconcile(f, {}, source);
    expect(f.originalMessage).toBe(source);
    expect(f.requirements).toBe('全程一间大床房，含早餐。');
    expect(f.days![0].hotels[0]).toMatchObject({
      room: '大床房 1 间',
      breakfast: true,
    });
    expect(check.changes.join('')).toContain('大床房');
    const manual = initial();
    reconcile(manual, f, source, manual);
    expect(manual).toEqual(initial());
    const multiple = initial();
    multiple.days![0].hotels.push({ name: '二号', room: '家庭房' });
    reconcile(multiple, {}, source);
    expect(multiple.requirements).toBe(wrong);
    expect(multiple.days![0].hotels[0].room).toBe('双床房 1 间');
  });
  it('单一床型只补首份预览的空值，不替换逐晚安排和手填的内容', () => {
    const filled = (source: string) => {
      const f = fields.parse({
        days: [
          { number: 1, hotels: [{ name: '一号', room: '双人房' }] },
          { number: 2, hotels: [{ name: '二号', room: '双床房 1 间' }] },
        ],
      });
      reconcile(f, {}, source);
      return f.days!.map((d) => d.hotels[0].room);
    };
    expect(
      filled(
        '当晚不住宿。全程不进购物店。One twin room. No shopping. 返程改为18:50起飞。',
      ),
    ).toEqual(['双床房', '双床房 1 间']);
    expect(filled('A double room.')).toEqual(['大床房', '双床房 1 间']);
    expect(filled('Twin rooms or double rooms')).toEqual([
      '双人房',
      '双床房 1 间',
    ]);
    expect(filled('第一晚双床房')).toEqual(['双人房', '双床房 1 间']);
    expect(filled('Avoid double rooms.')).toEqual(['双人房', '双床房 1 间']);
    expect(filled('最后一晚住双床房')).toEqual(['双人房', '双床房 1 间']);
    expect(filled('不要大床房')).toEqual(['双人房', '双床房 1 间']);
  });
  it('同城接送的缺失城市不导致整个行程丢失，跨城信息不足时保留空字段待核对', () => {
    const f = modelFields.parse({
      days: [
        {
          number: 1,
          end: '昆明',
          transport: [
            { name: '接机', to: '昆明', pickup: true, mode: 'other' },
          ],
        },
        {
          number: 2,
          depart: '昆明',
          end: '大理',
          transport: [
            { name: '高铁', from: '昆明', to: '大理', mode: 'hsr' },
            { name: '接站', to: '大理', mode: 'other' },
          ],
        },
        {
          number: 3,
          depart: '大理',
          end: '昆明',
          transport: [{ name: '跨城', from: '大理', mode: 'other' }],
        },
        {
          number: 4,
          depart: '昆明',
          noStay: true,
          transport: [
            { name: '送机', from: '昆明', dropoff: true, mode: 'other' },
          ],
        },
      ],
    });
    reconcile(f, {}, '市内用专车');
    expect(f.days).toHaveLength(4);
    expect(f.days![0].depart).toBe('昆明');
    expect(f.days![0].transport[0]).toMatchObject({
      from: '昆明',
      to: '昆明',
      mode: 'private_vehicle',
    });
    expect(f.days![1].transport[1]).toMatchObject({
      from: '大理',
      to: '大理',
      mode: 'private_vehicle',
    });
    expect(f.days![2].transport[0].to).toBe('');
    expect(f.days![3].end).toBe('昆明');
    expect(f.days![3].transport[0].to).toBe('昆明');
  });
  it('保留独立车时和十二小时制的时段，手填摘要不被替换', () => {
    const f = fields.parse({
      requirements: '下午 5:20 起飞，专车送机。',
      days: [{ number: 1, internal: '17:20 起飞，14:00 专车送机。' }],
    });
    reconcile(f, {}, '航班');
    expect(f.requirements).toBe('专车送机，航班 下午 5:20 起飞。');
    expect(f.days![0].internal).toBe('17:20 起飞，14:00 专车送机。');
    const typed = { requirements: '18:45送机。' };
    reconcile(typed, {}, '18:45起飞', typed);
    expect(typed.requirements).toBe('18:45送机。');
  });
  it('未说明时间用途时要求计调核对，已写明送机时间和起飞时间时不重复问', () => {
    expect(
      reconcile({ requirements: '18:30航班送机' }, {}, '18:30 航班').issues,
    ).toEqual([
      '摘要中的「18:30航班送机」是起飞时间还是送机时间？请在摘要里写明。',
    ]);
    expect(
      reconcile(
        { requirements: '15:30送机，航班 18:30 起飞' },
        {},
        '15:30送机，航班 18:30 起飞',
      ).issues,
    ).toEqual([]);
  });
  it('酒店待选与逐晚空名称只提一次，独立问题保留', () => {
    const f = fields.parse({
      unresolved: [
        '两晚酒店具体名称待计调选择',
        '第一晚酒店是否含早餐？',
        '客人要求的酒店名称有冲突',
      ],
      days: [{ number: 1, overnight: '丽江', hotels: [{ tier: 'B' }] }],
    });
    reconcile(f, {}, '');
    expect(f.unresolved).toEqual([
      '第一晚酒店是否含早餐？',
      '客人要求的酒店名称有冲突',
    ]);
    const other = fields.parse({
      unresolved: ['酒店名称待选'],
      days: [{ number: 1, hotels: [] }],
    });
    reconcile(other, {}, '');
    expect(other.unresolved).toEqual(['酒店名称待选']);
  });
  it('只在两晚同城、服务连续且景点都明确属于该城时补出发地和专车', () => {
    const city = { id: 'a', nameZh: '大理', status: 'enabled' };
    const place = { cityId: 'a', nameZh: '喜洲', status: 'enabled' };
    const cfg = {
      cities: [city],
      attractions: [place],
      hotels: [],
    } as unknown as NonNullable<Parameters<typeof reconcile>[5]>;
    const night = {
      end: '大理',
      overnight: '大理',
      hotels: [{ name: '云舍' }],
    };
    const make = () =>
      fields.parse({
        days: [
          { number: 2, depart: '昆明', ...night },
          { number: 3, visits: [{ name: '喜洲' }], ...night },
        ],
      });
    const first = make();
    const r = reconcile(first, {}, '市内用专车', undefined, [], cfg);
    expect(r.changes.join('')).toMatch(/两晚.*大理.*出发城市/);
    expect(first.days![1]).toMatchObject({
      depart: '大理',
      transport: [{ name: '市内专车', order: 0 }],
    });
    const car = formDay.parse({
      number: 3,
      transport: [{ name: '专车', order: 3, mode: 'private_vehicle' }],
    }).transport[0];
    const present = make();
    present.days![1].transport = [car];
    present.days![1].visits[0].order = 1;
    reconcile(present, {}, '三天都是专车和英文导游', undefined, [], cfg);
    expect(present.days![1]).toMatchObject({
      depart: '大理',
      transport: [{ from: '大理', to: '大理', order: 0 }],
    });
    const later = make();
    later.days![1].transport = [{ ...car, order: 3 }];
    later.days![1].internal = '上午步行，下午用车';
    reconcile(later, {}, '下午用车', undefined, [], cfg);
    expect(later.days![1].transport[0].order).toBe(3);
    for (const leg of [
      { ...car, from: '昆明' },
      { ...car, to: '丽江' },
      { ...car, mode: 'hsr' as const },
      { ...car, name: '下午单独接人' },
    ]) {
      const ambiguous = make();
      ambiguous.days![1].transport = [leg];
      reconcile(ambiguous, {}, '所有日期安排专车', undefined, [], cfg);
      expect(ambiguous.days![1].depart).toBe('');
    }
    const gap = ['2027-05-07', '2027-05-08', '2027-05-11'];
    for (const reason of [
      '自选空档',
      '原询盘空档',
      '换城市',
      '不在本市',
      '手填',
      '中途一站',
      '已核对',
      '不住店',
    ]) {
      const other = make(),
        [prior, day] = other.days!;
      if (reason === '自选空档') other.serviceDates = gap;
      if (reason === '换城市') prior.overnight = '昆明';
      if (reason === '不在本市') day.visits[0].name = '翠湖';
      if (reason === '中途一站') day.via = ['丽江'];
      if (reason === '不住店') prior.hotels = [];
      reconcile(
        other,
        reason === '已核对' ? structuredClone(other) : {},
        '市内用专车',
        reason === '手填' ? other : undefined,
        [],
        cfg,
        reason === '原询盘空档' ? gap : undefined,
      );
      expect(day.depart).toBe('');
      expect(day.transport).toEqual([]);
    }
  });
  it('市内全程专车仅补明确的同城游览，不覆盖手填、例外和跨城', () => {
    const day = {
      number: 1,
      depart: '成都',
      end: '成都',
      visits: [{ name: '人民公园' }],
    };
    const requested = () =>
      fields.parse({
        days: [day, { ...day, number: 2, end: '重庆', via: ['成都', '重庆'] }],
      });
    const f = requested();
    reconcile(f, {}, '市内用专车');
    expect(f.days![0].transport).toMatchObject([
      { from: '成都', to: '成都', mode: 'private_vehicle', fee: 'UNKNOWN' },
    ]);
    expect(f.days![1]).toMatchObject({ via: [], transport: [] });
    for (const source of [
      '第一天市内用专车',
      '不用市内专车',
      '全程专车，成都步行游览',
      '如果全程专车会多少钱？',
      '去重庆坐高铁',
    ]) {
      const other = requested();
      reconcile(other, {}, source);
      expect(other.days![0].transport).toEqual([]);
    }
    const edited = requested();
    reconcile(edited, {}, '市内用专车', edited);
    expect(edited.days![0].transport).toEqual([]);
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
    expect(newer.title).toBe('昆明大理六日游');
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
  it('恢复住宿后撤销原来的不住店确认，取消住宿时又能清空酒店和过夜城市', () => {
    const old = fields.parse({
      days: [{ number: 2, noStay: true, confirmedNoStay: true, guide: '英语' }],
    });
    const result = extractionFields(old).parse({
      days: [{ number: 2, overnight: '大理', hotels: [{ name: '乙' }] }],
    });
    expect(result.days![0].noStay).toBeUndefined();
    expect(result.days![0].confirmedNoStay).toBeUndefined();
    const back = extractionFields(result).parse({
      days: [{ number: 2, noStay: true }],
    });
    expect(back.days![0]).toMatchObject({
      overnight: '',
      hotels: [],
      noStay: true,
      guide: '英语',
    });
    expect(back.days![0].confirmedNoStay).toBeUndefined();
  });
  it('酒店名空白时只采用来信和当晚备注共同指定的唯一备选酒店', () => {
    const option = {
      nameZh: '昆明湖畔酒店',
      nameEn: 'Lake Hotel',
      status: 'enabled' as const,
    };
    const other = { ...option, nameZh: '昆明中心酒店' };
    const note = '昆明湖畔酒店备选';
    const source = '昆明湖畔酒店、大理云舍酒店做备选。离境当晚不住宿。';
    const from = (text: string, internal = note) =>
      statedHotel(text, '昆明', '', [option, other], internal);
    expect(from(source)).toBe('昆明湖畔酒店');
    expect(from(source, '')).toBeUndefined();
    expect(from(source, '昆明中心酒店备选')).toBeUndefined();
    expect(from(source + '也考虑昆明中心酒店')).toBeUndefined();
    expect(from('大理云舍酒店做备选')).toBeUndefined();
    expect(from(source + '取消昆明湖畔酒店')).toBeUndefined();
    expect(from(source + '酒店自订')).toBeUndefined();
  });
  it('明确逐段列出每个景点的用车才合并泛称的市内专车', () => {
    const leg = { from: '大理', to: '大理', mode: 'private_vehicle' };
    const original = formDay.parse({
      number: 4,
      depart: '大理',
      end: '大理',
      visits: [{ name: '洱海' }, { name: '喜洲' }],
      transport: ['市内专车', '专车去洱海', '专车前往喜洲'].map((name) => ({
        ...leg,
        name,
      })),
    });
    const day = structuredClone(original);
    expect(
      reconcile({ days: [day] }, {}, '全程市内用专车').changes.join(''),
    ).toMatch(/逐段列出/);
    expect(day.transport.map((i) => i.name)).toEqual([
      '专车去洱海',
      '专车前往喜洲',
    ]);
    original.transport.pop();
    expect(
      reconcile({ days: [original] }, {}, '全程市内用专车').changes.join(''),
    ).toMatch(/是否重复/);
    expect(original.transport.length).toBe(2);
  });
  it('只接受模型的固定输出格式标记，不能让它进入日期、草稿或手填字段', () => {
    const correct = {
      type: 'json_object',
      requirements: '第五晚住昆明',
      days: [{ number: 5, overnight: '昆明' }],
    };
    const output = modelFields.parse(correct);
    expect(output).not.toHaveProperty('type');
    expect(output.days?.[0]).toMatchObject({ number: 5, overnight: '昆明' });
    expect(modelFields.safeParse({ ...correct, type: 'other' }).success).toBe(
      false,
    );
    expect(fields.safeParse(correct).success).toBe(false);
  });
  it('区分离境前一晚与离境日，不能将另一晚或邻近日序的条件算到当天', () => {
    expect(summarySaysNoStay('7月11日昆明不住宿。', '2027-07-11', 5)).toBe(
      true,
    );
    expect(
      summarySaysNoStay(
        '7月11日回昆明，7月12日离境后不住宿。',
        '2027-07-11',
        5,
      ),
    ).toBe(false);
    expect(summarySaysNoStay('D15 当晚不住宿。', null, 1)).toBe(false);
    expect(summarySaysNoStay('11月11日不住宿。', '2027-01-11', 1)).toBe(false);
    expect(summarySaysNoStay('第5晚不住宿。', null, 5)).toBe(true);
  });
  it('不允许模型设置联系人、客户原话、资源关联或档次确认', () => {
    for (const input of [
      { customerName: '李女士' },
      { days: [{ number: 2, noStay: true, confirmedNoStay: true }] },
      { originalMessage: '我推荐的安排' },
      { contactInfo: 'test@example.test' },
      { days: [{ number: 1, hotels: [{ name: '酒店', confirmedFor: 'A' }] }] },
      {
        days: [
          {
            number: 1,
            visits: [
              { name: '景点', refId: 'e1369682-a6ae-45e7-840a-11484db8fa34' },
            ],
          },
        ],
      },
    ]) {
      expect(modelFields.safeParse(input).success).toBe(false);
    }
  });
  it('对照客人明确要求的酒店星级，没提过的早餐不填成不含早', () => {
    const f = fields.parse({
      days: [
        { number: 1, hotels: [{ name: '湖畔', tier: 'C', breakfast: false }] },
        { number: 2, overnight: '昆明', internal: '17:30 起飞，当晚不住宿' },
      ],
    });
    const reviewed = reconcile(f, {}, 'A 4-star twin room.');
    expect(reviewed.tier).toBe('B');
    expect(f.days![0].hotels).toEqual([
      { name: '湖畔', tier: 'B', room: '双床房' },
    ]);
    expect(f.days![1]).toMatchObject({ noStay: true, overnight: '' });
    const edited = fields.parse({
      days: [
        {
          number: 1,
          hotels: [
            { name: '湖畔', tier: 'C', breakfast: false, confirmedFor: 'B' },
          ],
        },
      ],
    });
    reconcile(edited, f, '四星', edited);
    expect(edited.days![0].hotels[0]).toMatchObject({
      tier: 'C',
      breakfast: false,
      confirmedFor: 'B',
    });
  });
  it.each([
    '第一晚四星，最后一晚五星',
    '不要四星',
    'three or four stars',
    'no four-star hotels',
    'a four-star hotel for our last night',
    '四星以上',
    'D3 住四星酒店',
    '三或四星',
    'at least 4 stars',
    '4.5-star',
    '3–4-star hotels',
    'not 4-star hotels',
    '三到四星',
  ])('有例外或不确定时不批量套用星级 %s', (source) => {
    expect(requestedTier(source)).toBeUndefined();
  });
  it('明确的英文星级按同一张表核对，早餐问句和待定不能写成不含早', () => {
    expect(requestedTier('Two guests in a four-star hotel.')).toBe('B');
    for (const source of [
      '早餐待定',
      '早餐还没确定',
      '含早吗',
      '是否含早',
      'Is breakfast included?',
      'Breakfast TBD.',
    ]) {
      const f = fields.parse({
        days: [{ number: 1, hotels: [{ name: '湖畔', breakfast: false }] }],
      });
      reconcile(f, {}, source);
      expect(f.days![0].hotels[0].breakfast).toBeUndefined();
    }
  });
  it('替换酒店更新摘要，遇到一对多则保留提示直到摘要改正', () => {
    const requirements = '两晚住南门酒店';
    const nights = (names: string[]) =>
      fields.parse({
        originalMessage: '住南门酒店可以吗？',
        requirements,
        days: names.map((name, i) => ({
          number: i + 1,
          hotels: [{ name, tier: 'B' }],
        })),
      });
    const old = nights(['南门酒店', '南门酒店']);
    const next = nights(['北门酒店', '北门酒店']);
    const done = reconcile(next, old, '四星');
    expect(next.requirements).toBe('两晚住北门酒店');
    expect(next.originalMessage).toBe('住南门酒店可以吗？');
    expect(done.changes.join(' ')).toContain('第 1、2 天');
    const split = nights(['北门酒店', '西门酒店']);
    const review = reconcile(split, old, '');
    expect(review.issues).toHaveLength(1);
    expect(
      reconcile(split, split, '', {}, review.hotelConflicts).issues,
    ).toHaveLength(1);
    split.requirements = '第一晚北门酒店，第二晚西门酒店';
    expect(
      reconcile(split, split, '', {}, review.hotelConflicts).issues,
    ).toEqual([]);
  });
  it.each([
    ['昆明', '大理'],
    ['大理', '昆明'],
  ])('先游出发地，再从%s乘车到%s，接站后游目的地', (from, to) => {
    const day = formDay.parse({
      number: 1,
      visits: [{ name: '目的地景点' }, { name: '出发地景点' }],
      transport: [
        { name: '高铁', mode: 'hsr', from, to },
        { name: '专车接站', mode: 'private_vehicle', from: to, to },
      ],
    });
    const result = arrangeEvents(
      day,
      from,
      [
        { id: 'B', city: to },
        { id: 'A', city: from },
      ],
      [
        { id: 'train', fromCityId: from, toCityId: to },
        { id: 'pickup', fromCityId: to, toCityId: to },
      ],
    );
    expect(result).toEqual({
      ids: ['A', 'train', 'pickup', 'B'],
      conflict: false,
    });
    expect(day.transport.map((t) => t.order)).toEqual([2, 3]);
    expect(day.visits.map((v) => v.order)).toEqual([4, 1]);
  });
  it('保留真实冲突，未知车次和时刻仅作提醒', () => {
    const f = fields.parse({
      unresolved: [
        '4月16日昆明至大理高铁车次及出发/到达时间未提供',
        '车次未提供，出发日期冲突',
        '出发地未提供',
        '两段车次时间不一致',
      ],
    });
    const review = reconcile(f, {}, '');
    expect(f.unresolved).toEqual([
      '车次未提供，出发日期冲突',
      '出发地未提供',
      '两段车次时间不一致',
    ]);
    expect(review.changes[0]).toContain('保存草稿后补充');
  });
  it('接送日期明确且来信和摘要的时间相符时填当天备注，出现多个候选则不猜', () => {
    const draft = () =>
      fields.parse({
        plannedDays: 2,
        requirements: '14:20 抵达，17:30 起飞',
        days: [
          {
            number: 1,
            transport: [{ name: '接机', mode: 'other', pickup: true }],
          },
          {
            number: 2,
            transport: [{ name: '送机', mode: 'other', dropoff: true }],
          },
        ],
      });
    const f = draft();
    reconcile(f, {}, '14:20 arrival, now 17:30。全程配英语导游。');
    expect(f.days!.map((d) => [d.internal, d.guide])).toEqual([
      ['14:20 抵达', '英语'],
      ['17:30 起飞', '英语'],
    ]);
    const ambiguous = draft();
    ambiguous.requirements += '或 19:30 起飞';
    reconcile(
      ambiguous,
      {},
      '15:20 到，17:30 或 19:30。全程配英语导游，第二天不需要导游。',
    );
    expect(ambiguous.days!.map((d) => [d.internal, d.guide])).toEqual([
      ['', ''],
      ['', ''],
    ]);
  });
  it('按已匹配的城市修正错误编号，补上出发城市专车，保留接站和二等座', () => {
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
    expect(orderTransferDay(d, 'a', 'b', ['a', 'b'], true)).toContain(
      '成都的市内专车',
    );
    const events = () =>
      [...d.visits, ...d.transport]
        .sort((a, b) => a.order! - b.order!)
        .map((v) => v.name);
    expect(events()).toEqual([
      '市内专车',
      '人民公园',
      '高铁二等座',
      '接站',
      '洪崖洞',
    ]);
    expect(orderTransferDay(d, 'a', 'b', ['a', 'b'], true)).toBeUndefined();
    expect(events()).toHaveLength(5);
    expect(d.transport[2]).toMatchObject({
      mode: 'private_vehicle',
      from: '成都',
      to: '成都',
      fee: 'UNKNOWN',
    });
  });
  it('同一趟往返、未绑定景点、有途经地和手工修改不擅自改序', () => {
    const leg = { name: '高铁', from: '甲', to: '乙', mode: 'hsr', order: 1 };
    const d = formDay.parse({
      number: 1,
      depart: '甲',
      end: '乙',
      visits: [{ name: '公园', order: 2 }],
      transport: [leg],
    });
    for (const [day, city] of [
      [d, undefined],
      [{ ...d, via: ['丙'] }, 'a'],
      [
        {
          ...d,
          transport: [
            ...d.transport,
            { ...d.transport[0], from: '乙', to: '甲' },
          ],
        },
        'a',
      ],
    ] satisfies [typeof d, string | undefined][]) {
      const copy = structuredClone(day);
      expect(orderTransferDay(day, 'a', 'b', [city], true)).toBeUndefined();
      expect(day).toEqual(copy);
    }
    const f = { days: [d] };
    expect(reconcile(f, {}, '市内专车', f).modelDays.has(1)).toBe(false);
    expect(reconcile(f, f, '市内专车').modelDays.has(1)).toBe(false);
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
