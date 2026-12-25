import { extractPart } from './extraction';

describe('知识提取', () => {
  const source = '何时观赏？往年11月见黄叶。峰值周未核。';
  const answer = {
    kind: 'knowledge',
    title: '黄叶观赏期',
    body: '往年11月见黄叶。',
    conditions: '限往年观察',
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
          claims: ['往年11月见黄叶', '12月见黄叶'],
        },
      ]),
    ).toEqual([
      {
        kind: 'knowledge',
        title: answer.title,
        body: answer.body,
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
        claims: ['往年11月见黄叶', '峰值周未核。'],
      },
    ]);
    expect(items?.map((item) => item.body)).toEqual([answer.body]);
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
            evidence: '独克宗古城到寺院约30分钟',
            conditions: '按不同起终点区分',
          },
        ],
        body,
      ),
    ).toEqual([
      expect.objectContaining({
        kind: 'knowledge',
        body,
        conditions: '按不同起终点区分',
      }),
    ]);
  });
  it('冲突必须是本段两个独立原文片段，不能重复、嵌套或引用疑问句', () => {
    for (const claims of [
      ['往年11月见黄叶', '往年 11 月见黄叶'],
      ['往年11月见黄叶', '11月见黄叶'],
      ['何时观赏？', '往年11月见黄叶'],
    ])
      expect(run([{ kind: 'conflict', title: '黄叶', claims }])).toEqual([]);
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
