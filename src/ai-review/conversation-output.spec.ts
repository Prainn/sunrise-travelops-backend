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
