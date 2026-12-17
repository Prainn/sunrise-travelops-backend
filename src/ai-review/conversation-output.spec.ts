import { suggestionOutput, translationOutput } from './conversation-output';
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
it('allows a full English replacement only for a Chinese draft with matching numbers', () => {
  const content = JSON.stringify({
    mode: 'replace',
    language: 'en',
    suggestion: 'I will check 2 rooms.',
    zh: '我会查两间房。',
  });
  expect(suggestionOutput(content, '我会查2间房').mode).toBe('replace');
  for (const draft of ['I will check 2', '我会查3间房'])
    expect(suggestionOutput(content, draft).mode).toBe('none');
});
it('rejects missing gloss, invalid data and changed numbers without caching partial output', () => {
  expect(() =>
    suggestionOutput(
      '{"mode":"append","suggestion":" there","zh":"","language":"en"}',
      'Hi',
    ),
  ).toThrow(ReviewFailure);
  expect(() =>
    translationOutput('{"target":"zh","translation":"3间房"}', '2 rooms'),
  ).toThrow(ReviewFailure);
  expect(() => translationOutput('incomplete', 'c')).toThrow(ReviewFailure);
  expect(
    translationOutput('{"target":"en","translation":"2 rooms"}', '2间房'),
  ).toEqual({ target: 'en', translation: '2 rooms' });
});

it.each([
  [
    '5 January – Pottery\n12 January – Tea',
    '1月5日 – 制陶\n1月12日 – 品茶',
    'zh',
  ],
  [
    '17 January, D682: 11:43 AM – 2:07 PM',
    '1月17日，D682：11:43 – 14:07',
    'zh',
  ],
  ['1月5日，两间房共1,200元', 'January 5, two rooms for RMB 1200', 'en'],
])(
  'accepts equivalent WhatsApp dates and quantities in %s',
  (source, translation, target) => {
    const result = { target, translation };
    expect(translationOutput(JSON.stringify(result), source)).toEqual(result);
  },
);

it.each([
  ['5 January', '1月6日'],
  ['5 January and 5 January', '1月5日'],
  ['RMB 150', '人民币 15 元'],
  ['D682 at 2:07 PM', 'D682 于 02:07 出发'],
  ['D682 at 2:07 PM', 'D683 于 14:07 出发'],
])('rejects changed WhatsApp values in %s', (source, translation) => {
  const content = JSON.stringify({ target: 'zh', translation });
  expect(() => translationOutput(content, source)).toThrow(ReviewFailure);
});
