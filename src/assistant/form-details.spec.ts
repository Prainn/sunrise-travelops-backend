import { mask, maskedSource } from './shared';
import { modelDraft, modelFields, readForm } from './form-extraction';
import { fields, merge, mergeManualDays, type Fields } from './form-preview';

function sample() {
  return fields.parse({
    days: [
      {
        number: 2,
        depart: '甲',
        end: '乙',
        guide: '英语',
        overnight: '乙',
        transport: [
          {
            name: '车',
            order: 1,
            mode: 'private_vehicle',
            from: '甲',
            to: '甲',
            pickup: true,
            fee: 'INCLUDED',
          },
          {
            name: '列车',
            order: 2,
            mode: 'hsr',
            from: '甲',
            to: '乙',
            fee: 'SELF_PAY',
          },
          {
            name: '车',
            order: 3,
            mode: 'private_vehicle',
            from: '乙',
            to: '乙',
            dropoff: true,
            fee: 'EXCLUDED',
          },
        ],
        visits: [
          {
            name: '古城',
            order: 4,
            manual: true,
            show: true,
            description: '北门集合',
            fee: 'SELF_PAY',
          },
        ],
        services: [
          { name: '寄存', show: true, fee: 'EXCLUDED', description: '下午' },
        ],
        meals: [{ name: '甲餐厅', slot: 'lunch', fee: 'INCLUDED' }],
        hotels: [
          {
            name: '甲酒店',
            refId: 'f234a238-3b5f-42e5-8a02-41f2b898ad87',
            room: '一间',
            breakfast: true,
            tier: 'A',
          },
        ],
      },
    ],
  });
}

function update(day: object, before: Fields = sample()) {
  const text = '还要改吗？\n还要改吗？';
  const result = readForm(
    modelFields.parse({ days: [{ number: 2, ...day }], text }),
    [],
    before,
  );
  expect(result.questions).toEqual([text]);
  return { day: result.values.days![0], changes: result.changes };
}

describe('更正行程明细', () => {
  it('只改费用时保留城市、交通方式、接送机和未提到的其他段', () => {
    const before = sample();
    const { day } = update(
      {
        transport: [
          { name: '车', order: 3, fee: 'UNKNOWN' },
          { name: '列车', fee: 'OPTIONAL' },
        ],
      },
      before,
    );
    const legs = before.days![0].transport;
    expect(day.transport).toEqual([
      legs[0],
      { ...legs[1], fee: 'OPTIONAL' },
      { ...legs[2], fee: 'UNKNOWN' },
    ]);
    expect(modelDraft({ days: [day] }).days![0].transport[2]).toMatchObject({
      fromCity: '乙',
      toCity: '乙',
      mode: 'private_vehicle',
      dropoff: true,
      fee: 'UNKNOWN',
    });
    expect(before).toEqual(sample());
  });
  it('仅返回可定位的城市对时不会重置已有的名称、方式和标记', () => {
    const { day } = update({
      transport: [
        { fromCity: '乙', toCity: '乙' },
        { fromCity: '甲', toCity: '甲' },
      ],
    });
    expect(day).toEqual(sample().days![0]);
  });
  it('显式取消、清空或选其他均生效，空白或格式错误的字段不覆盖旧值', () => {
    const { day, changes } = update({
      transport: [
        {
          order: 1,
          pickup: false,
          mode: 'other',
          toCity: '',
          fromCity: null,
          fee: 'bad',
        },
        { order: 3, mode: 42, dropoff: 'x' },
      ],
      services: [],
      meals: [],
      hotels: [],
      guide: '  ',
    });
    const legs = sample().days![0].transport;
    expect(day.transport).toEqual([
      { ...legs[0], pickup: false, mode: 'other' },
      legs[1],
      legs[2],
    ]);
    expect(day).toMatchObject({
      services: [],
      meals: [],
      hotels: [],
      guide: '英语',
    });
    expect(changes).toHaveLength(3);
    expect(changes[0]).toContain('费用状态');
  });
  it('同名且不能唯一定位，提醒计调核对，保留原记录', () => {
    for (const transport of [
      [{ name: '车', fee: 'OPTIONAL' }],
      [{ fee: 'OPTIONAL' }],
      [
        { order: 1, fee: 'UNKNOWN' },
        { order: 1, fee: 'EXCLUDED' },
      ],
    ]) {
      const { day, changes } = update({ transport });
      expect(day).toEqual(sample().days![0]);
      expect(changes[0]).toContain('D2 交通第 1 项');
    }
  });
  it('同一天分几段返回时按字段合并。已有餐厅可只改费用，新餐厅缺餐次时不猜测', () => {
    const form = readForm(
      modelFields.parse({
        days: [
          {
            number: 2,
            guide: '德语',
            meals: [{ name: '甲餐厅', fee: 'EXCLUDED' }],
          },
          { number: 2, transport: [{ name: '列车', fee: 'UNKNOWN' }] },
          { number: 2, internal: '核对车次', meals: [{ name: '新餐厅' }] },
        ],
      }),
      [],
      sample(),
    );
    expect(form.values.days).toHaveLength(1);
    const [day] = form.values.days!;
    expect(day.guide).toBe('德语');
    expect(day.internal).toBe('核对车次');
    expect(day.meals).toEqual([
      { name: '甲餐厅', slot: 'lunch', fee: 'EXCLUDED' },
    ]);
    expect(day.transport[1]).toMatchObject({ fee: 'UNKNOWN', mode: 'hsr' });
    expect(form.changes[0]).toContain('餐饮');
  });
  it('新明细才使用默认值，不把同一顺序的旧车费用和接机标记带给航班', () => {
    const { day } = update({
      transport: [{ name: '航班', order: 1, mode: 'flight' }],
      visits: [{ name: '公园' }],
    });
    expect(day.transport[3]).toMatchObject({
      name: '航班',
      mode: 'flight',
      pickup: false,
      fee: 'UNKNOWN',
      from: '',
      to: '',
    });
    expect(day.visits[1]).toMatchObject({
      name: '公园',
      manual: false,
      fee: 'UNKNOWN',
      show: false,
      description: '',
    });
  });
  it('保留手填景点、展示设置、餐厅和房型，酒店更换不沿用资源编号', () => {
    const { day } = update({
      visits: [{ order: 4, fee: 'UNKNOWN' }],
      services: [{ name: '寄存', show: false }],
      meals: [{ slot: 'lunch', fee: 'SELF_PAY' }],
      hotels: [{ name: '乙酒店' }],
    });
    const original = sample().days![0];
    expect(day.visits).toEqual([{ ...original.visits[0], fee: 'UNKNOWN' }]);
    expect(day.services).toEqual([{ ...original.services[0], show: false }]);
    expect(day.meals).toEqual([{ ...original.meals[0], fee: 'SELF_PAY' }]);
    expect(day.hotels).toEqual([
      { name: '乙酒店', tier: 'A', room: '一间', breakfast: true },
    ]);
  });
  it('同轮手改优先，不撤销同一条明细的其他更新', () => {
    const before = sample(),
      typed = sample();
    const manual = typed.days![0];
    manual.transport[0].from = '丙';
    manual.visits[0].description = '东门';
    const { day } = update(
      {
        transport: [
          { order: 1, fromCity: '丁', fee: 'UNKNOWN' },
          { name: '列车', toCity: '己' },
        ],
        visits: [{ name: '古城', show: false, description: '西门' }],
      },
      typed,
    );
    const next = merge(before, { days: [day] });
    const final = mergeManualDays(before, next, typed).days![0];
    expect(final.transport[0]).toMatchObject({
      from: '丙',
      fee: 'UNKNOWN',
      pickup: true,
    });
    expect(final.transport[1].to).toBe('己');
    expect(final.visits[0]).toMatchObject({
      show: false,
      description: '东门',
      manual: true,
    });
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
