import { languageOutput, languagePrompt } from './language-output';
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
  it('不接受数字变化、虚构署名或通过结束语添加正文', () => {
    expect(() => email('2 rooms', '3 rooms', 'Best')).toThrow('数字');
    expect(() => email('Hello', 'Hello', 'Best', 'Alex')).toThrow('署名');
    expect(() => email('Hello', 'Hello', 'Best,\nAlex')).toThrow('结束语');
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

describe.each(['translate', 'polish', 'email'] as const)(
  '%s 数字核对',
  (mode) => {
    const run = (input: string, result: string) =>
      languageOutput(
        { ...task, mode, input },
        JSON.stringify({
          sourceLanguage: 'zh',
          result,
          ...(mode === 'email' ? { closing: 'Best', signature: '' } : {}),
        }),
      );
    it('序号紧接日期、月份、英文数量和重复的日号', () => {
      expect(
        run(
          '关于2段动车：\n1.一等座不足4张，购买二等座\n2.尽量安排2个靠窗座位\n3.12月29日提前30-60分钟\n22号导游，22号确认',
          'For the two train journeys:\n1) Fewer than four first-class tickets remain. Book second class.\n2) Try for two window seats.\n3. On December 29, arrive 30–60 minutes early.\nGuide on the 22nd, confirm on the 22nd.',
        ).result,
      ).toContain('December 29');
    });
    it.each([
      ['2026年12月29日，2人', 'On 29th December 2026, two guests'],
      ['（1）两间客房，1,200.00元', 'Two rooms for 1200 yuan'],
      ['3. 12月29日', 'On 12/29'],
      ['2026年12月29日', 'On 12/29/2026'],
      ['12月29日', 'On 29/12'],
      ['200张票，13:30', 'Two hundred tickets at 1:30 PM'],
      ['21张票，09:30', 'Twenty-one tickets at 9:30'],
    ])('接受等值表达 %s', (input, result) =>
      expect(run(input, result).result).toContain(result),
    );
    it.each([
      ['3.12元', 'Price: 3.13 yuan'],
      ['1,200元', 'USD 120'],
      ['2人', 'Three guests'],
      ['2人，2间房', 'Two rooms'],
      ['2人', 'Two guests and 2 rooms'],
      ['12月29日', 'On December 28'],
      ['09:30', 'At 09:03'],
      ['30-60分钟', '20–60 minutes'],
      ['12月29日，28人', 'On December 28, 29 guests'],
      ['2张', 'Two hundred tickets'],
      ['2人住3晚', 'Three guests for two nights'],
      ['12:30', 'At 12:30 am'],
      ['2人', 'Two thousand people'],
      ['100.50元', '100.05 yuan'],
    ])('拦截实际差异 %s', (input, result) =>
      expect(() => run(input, result)).toThrow('数字'),
    );
  },
);
