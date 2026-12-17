// Compare values without rewriting either the user's text or the generated draft.
const small =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const words = new Map(small.map((word, i) => [word, i]));
tens.forEach((word, i) => words.set(word, (i + 2) * 10));
const englishNumber = new RegExp(
  '\\b(?:(' +
    tens.join('|') +
    ')[ -](' +
    small.slice(1, 10).join('|') +
    ')|' +
    [...words.keys()].join('|') +
    ')\\b',
  'gi',
);
const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const month =
  'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?';
const englishDate = new RegExp(
  '\\b(?:(' +
    month +
    ')\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(' +
    month +
    ')\\.?)' +
    '(?![a-z0-9])(?:,?\\s+(\\d{4})(?!\\d))?',
  'gi',
);
const numericDate =
  /(?<!\d)(?:(\d{4})[-/年]\s*)?(\d{1,2})\s*(?:月\s*(\d{1,2})\s*[日号]|[-/](\d{1,2})(?!\d)(?:\/(\d{4})(?!\d))?)/g;

function values(text: string) {
  const tokens: string[] = [];
  const people: string[] = [];
  function date(raw: string, year: string | undefined, m: number, d: number) {
    if (m < 1 || m > 12 || d < 1 || d > 31) return raw;
    tokens.push(
      (year ? year + '-' : '') +
        String(m).padStart(2, '0') +
        '-' +
        String(d).padStart(2, '0'),
    );
    return ' ';
  }
  const rest = text
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    // A numbered heading may run straight into a Chinese date: 3.12月29日.
    .replace(
      /^[\t ]*(?:\d{1,3}[.．](?=\d{1,2}月\d{1,2}[日号]|\d{4}年|[^\d.\r\n])|\d{1,3}[、)）]|[(（]\d{1,3}[)）])[\t ]*/gm,
      '',
    )
    .replace(
      englishDate,
      (
        _raw: string,
        m1: string,
        d1: string,
        d2: string,
        m2: string,
        year?: string,
      ) =>
        date(
          _raw,
          year,
          months.indexOf((m1 || m2).slice(0, 3).toLowerCase()) + 1,
          Number(d1 || d2),
        ),
    )
    .replace(
      numericDate,
      (
        raw: string,
        year: string,
        m: string,
        day: string,
        other: string,
        trailingYear?: string,
      ) => {
        // A bare hyphen also denotes a range of amounts, times or head counts.
        if (!year && raw.includes('-')) return raw;
        if (year && trailingYear) return raw;
        if (other && !year && Number(m) > 12)
          return date(raw, trailingYear, Number(other), Number(m));
        return date(raw, year ?? trailingYear, Number(m), Number(day || other));
      },
    )
    .replace(
      /(?<!\d)(\d{1,2})[:：](\d{2})(?!\d)(?:[ \t]*([ap])\.?m\b\.?)?/gi,
      (_raw: string, h: string, min: string, period?: string) => {
        const hour =
          period && Number(h) <= 12
            ? (Number(h) % 12) + (period.toLowerCase() === 'p' ? 12 : 0)
            : Number(h);
        tokens.push(String(hour).padStart(2, '0') + ':' + min);
        return ' ';
      },
    )
    .replace(englishNumber, (raw: string, ten: string, unit: string) => {
      const value = ten
        ? words.get(ten.toLowerCase())! + words.get(unit.toLowerCase())!
        : words.get(raw.toLowerCase())!;
      return String(value);
    })
    .replace(
      /\b(\d{1,2})[ -]hundred\b(?:[ -](?:and )?(\d{1,2})\b)?/gi,
      (_raw: string, hundreds: string, units?: string) =>
        String(Number(hundreds) * 100 + Number(units ?? 0)),
    )
    .replace(
      /\b(\d{1,3})[ -]thousand\b(?:[ -](?:and )?(\d{1,3})\b)?/gi,
      (_raw: string, thousands: string, units?: string) =>
        String(Number(thousands) * 1000 + Number(units ?? 0)),
    )
    .replace(/\b(\d+)[ -](million|billion)\b/gi, (raw: string) => {
      tokens.push(raw.toLowerCase());
      return ' ';
    })
    // Restrict Chinese words to quantities, not class names such as 一等座.
    .replace(
      /(?<![零一二三四五六七八九十百千万])([一二两三四五六七八九]?十[一二三四五六七八九]?|[零一二两三四五六七八九])(?=位|人|名|间|张|个|天|晚|小时|分钟|段|辆|次|份|岁)/g,
      (raw) => {
        const digit = (s: string) =>
          '零一二三四五六七八九'.indexOf(s.replace('两', '二'));
        const [a, b] = raw.split('十');
        return String(
          b === undefined ? digit(a) : (a ? digit(a) : 1) * 10 + digit(b),
        );
      },
    );
  for (const match of rest.matchAll(
    /(?:(?<!\d)[-−])?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g,
  )) {
    const [integer, decimals] = match[0]
      .replaceAll(',', '')
      .replace('−', '-')
      .split('.');
    const fraction = decimals?.replace(/0+$/, '');
    const n = fraction ? integer + '.' + fraction : integer;
    tokens.push(n);
    if (
      /^\s*(?:人|位|名|(?:guests?|people|persons?|travell?ers?|passengers?|pax|adults?|children|child)\b)/i.test(
        rest.slice(match.index + match[0].length),
      )
    ) {
      people.push(n);
    }
  }
  return { tokens, people };
}

export function numberDifference(input: string, result: string) {
  const source = values(input);
  const output = values(result);
  const counts = new Map<string, number>();
  for (const n of source.tokens) counts.set(n, (counts.get(n) ?? 0) + 1);
  const extra: string[] = [];
  for (const n of output.tokens) {
    const count = counts.get(n);
    if (count) counts.set(n, count - 1);
    else extra.push(n);
  }
  const missing = [...counts].flatMap(([n, count]) =>
    Array<string>(count).fill(n),
  );
  // Detect people and other quantities swapping values even when totals match.
  if (!missing.length && !extra.length) {
    if (
      source.people.length &&
      source.people.length === output.people.length &&
      source.people.sort().join('|') !== output.people.sort().join('|')
    ) {
      missing.push(...source.people.map((n) => n + '人'));
      extra.push(...output.people.map((n) => n + '人'));
    } else return null;
  }
  const summarize = (items: string[]) =>
    items
      .slice(0, 5)
      .map((n) => (n.length > 36 ? n.slice(0, 32) + '…' : n))
      .join('、') + (items.length > 5 ? ' 等' : '');
  return { missing: summarize(missing), extra: summarize(extra) };
}
