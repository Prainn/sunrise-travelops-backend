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
