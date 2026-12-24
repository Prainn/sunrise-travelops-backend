import {
  suggestionOutput,
  translationOutput,
  suggestionPrompt,
  translationPrompt,
} from './conversation-output';
import { ReviewFailure } from './deepseek';

it('keeps the English join space and separates the unlabelled gloss', () => {
  const content = JSON.stringify({
    mode: 'append',
    language: 'en',
    suggestion: ' your flight number?',
    zh: '中文参考：您的航班号？',
  });
  expect(suggestionOutput(content, 'Could you share')).toEqual({
    mode: 'append',
    suggestion: ' your flight number?',
    zh: '您的航班号？',
  });
});
it('allows a full English replacement for a Chinese draft before independent review', () => {
  const content = JSON.stringify({
    mode: 'replace',
    language: 'en',
    suggestion: 'I will check 2 rooms.',
    zh: '我会查两间房。',
  });
  expect(suggestionOutput(content, '我会查2间房').mode).toBe('replace');
  expect(suggestionOutput(content, '我会查两间房').mode).toBe('replace');
  expect(suggestionOutput(content, 'I will check 2').mode).toBe('none');
});
it('rejects missing gloss, invalid translation targets and empty text', () => {
  expect(() =>
    suggestionOutput(
      '{"mode":"append","suggestion":" there","zh":"","language":"en"}',
      'Hi',
    ),
  ).toThrow(ReviewFailure);
  for (const content of [
    'incomplete',
    '{"target":"fr","translation":"Bonjour"}',
    '{"target":"zh","translation":" "}',
    JSON.stringify({ target: 'zh', translation: 'a\0b' }),
  ])
    expect(() => translationOutput(content)).toThrow(ReviewFailure);
});

it('passes natural Chinese quantities to the independent reviewer', () => {
  const result = {
    target: 'zh',
    translation: '四星级酒店、七座车，2027年3月14日至3月21日',
  };
  expect(translationOutput(JSON.stringify(result))).toEqual(result);
});

it('preserves identifiers and conditional commitments for translations and replacements', () => {
  for (const prompt of [translationPrompt, suggestionPrompt]) {
    expect(prompt).toContain('前导零');
    expect(prompt).toContain('待确认不等于已预订');
  }
});
