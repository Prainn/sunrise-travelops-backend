import { extractPart } from './extraction';

describe('知识提取', () => {
  const source = '何时观赏？往年11月见黄叶。峰值周未核。';
  const answer = {
    kind: 'knowledge',
    title: '黄叶观赏期',
    conditions: '往年',
    evidence: '往年11月见黄叶',
  };
  const run = (items: unknown[], body = source) =>
    extractPart({ rows: [{ i: 0, items }] }, 0, body);
  it('原文问题和适用条件不单列，拒绝以问句、无依据的结论或伪冲突补全', () => {
    expect(
      run([
        answer,
        { ...answer, title: '峰值是哪周？' },
        { ...answer, evidence: '12月最佳' },
        {
          kind: 'conflict',
          title: '峰值',
          values: ['11', '12'],
          claims: ['往年11月见黄叶', '12月见黄叶'],
        },
      ]),
    ).toEqual([
      {
        kind: 'knowledge',
        title: answer.title,
        body: answer.evidence,
        evidence: answer.evidence,
        category: '',
        conditions: answer.conditions,
      },
    ]);
  });
  it('缺答案不能变成知识或第二种事实，同段已答内容仍可保留', () => {
    const items = run([
      answer,
      { ...answer, body: '待核实', evidence: '峰值周未核' },
      {
        kind: 'conflict',
        title: '黄叶时间',
        values: ['11', '未核'],
        claims: ['往年11月见黄叶', '峰值周未核。'],
      },
    ]);
    expect(items?.map((item) => item.body)).toEqual([answer.evidence]);
  });
  it('两个路线样本保留各自条件，不衍生追问', () => {
    const body = '独克宗古城到寺院约30分钟，旧样本到售票处约32分钟。';
    expect(
      run(
        [
          {
            ...answer,
            title: '公交用时',
            body,
            evidence: body,
            conditions: '旧样本',
          },
        ],
        body,
      ),
    ).toEqual([
      expect.objectContaining({
        kind: 'knowledge',
        body,
        conditions: '旧样本',
      }),
    ]);
  });
  it('冲突必须是本段两个独立原文片段，不能重复、嵌套或引用疑问句', () => {
    for (const claims of [
      ['往年11月见黄叶', '往年 11 月见黄叶'],
      ['往年11月见黄叶', '11月见黄叶'],
      ['何时观赏？', '往年11月见黄叶'],
    ])
      expect(
        run([
          { kind: 'conflict', title: '黄叶', claims, values: ['黄叶', '11月'] },
        ]),
      ).toEqual([]);
  });
  it('只保存逐字依据，不能把15元改成30元或截掉条件和否定', () => {
    const evidence = '成人单程票价为15元';
    const item = {
      kind: 'knowledge',
      title: '成人票价',
      body: '成人单程票价为30元',
      evidence,
    };
    expect(run([item], evidence + '。')).toEqual([
      expect.objectContaining({ body: evidence, evidence }),
    ]);
    for (const text of [
      '周一' + evidence,
      '不适用' + evidence,
      evidence + '起',
      evidence + '？',
      evidence + ' ?',
    ])
      expect(run([item], text)).toEqual([]);
    expect(run([{ ...item, conditions: '儿童' }], evidence)).toEqual([]);
  });
  it('相同对象和条件下仅有取值不同才能列冲突', () => {
    const conflict = (claims: string[], s = claims.join('，')) =>
      run(
        [{ kind: 'conflict', title: '票价', claims, values: ['15', '30'] }],
        s,
      );
    const same = ['成人票价15元', '成人票价30元'];
    expect(conflict(same)?.[0]?.body).toBe(same.join('\n'));
    expect(conflict(same, '成人票价15元，成人票价30元？')).toEqual([]);
    for (const claims of [
      ['周一票价15元', '周二票价30元'],
      ['成人票价15元', '儿童票价30元'],
      ['A至B票价15元', 'B至A票价30元'],
      ['票价15元', '票价30美元'],
    ])
      expect(conflict(claims)).toEqual([]);
    expect(conflict(same, '周一成人票价15元，周二成人票价30元。')).toEqual([]);
    expect(conflict(same, '周一，成人票价15元。周二，成人票价30元。')).toEqual(
      [],
    );
    expect(
      run(
        [{ ...answer, evidence: '成人票价15', conditions: '' }],
        '成人票价15.50元。',
      ),
    ).toEqual([]);
    expect(
      run([{ ...answer, conditions: '周二' }], source + '周二开放。'),
    ).toEqual([]);
  });
  it('显式空结果跳过，模型失败、漏行、重复编号及非法格式可重试', () => {
    expect(run([])).toEqual([]);
    expect(extractPart(null, 0, source)).toBeNull();
    const row = { i: 0, items: [answer] };
    expect(extractPart({ rows: [row, row] }, 0, source)).toBeNull();
    expect(extractPart({ rows: [row] }, 1, source)).toBeNull();
    for (const kind of ['resource', 'archive', 'question'])
      expect(run([{ ...answer, kind }])).toBeNull();
  });
});
