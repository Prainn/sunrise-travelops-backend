import { extractPart, extractionInput, extractionWarning } from './extraction';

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
  it('同一业务场景整段入候选，忽略模型改写，保留例外和单位', () => {
    const whole = {
      kind: 'whole',
      title: '联游示例',
      category: '行程',
      body: '承诺当天完成',
    };
    const body = '包车全天约12小时10分，含转场。带低龄儿童宜选一处。';
    expect(run([whole], body)).toEqual([
      expect.objectContaining({
        kind: 'knowledge',
        body,
        evidence: body,
        category: '行程',
      }),
    ]);
    expect(
      run([whole], '联系人：王先生，时间按现场为准。')?.[0].body,
    ).not.toContain('王先生');
    expect(run([whole, answer], body)).toBeNull();
    for (const s of [
      source,
      '接驳待核实。票价20元。',
      '【问题】集合地点 【回答】待确认',
      '答案待补',
    ]) {
      expect(run([whole], s)).toBeNull();
    }
  });
  it('原始问答只取完整答复，表格的题干不进入正文', () => {
    const evidence = '大约12公里，徒步3-5小时';
    const item = { kind: 'knowledge', title: '玉带云游路感通到中和', evidence };
    expect(run([item], '【问题】走多久 【解答】' + evidence)?.[0].body).toBe(
      evidence,
    );
    expect(
      run(
        [{ ...item, evidence: '走多久 【解答】' + evidence }],
        '【问题】走多久 【解答】' + evidence,
      ),
    ).toEqual([]);
  });
  it('Excel 用单元格边界核对解答，不能把问题、坐标和解答整行存入', () => {
    const row =
      'A18 17 | B18 步道 | C18 感通到中和多少公里 | D18 大约12公里，徒步3-5小时';
    const evidence = '大约12公里，徒步3-5小时';
    expect(
      run([{ kind: 'knowledge', title: '感通到中和徒步', evidence }], row)?.[0]
        .body,
    ).toBe(evidence);
    expect(
      run([{ kind: 'whole', title: '步道', category: '交通' }], row),
    ).toBeNull();
  });
  it('用原文答复起点保留末尾限制，不允许从题干、句中或重复引文起摘', () => {
    const body = '含停留和司机休息，但夜间不发车。该方案不准通过。';
    const q = '往返时间含停留吗？请说明限制。 ';
    const item = {
      kind: 'answer',
      title: '用车限制',
      category: '交通',
      start: '含停留和司机休息',
    };
    expect(run([item], q + body)?.[0]).toMatchObject({
      body,
      evidence: body,
      kind: 'knowledge',
    });
    for (const raw of [
      body,
      q + body + body,
      q + '不' + body,
      q + body + '价格待核。',
      q + body + '还有车吗？',
      q + '不含停留。',
    ]) {
      expect(run([item], raw)).toBeNull();
    }
    expect(run([item, answer], q + body)).toBeNull();
    expect(run([{ ...item, start: '含' }], q + body)).toBeNull();
  });
  it('先排除明确分隔的题干，整段只保留答复，未答请求不能当事实', () => {
    const q = '多出的时间吗？给一次行程即可。';
    const body = '含停留和司机休息，夜间不发车。该方案不准通过。';
    const whole = { kind: 'whole', title: '用车限制', category: '交通' };
    const raw = q + ' ' + body;
    expect(extractionInput(raw, 3)).toEqual({ i: 3, question: q, text: body });
    expect(run([whole], raw)?.[0].body).toBe(body);
    expect(run([whole], '哪类客人？ ' + body)?.[0].body).toBe(body);
    expect(run([whole], '【问题】限制【解答】' + body)?.[0].body).toBe(body);
    expect(run([whole], '几时到？ 请给时间。')).toBeNull();
    expect(run([whole], '几时到？ 还有车吗？')).toBeNull();
    expect(
      run([{ ...answer, evidence: '给一次行程即可。', conditions: '' }], raw),
    ).toEqual([]);
  });
  it('部分摘录提醒核对，完整回答、空答和冲突不误报遗漏', () => {
    const raw = '时间含停留吗？ 含停留。不接受夜间发车。';
    const k = { kind: 'knowledge', body: '含停留。' };
    expect(extractionWarning(raw, [k])).toContain('部分内容');
    expect(extractionWarning(raw, [k, { ...k, body: '不接受夜间发车' }])).toBe(
      '',
    );
    expect(extractionWarning(raw, [{ ...k, kind: 'question' }])).toBe('');
    expect(extractionWarning(raw, [])).toContain('没有可提取');
    expect(extractionWarning(raw, null)).toBe('');
  });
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
