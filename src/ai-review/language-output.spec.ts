import {
  checkNumberReview,
  languageOutput,
  languagePrompt,
  NumberMismatch,
  numberReviewPrompt,
} from './language-output';
import type { LanguageTaskDto } from './language.dto';

const task: LanguageTaskDto = {
  mode: 'email',
  direction: 'auto',
  requestId: 'sample',
  input: '我们有2间客房。',
};
function email(input: string, result: string, closing: string, signature = '') {
  return languageOutput(
    { ...task, input },
    JSON.stringify({
      sourceLanguage: 'en',
      result,
      closing,
      signature,
    }),
  ).result;
}

describe('商务邮件润色', () => {
  it('中文邮件生成英文正文，结束语单独成段', () => {
    expect(languagePrompt(task)).toContain('中文译成英文');
    const reply = languageOutput(
      task,
      JSON.stringify({
        sourceLanguage: 'zh',
        result: 'We have 2 rooms.',
        closing: 'Warm regards,',
        signature: '',
      }),
    );
    expect(reply.result).toBe('We have 2 rooms.\n\nWarm regards,');
  });
  it.each(['Best', 'Best regards', 'Kind regards', 'Sincerely', 'Warm wishes'])(
    '保留原有的 %s 和署名，不重复添加',
    (closing) => {
      expect(
        email(
          'Hi Sam,\nWe has rooms.\n' + closing + ',\nAlex',
          'Hi Sam,\n\nWe have rooms.',
          closing,
          'Alex',
        ),
      ).toBe('Hi Sam,\n\nWe have rooms.\n\n' + closing + ',\nAlex');
    },
  );
  it('优先使用原件的结束语，避免重复，不能把正文里的 best 当作结束语', () => {
    expect(
      email(
        'We will do our best.\nBest,',
        'We will do our best.\nKind regards,',
        'Sincerely',
      ),
    ).toBe('We will do our best.\n\nBest,');
    expect(email('This works best.', 'This works best.', '')).toBe(
      'This works best.\n\nKind regards,',
    );
  });
  it('保留结束语前单独一段的感谢', () => {
    expect(
      email(
        'Please confirm.\nThank you.\nBest,',
        'Please confirm.\n\nThank you.',
        'Best',
      ),
    ).toBe('Please confirm.\n\nThank you.\n\nBest,');
  });
  it('不重复感谢式结束语，拒绝只含结束语的结果', () => {
    expect(
      email('Please confirm.\nThanks,', 'Please confirm.\nThanks.', 'Thanks'),
    ).toBe('Please confirm.\n\nThanks,');
    expect(email('Thank you.', 'Thank you.', 'Best')).toBe(
      'Thank you.\n\nBest,',
    );
    expect(() => email('Please confirm.', 'Best,', 'Best')).toThrow('正文');
  });
  it('保留正文中的链接和邮箱', () => {
    expect(
      email(
        '请访问 https://example.org/booking。',
        'Visit https://example.org/booking.',
        'Best',
      ),
    ).toContain('https://example.org/booking.');
    expect(() =>
      email('Email a@example.org', 'Email b@example.org', 'Best'),
    ).toThrow('邮箱');
    expect(() =>
      email('Visit https://example.org', 'Visit https://other.org', 'Best'),
    ).toThrow('链接');
  });
  it('不接受虚构署名或通过结束语添加正文', () => {
    expect(() => email('Hello', 'Hello', 'Best', 'Alex')).toThrow('署名');
    expect(() => email('Hello', 'Hello', 'Best,\nAlex')).toThrow('结束语');
  });
  it('原文署名同时出现在正文和署名字段时仅保留一次', () => {
    expect(
      email('Hello.\nBest,\nAlex', 'Hello.\nBest,\nAlex', 'Best', 'Alex'),
    ).toBe('Hello.\n\nBest,\nAlex');
    expect(() =>
      email('Hello.\nBest,\nAlex', 'Best,\nAlex', 'Best', 'Alex'),
    ).toThrow('正文');
    expect(languagePrompt(task)).toContain('不从称呼推断姓名');
  });
  it('普通润色不加邮件结束语', () => {
    expect(
      languageOutput(
        { ...task, mode: 'polish' },
        JSON.stringify({ sourceLanguage: 'zh', result: 'We have 2 rooms.' }),
      ).result,
    ).toBe('We have 2 rooms.');
  });
});

describe('语言助手单位与金额格式', () => {
  it.each(['translate', 'polish', 'email'] as const)(
    '%s 生成和英文复核共用同一格式',
    (mode) => {
      const generate = languagePrompt({ ...task, mode });
      const review = numberReviewPrompt(mode, 'zh');
      expect(generate).toContain('待确认不等于已预订');
      for (const prompt of [generate, review, numberReviewPrompt(mode, 'en')]) {
        expect(prompt).toContain('前导零');
        expect(prompt).toContain('司机号码110保留110');
      }
      for (const prompt of [generate, review]) {
        expect(prompt).toContain('RMB 1,035');
        expect(prompt).toContain('RMB 88');
        expect(prompt).toContain('RMB 1,013.50');
        expect(prompt).toContain('RMB 600–RMB 1,400');
        expect(prompt).toContain('不把美元、港元');
        expect(prompt).not.toContain('数字优先使用原文写法');
      }
      expect(review).toContain('本次目标语言是英语');
      expect(review).toContain('unitsCorrect');
      expect(numberReviewPrompt(mode, 'en')).toContain(
        mode === 'translate' ? '本次目标语言是简体中文' : '本次目标语言是英语',
      );
    },
  );
});

describe('DeepSeek 数字复核', () => {
  const pass = { consistent: true, unitsCorrect: true, missing: [], extra: [] };
  const draft = 'As a photographer, you may pay less.';

  it('仅明确通过时接受原稿', () => {
    expect(checkNumberReview(draft, JSON.stringify(pass))).toBeUndefined();
  });

  it.each([
    { missing: ['120'], extra: [] },
    { missing: [], extra: ['120'] },
    { missing: ['2人', '3晚'], extra: ['3人', '2晚'] },
  ])('差异仅用于失败预览 %j', (difference) => {
    const content = JSON.stringify({
      ...pass,
      consistent: false,
      ...difference,
    });
    expect(() => checkNumberReview(draft, content)).toThrow(
      new NumberMismatch(draft, {
        missing: difference.missing.join('、'),
        extra: difference.extra.join('、'),
      }),
    );
  });

  it.each(['1035元 → RMB 1,035', 'RMB 1035 → RMB 1,035', '2晚 → 2 nights'])(
    '数值一致但单位或格式未通过时保留差异 %s',
    (item) => {
      const content = JSON.stringify({
        ...pass,
        unitsCorrect: false,
        extra: [item],
      });
      expect(() => checkNumberReview(draft, content)).toThrow(
        new NumberMismatch(draft, { missing: '', extra: item }),
      );
    },
  );

  it.each([
    undefined,
    'bad JSON',
    '{}',
    JSON.stringify({ consistent: true, missing: [], extra: [] }),
    JSON.stringify({ ...pass, unitsCorrect: null }),
    JSON.stringify({ ...pass, unitsCorrect: 'true' }),
    JSON.stringify({ ...pass, unitsCorrect: false }),
    JSON.stringify({ ...pass, consistent: null }),
    JSON.stringify({ ...pass, consistent: false }),
    JSON.stringify({ ...pass, extra: ['3'] }),
    JSON.stringify({ ...pass, result: 'replace the draft' }),
    ...[
      [3],
      [' '],
      ['\0'],
      ['3'.repeat(37)],
      Array<string>(6).fill('1'),
      '3',
    ].map((extra) => JSON.stringify({ ...pass, consistent: false, extra })),
  ])('异常或矛盾的复核响应不能放行 %s', (content) => {
    expect(() => checkNumberReview(draft, content)).toThrow(
      '数字和单位复核未返回明确结果',
    );
  });
});

describe('复用固定规则', () => {
  it('中译英和普通润色共用开头，自动识别和英译中仍先指定方向', () => {
    const prompts = [
      languagePrompt({ ...task, mode: 'translate', direction: 'zh-en' }),
      languagePrompt({ ...task, mode: 'translate', direction: 'en-zh' }),
      languagePrompt({ ...task, mode: 'translate', direction: 'auto' }),
      languagePrompt({ ...task, mode: 'polish' }),
    ];
    const prefix = prompts[0].split('把中文译成英文')[0];
    expect(prefix).toContain('房号0808');
    expect(prefix).toContain('RMB 1,035');
    expect(prompts[3].startsWith(prefix)).toBe(true);
    expect(prompts[1]).toMatch(/^把英文译成简体中文/);
    expect(prompts[2]).toMatch(/^识别正文主要语言/);
    expect(prompts[3].slice(prefix.length)).toContain('商务英语');
  });
  it('中英文复核仅目标语言不同', () => {
    const zh = numberReviewPrompt('translate', 'en');
    const en = numberReviewPrompt('translate', 'zh');
    expect(zh).toContain('本次目标语言是简体中文。unitsCorrect');
    expect(zh.indexOf('本次目标语言是简体中文')).toBeGreaterThan(
      zh.indexOf('RMB 1,035'),
    );
    expect(zh.replace('本次目标语言是简体中文', '本次目标语言是英语')).toBe(en);
  });
});
