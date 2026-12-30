import { consecutiveServiceDays } from '../website/website-service-dates';
import type { WebsiteConfig } from '../website/website.types';
import type { Fields } from './form-preview';
import { contactPattern, introductionPattern, namePattern } from './shared';

type Day = NonNullable<Fields['days']>[number];
type Hotel = Day['hotels'][number];

// Contacts and verbatim correspondence never come from an assistant reply.
export function contacts(s: string) {
  const name =
    s
      .match(namePattern)
      ?.at(-1)
      ?.replace(
        /^(?:客户(?:姓名|称呼)?|联系人|客人姓名|姓名|customer|name|guest)\s*(?:[:：]|填(?:写|为)?|改为|是)\s*/i,
        '',
      )
      .trim() ?? Array.from(s.matchAll(introductionPattern)).at(-1)?.[1];
  const info = s
    .replace(/\d{4}-\d\d-\d\d/g, '')
    .replace(/(?:护照|证件|passport|身份证)\s*[:：#]?\s*[\w-]+/gi, '')
    .match(contactPattern)
    ?.join(' ');
  return {
    ...(name ? { customerName: name } : {}),
    ...(info ? { contactInfo: info } : {}),
  };
}

// A place in a signature may be a city. Only the country dictionary can
// promote a single, explicit self-introduction to an inquiry country.
export function introducedCountry(text: string) {
  if (
    /国籍|国家|客户来自|客人来自|并非来自|actually from|instead of|nationality/i.test(
      text,
    )
  )
    return;
  const line = text.replace(introductionPattern, 'I am');
  const places = new Set(
    Array.from(
      line.matchAll(
        /\b(?:I['’]m|I am|we['’]re|we are)\s+from\s+([\p{L}][\p{L}’' -]{0,62})(?=[,，.。!！\n]|$)/giu,
      ),
      (m) => m[1].trim().toLowerCase(),
    ),
  );
  if (places.size === 1) return [...places][0];
}

export function correspondence(messages: string[]) {
  const fragments: string[] = [];
  for (const message of messages) {
    // Only take a delimited quote or a separately pasted greeting, never the staff preamble.
    const quoteStart = message.match(
      /(?:^|\n)\s*(?:客户原话|客户原文|客户来信|客人原文|原信|customer message)\s*[:：]\s*/i,
    );
    const original = quoteStart
      ? message.slice(quoteStart.index! + quoteStart[0].length)
      : message;
    const quoted = quoteStart ? original.split(/\n\s*\n/, 1)[0] : undefined;
    const greeting = original.search(/(?:^|\n)\s*(?:hi|hello|dear)\b/i);
    const pasted = greeting < 0 ? '' : original.slice(greeting).trimStart();
    // Keep the original line breaks, including paragraphs before the signature.
    // A staff note in Chinese or a separate instruction ends the pasted letter.
    const mail = pasted.split(
      /\n(?=\s*(?:[\p{Script=Han}【]|(?:staff|agent|itinerary|notes?|instructions?|plan|D(?:ay)?\s*\d+)\s*[:：-]))/iu,
      1,
    )[0];
    const address = mail.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i);
    const end = address
      ? mail.indexOf('\n\n', address.index! + address[0].length)
      : -1;
    const letter =
      address && (!quoteStart || greeting === 0)
        ? mail.slice(0, end < 0 ? undefined : end)
        : quoted;
    if (letter?.trim() && !fragments.includes(letter.trim()))
      fragments.push(letter.trim());
  }
  const originalMessage = fragments.join('\n\n');
  return {
    ...(originalMessage && originalMessage.length <= 20000
      ? { originalMessage }
      : {}),
    ...(messages.some((s) => /邮件|电邮|来信|\be-?mail\b/i.test(s))
      ? { contactChannel: 'Email' }
      : {}),
    ...(messages.some((s) =>
      /(?<!非|不是|并非|不来自)独立站(?:邮件|电邮|来信|来询|收到|转来|询盘|的(?:邮件|来信|询盘))/.test(
        s,
      ),
    )
      ? { acquisitionSource: '独立站' }
      : {}),
  };
}

const tierMap: Record<string, NonNullable<Hotel['tier']>> = {
  '5': 'A',
  五: 'A',
  '4': 'B',
  四: 'B',
  '3': 'C',
  三: 'C',
  '2': 'D',
  二: 'D',
  '1': 'D',
  一: 'D',
};
const starNumbers: Record<string, string> = {
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
};
export function requestedTier(source: string) {
  // Apply the same exclusions to "four-star", "four or five stars" and numbers.
  const normalized = source.replace(
    /\b(one|two|three|four|five)\b/gi,
    (v) => starNumbers[v.toLowerCase()],
  );
  const matches = [
    ...normalized.matchAll(
      /(?<![\d.])([一二三四五1-5])\s*(?:星|[- ]?stars?\b)/gi,
    ),
  ];
  const tiers = new Set(matches.map((m) => tierMap[m[1]]));
  if (
    tiers.size !== 1 ||
    /[一二三四五1-5]\s*(?:[-–—~至到或]|or|to)\s*[一二三四五1-5]\s*(?:星|[- ]?stars?\b)|(?:not|except|avoid|without|no)\s+(?:a\s+)?[1-5]\s*[- ]?stars?\b|不住.{0,6}星|不要.{0,6}星|非[一二三四五1-5]星|以上|或.{0,5}星|at least|or higher|instead of|(?:first|last|one|1)\s+night|(?:星级|酒店).{0,8}(?:待定|未定)|(?:第.{1,3}[晚天]|D\d+).{0,10}星/i.test(
      normalized,
    )
  )
    return;
  return [...tiers][0];
}

// Use only an explicit, trip-wide room type. Mixed, tentative and per-night
// choices are left to the itinerary instead of applying one room to all nights.
function requestedRoom(source: string) {
  // "No shopping" and "last day, no overnight stay" do not negate a room request.
  const rooms = source
    .split(/[。；;.!?\n]/)
    .filter((line) =>
      /(?:房[型间]?|床|套房|住宿|住店|单人|三人)|\b(?:twin|double|single|triple|suite|rooms?|beds?)\b/i.test(
        line,
      ),
    )
    .join('\n');
  if (
    /(?:单人房|三人房|家庭房|套房|大床或|两张床|(?:不要|不是|不订|不住|除外|改为|改成|待定).{0,10}(?:房|床)|房型(?:待定|未定)|第.{1,3}晚|最后一晚|仅.{0,6}住|[0-9一二三四五六七八九十]日[^\n，。]{0,8}(?:大床|双床))|\b(?:except|instead|either|or|not|(?:no|without|avoid)(?=\s+(?:a\s+)?(?:twin|double))|single|triple|suite|family room|two beds|separate beds|(?:first|second|third|last) night|only on|night [0-9]+)\b/i.test(
      rooms,
    )
  )
    return;
  const twin = /\btwin(?:[- ]bed(?:ded)?)?\s+rooms?\b|双床房/i.test(source);
  const double = /\bdouble\s+(?:rooms?|bed)\b|大床房/i.test(source);
  if (twin !== double) return twin ? '双床房' : '大床房';
}

// Only correct a single, unambiguous bed type. Keep alternatives, negations
// and descriptions of several different rooms exactly as supplied.
function correctRoomLabel(text: string, room: string) {
  const opposite = room === '大床房' ? '双床房' : '大床房';
  if (
    !text.includes(opposite) ||
    text.includes(room) ||
    /(?:不要|不是|不订|不住|非|没有|改为|改成|备选房型).{0,8}(?:双床房|大床房)|(?:双床房|大床房).{0,3}(?:改为|改成|除外)|单人房|三人房|家庭房|套房|双床房或|大床房或/.test(
      text,
    )
  )
    return text;
  return text.replaceAll(opposite, room);
}

// A booking request can itself be a question. An earlier enquiry about
// breakfast must not cancel the guest's later decision (or vice versa).
function statedBreakfast(source: string) {
  const statement = source
    .split(/(?<=[。！？?!；;.])|\n/u)
    .findLast((line) =>
      /含早|早餐|含双早|含单早|不带早|带早|\bbreakfast\b|room[- ]only/i.test(
        line,
      ),
    );
  if (
    !statement ||
    /(?:是否|能否|未定|待定|待确认|不确定|不清楚|还没确定|没定|未确认|未确定).{0,8}(?:早餐|含早|带早)|(?:早餐|含早|带早).{0,8}(?:未定|待定|待确认|不确定|不清楚|还没确定|没定|未确认|未确定|吗)|\b(?:unsure|undecided|whether|unknown|tbd|if)\b.{0,24}breakfast|breakfast.{0,30}(?:undecided|unknown|to be confirmed|tbd)/i.test(
      statement,
    )
  )
    return false;
  if (!/[?？]/.test(statement)) return true;
  return /\b(?:could|can|may|would) (?:(?:i|we) (?:please )?(?:have|get|book|request)|you (?:please )?(?:arrange|book|provide))\b.*\b(?:with|without) breakfast\b|\b(?:could|can|would) you (?:please )?(?:include|add) breakfast\b/i.test(
    statement,
  );
}

// Do not let yesterday's "undecided" note survive a completed hotel edit.
// The original email is immutable here. A per-night exception or a manual
// summary needs a human check rather than a blanket statement.
function reconcileBreakfastSummary(
  f: Fields,
  patch: Fields | undefined,
  changes: string[],
  issues: string[],
) {
  const pending =
    /(?:客人(?:询问|问))?(?:是否含早(?:餐)?|早餐(?:是否(?:包含|含在房费中|包括))?)[，, ]?(?:还没确定|尚未确定|尚未确认|未确定|未确认|待确认|未定|待定|没定)/;
  const summary = f.requirements;
  if (!summary || !pending.test(summary)) return;
  const nights = f.days?.flatMap((d) => (d.noStay ? [] : d.hotels));
  if (!nights?.length || nights.some((h) => h.breakfast === undefined)) return;
  const included = nights[0].breakfast;
  if (
    patch?.requirements !== undefined ||
    nights.some((h) => h.breakfast !== included) ||
    /早餐|含早|带早/.test(summary.replace(pending, ''))
  ) {
    issues.push('各晚早餐已填写，需求摘要还写着待定，请核对。');
    return;
  }
  const text = included ? '含早餐' : '不含早餐';
  f.requirements = summary.replace(pending, text);
  changes.push('各晚都已选「' + text + '」，需求摘要已同步更新。');
}

// Keep stated flight times attached to flights, never to the car leaving the hotel.
function flightWording(text: string, departures: ReadonlySet<string>) {
  const labeled = text.replace(
    /(?<![\d:])(?:航班\s*)?((?:[01]?\d|2[0-3]):[0-5]\d)\s*(?:航班\s*)?(专车)?送机/g,
    (phrase: string, time: string, car?: string) =>
      departures.has(time)
        ? (car ?? '') + '送机，航班 ' + time + ' 起飞'
        : phrase,
  );
  return labeled.replace(
    /(?<![\d:])(?:航班\s*)?(?:(上午|下午|晚上)\s*)?((?:[01]?\d|2[0-3]):[0-5]\d)\s*((?:从[\p{Script=Han}]{1,8})?)起飞(?:[，,]\s*)?(专车)?送机(?=[，,。；;\n]|$)/gu,
    (
      _match,
      period: string | undefined,
      time: string,
      from: string,
      car?: string,
    ) => {
      const prefix =
        period && Number.parseInt(time, 10) < 13 ? period + ' ' : '';
      return (car ?? '') + '送机，航班 ' + prefix + time + ' ' + from + '起飞';
    },
  );
}

// Only times explicitly given as take-off times can disambiguate a generated transfer.
function statedDepartures(source: string) {
  const times = new Set<string>();
  for (const match of source.matchAll(
    /(?:\b(?:fly (?:out|home)|flight[^\n.]{0,28}?(?:leaves|departs|takes off))\b|起飞(?:时间)?|离港(?:时间)?)[^\d\n。；;]{0,15}((?:[01]?\d|2[0-3]):[0-5]\d)(?!\d|\s*(?:am|pm)\b)/gi,
  ))
    times.add(match[1]);
  for (const match of source.matchAll(
    /(?<!\d)((?:[01]?\d|2[0-3]):[0-5]\d)\s*(?:起飞|离港)/g,
  ))
    times.add(match[1]);
  return times;
}

function guideForWholeTrip(source: string) {
  if (
    /(?:不|取消|无需|自理|例外|除外|自助|自由活动|可选|如果|是否).{0,10}导游|导游.{0,5}(?:自理|除外|待定|可选|吗|[?？])|自由活动|无需导游|without a guide|no guide|except/i.test(
      source,
    )
  )
    return;
  const languages = [
    ...source.matchAll(
      /(?:全程|每天|每日|均|都)(?:都|均)?(?:需要|安排|配备|配|要|有)?(英语|英文|法语|德语|日语|韩语|西班牙语|俄语|中文)导游/g,
    ),
  ].map((match) => (match[1] === '英文' ? '英语' : match[1]));
  if (new Set(languages).size === 1) return languages[0];
}

// Only copy a flight time repeated in the staff input and the current summary.
// Multiple times with the same meaning require a person to choose.
function airportTime(day: Day, f: Fields, source: string) {
  const inbound = day.number === 1 && day.transport.some((t) => t.pickup);
  const outbound =
    day.number === f.plannedDays && day.transport.some((t) => t.dropoff);
  if (
    inbound === outbound ||
    !f.requirements ||
    /\d{1,2}:\d{2}/.test(day.internal)
  )
    return;
  const matches = f.requirements.matchAll(
    inbound
      ? /(?<!\d)((?:[01]?\d|2[0-3]):[0-5]\d)\s*(?:抵达|到达|落地)/g
      : /(?<!\d)((?:[01]?\d|2[0-3]):[0-5]\d)\s*(?:起飞|航班离开|乘机离开|飞离)/g,
  );
  const times = new Set([...matches].map((m) => m[1]));
  const [time] = times;
  if (
    times.size !== 1 ||
    !source.includes(time) ||
    day.transport.some((t) => t.name.includes(time))
  )
    return;
  const note = [day.internal, time + (inbound ? ' 抵达' : ' 起飞')]
    .filter(Boolean)
    .join('，');
  if (note.length <= 200) day.internal = note;
}

function allLocalTripsByCar(source: string) {
  return (
    /市内(?:交通)?(?:均|全|都)?(?:用|乘|安排)?专车|全程(?:用|安排)?专车|private (?:car|vehicle) throughout/i.test(
      source,
    ) &&
    !/(?:不用|不含|不安排|不要|取消|是否|如果|可否|可选).{0,8}专车|(?:第.{1,3}天|D\d+|\d+日)[^。；;，,\n]{0,12}市内|(?:接机|送机|接站|送站).{0,6}(?:自理|打车|地铁|公交)|自由活动|自驾|步行游览|公共交通|无需用车|不用车|不派车|出租车|no car|on foot|public transport|except|instead of/i.test(
      source,
    )
  );
}

function isPrivateTransfer(leg: Day['transport'][number]) {
  return (
    leg.mode === 'private_vehicle' &&
    !!leg.to &&
    leg.to === leg.from &&
    (leg.pickup || leg.dropoff || /接站|送站|接机|送机/.test(leg.name))
  );
}

function genericCar(leg: Day['transport'][number]) {
  return (
    (leg.mode === 'private_vehicle' || leg.mode === 'other') &&
    !leg.pickup &&
    !leg.dropoff &&
    /^(?:市内|市区|全天)?(?:用车|专车)$/.test(leg.name)
  );
}

function isLocalCar(leg: Day['transport'][number]) {
  return (
    leg.mode === 'private_vehicle' &&
    !!leg.to &&
    leg.from === leg.to &&
    !leg.pickup &&
    !leg.dropoff &&
    /^(?:市内|市区)专车$/.test(leg.name)
  );
}

function isVisitRide(leg: Day['transport'][number]) {
  return (
    !!leg.to &&
    leg.from === leg.to &&
    leg.mode === 'private_vehicle' &&
    !leg.pickup &&
    !leg.dropoff &&
    /^(?:专车|包车)(?:去|前往|到).+/.test(leg.name)
  );
}

// A local pickup starts in the service city, even if the guest flies in from abroad.
function completeLocalTransfers(day: Day, localCar: boolean) {
  const cities = new Set(
    [
      day.depart,
      day.end,
      day.overnight,
      ...day.via,
      ...day.transport.flatMap((t) => [t.from, t.to]),
    ].filter(Boolean),
  );
  const [onlyCity] = cities;
  const localDay =
    cities.size === 1 &&
    day.transport.every((leg) => leg.mode !== 'flight' && leg.mode !== 'hsr');
  const addCar =
    localCar &&
    localDay &&
    day.depart === onlyCity &&
    day.end === onlyCity &&
    !day.transport.length &&
    day.visits.length > 0;
  if (addCar)
    day.transport.push({
      from: onlyCity,
      to: onlyCity,
      name: '市内专车',
      mode: 'private_vehicle',
      fee: 'UNKNOWN',
      pickup: false,
      dropoff: false,
    });
  const [car] = day.transport;
  if (
    localDay &&
    day.transport.length === 1 &&
    genericCar(car) &&
    !day.via.length &&
    day.depart === onlyCity &&
    day.end === onlyCity
  ) {
    const unspecified = !car.from || !car.to;
    car.from ||= onlyCity;
    car.to ||= onlyCity;
    car.mode = 'private_vehicle';
    if (
      car.fee === 'UNKNOWN' &&
      (unspecified || localCar || car.order === undefined) &&
      !/\d{1,2}:\d{2}|上午|下午|晚间/.test(day.internal)
    )
      car.order = 0;
  }
  for (const leg of day.transport) {
    if (leg.mode !== 'other' && leg.mode !== 'private_vehicle') continue;
    if (leg.mode === 'other' && /^专车/.test(leg.name))
      leg.mode = 'private_vehicle';
    if (
      !leg.pickup &&
      !leg.dropoff &&
      !/(?:接机|送机|接站|送站|市内专车)/.test(leg.name)
    )
      continue;
    if (localDay) {
      day.depart ||= onlyCity;
      day.end ||= onlyCity;
      leg.from ||= onlyCity;
      leg.to ||= onlyCity;
    } else if (
      /接站/.test(leg.name) &&
      leg.to &&
      day.transport.some((t) => t.mode === 'hsr' && t.to === leg.to)
    ) {
      leg.from ||= leg.to;
    }
    if (
      localCar &&
      leg.from &&
      leg.from === leg.to &&
      !/地铁|打车|出租|公交|巴士|步行|自理/.test(leg.name)
    )
      leg.mode = 'private_vehicle';
  }
  return addCar;
}

// Repair only a direct, one-way transfer. Leave returns, intermediate cities,
// unbound places and any manual sequence for the normal conflict check.
export function orderTransferDay(
  day: Day,
  startId: string,
  endId: string,
  visitCities: (string | undefined)[],
  localCar: boolean,
) {
  if (
    !startId ||
    !endId ||
    startId === endId ||
    day.via.length ||
    visitCities.length !== day.visits.length ||
    visitCities.some((city) => city !== startId && city !== endId)
  )
    return;
  const crossing = day.transport.filter((t) => t.from !== t.to);
  if (
    crossing.length !== 1 ||
    crossing[0].from !== day.depart ||
    crossing[0].to !== day.end ||
    day.transport.some(
      (t) => !t.from || !t.to || (t.from !== day.depart && t.from !== day.end),
    )
  )
    return;
  const added: string[] = [];
  if (localCar) {
    for (const [id, name] of [
      [startId, day.depart],
      [endId, day.end],
    ]) {
      if (
        !visitCities.includes(id) ||
        day.transport.some((t) => t.from === name && t.to === name)
      )
        continue;
      day.transport.push({
        name: '市内专车',
        mode: 'private_vehicle',
        from: name,
        to: name,
        fee: 'UNKNOWN',
        pickup: false,
        dropoff: false,
      });
      added.push(name);
    }
  }
  const sequence = [
    ...day.transport.map((t) => {
      const side = t.from === day.depart ? 0 : 4;
      const localStart =
        t.pickup || /接站|接机|^(?:市内|市区|全天)?专车$/.test(t.name);
      const localEnd = t.dropoff || /送站|送机/.test(t.name);
      return {
        item: t,
        group:
          t === crossing[0] ? 3 : side + (localEnd ? 2 : localStart ? 0 : 1),
      };
    }),
    ...day.visits.map((v, i) => ({
      item: v,
      group: visitCities[i] === startId ? 1 : 5,
    })),
  ];
  sequence.sort(
    (a, b) => a.group - b.group || (a.item.order ?? 0) - (b.item.order ?? 0),
  );
  const reordered = sequence.some(
    ({ item }, i) =>
      i > 0 && (item.order ?? 0) < (sequence[i - 1].item.order ?? 0),
  );
  sequence.forEach(({ item }, i) => {
    item.order = i + 1;
  });
  if (reordered || added.length)
    return (
      '第 ' +
      day.number +
      ' 天已按' +
      day.depart +
      '到' +
      day.end +
      '的路线排列交通和游览' +
      (added.length ? '，并补上' + added.join('、') + '的市内专车' : '') +
      '，请核对。'
    );
}

// A train number or timetable is not required for an itinerary draft.
// Keep conflicts and mixed messages for review instead of suppressing them.
function timetableMissingOnly(message: string) {
  return (
    !/(?:冲突|不一致|矛盾|不明|未知城市|或|重复|跨日|无法|取消|停运|变更|未定|未确认)/.test(
      message,
    ) &&
    /^(?:(?:D\d+|第\d+天|\d{1,2}月\d{1,2}日)\s*)?(?:[\p{Script=Han}]{1,10}(?:至|到|往|→|—)[\p{Script=Han}]{1,10})?(?:高铁|火车|列车)?(?:具体)?(?:车次|车次号|班次|发车时间|到站时间)(?:[、及和](?:具体)?(?:出发|到达|发车|到站)(?:\/到达)?时间)?(?:未提供|暂缺|未说明|未给出)[。.]?$/u.test(
      message.trim(),
    )
  );
}

// Restore only a verbatim hotel name from the selected text. No partial
// search or city prefix guessing when the short name is a separate hotel.
export function statedHotel(
  source: string,
  city: string,
  shortName: string,
  hotels: Pick<
    WebsiteConfig['hotels'][number],
    'status' | 'nameZh' | 'nameEn'
  >[],
  internal = '',
) {
  if (!city) return;
  if (!shortName) {
    // Recover a name explicitly given as a candidate both in the source
    // and on this night, never select an arbitrary hotel from the city.
    if (
      !/备选/.test(source) ||
      !/备选/.test(internal) ||
      /(?:不住(?!宿)|取消|不要|不选|换掉|自订|自理|去掉|排除|不考虑|仅供参考|另选|不填)/.test(
        source + internal,
      )
    )
      return;
    const named = hotels.filter(
      (h) =>
        h.status === 'enabled' &&
        h.nameZh.startsWith(city) &&
        h.nameZh.length > city.length &&
        source.includes(h.nameZh),
    );
    if (named.length === 1 && internal.includes(named[0].nameZh))
      return named[0].nameZh;
    return;
  }
  if (shortName.startsWith(city)) return;
  const full = city + shortName;
  if (full.length > 150 || !source.includes(full)) return;
  const candidates = hotels.filter(
    (h) =>
      h.status === 'enabled' &&
      (h.nameZh === full ||
        h.nameZh === shortName ||
        h.nameEn.toLowerCase() === shortName.toLowerCase()),
  );
  if (candidates.length !== 1 || candidates[0].nameZh !== full) return;
  const before = source.slice(0, source.indexOf(full)).slice(-16);
  if (
    /(?:不住|取消|不要|不选|换掉|替换掉|去掉|排除|不考虑)[^。！\n，,]*$/.test(
      before,
    )
  )
    return;
  if (source.replaceAll(full, '').includes(shortName)) return;
  return full;
}

// A missing starting city on a sightseeing day is unambiguous only when
// both nights and every stop agree. Keep gaps and manual changes for review.
function sameCityStart(
  day: Day,
  prior: Day | undefined,
  config: Pick<WebsiteConfig, 'cities' | 'attractions'>,
  dates?: string[] | null,
) {
  if (
    !prior ||
    day.depart ||
    !day.end ||
    day.end !== day.overnight ||
    day.end !== prior.end ||
    day.end !== prior.overnight ||
    !prior.hotels.length ||
    !day.hotels.length ||
    day.noStay ||
    prior.noStay ||
    !day.visits.length ||
    day.transport.length > 1 ||
    day.transport.some(
      (leg) =>
        !genericCar(leg) ||
        (leg.from && leg.from !== day.end) ||
        (leg.to && leg.to !== day.end),
    ) ||
    day.via.length ||
    !consecutiveServiceDays(dates, day.number)
  )
    return false;
  const cities = config.cities.filter(
    (c) => c.status === 'enabled' && c.nameZh === day.end,
  );
  return (
    cities.length === 1 &&
    day.visits.every(
      (v) =>
        !v.manual &&
        config.attractions.filter(
          (a) =>
            a.status === 'enabled' &&
            a.cityId === cities[0].id &&
            (a.nameZh === v.name || a.nameEn === v.name),
        ).length === 1,
    )
  );
}

// Apply only unambiguous global constraints. Per-night edits remain authoritative.
export function reconcile(
  f: Fields,
  previous: Fields,
  source: string,
  patch?: Fields,
  priorHotelConflicts: string[] = [],
  config?: Pick<WebsiteConfig, 'cities' | 'attractions' | 'hotels'>,
  existingDates?: string[] | null,
) {
  const tier = requestedTier(source);
  const room = requestedRoom(source);
  const breakfastStated = statedBreakfast(source);
  const departures = statedDepartures(source);
  // An explicit request for a single room takes precedence over a mistaken
  // translation on the first pass, never over a previous or manual decision.
  const singleRoom =
    room &&
    !previous.days?.length &&
    !patch?.days?.length &&
    /(?:一|1)\s*间\s*(?:双床|大床)房|\b(?:one|1)\s+(?:twin|double)\s+(?:room|bed)\b/i.test(
      source,
    ) &&
    f.days?.every(
      (day) =>
        day.hotels.length <= 1 &&
        day.hotels.every(
          (h) =>
            !h.room ||
            /^(?:[一1]\s*间\s*)?(?:双床房|大床房|双人房|房型待定|待定|待确认|未定)(?:\s*[一1]\s*间)?$/.test(
              h.room,
            ),
        ),
    );
  const changes: string[] = [];
  if (
    f.requirements &&
    f.requirements !== previous.requirements &&
    patch?.requirements === undefined
  ) {
    f.requirements = flightWording(f.requirements, departures);
    if (room && singleRoom)
      f.requirements = correctRoomLabel(f.requirements, room);
  }
  if (f.unresolved?.length) {
    // The hotel control already blocks saving until a name is selected. Only
    // fold a generic selection reminder, never a separate question about a room.
    const needsHotel = f.days?.some(
      (d) => !d.noStay && d.hotels.some((h) => !h.name),
    );
    f.unresolved = f.unresolved.filter((message) => {
      if (
        needsHotel &&
        /^(?:(?:[一二三四五六七八九十两\d]+晚|各晚|两晚|入住)的?)?酒店(?:的?具体)?(?:名称|名字|名)?(?:尚未|还没|未|待|需|需要)(?:由)?(?:计调)?(?:选择|选定|指定|提供|确定|确认|填写|选|定)[。？?]?$/.test(
          message.trim(),
        )
      )
        return false;
      if (!timetableMissingOnly(message)) return true;
      changes.push(message.replace(/[。.]+$/, '') + '，可在保存草稿后补充。');
      return false;
    });
  }
  const issues: string[] = [];
  const ambiguous = f.requirements?.match(
    /(?:(?:航班\s*)?(?:[01]?\d|2[0-3]):[0-5]\d\s*航班|航班\s*(?:[01]?\d|2[0-3]):[0-5]\d)\s*(?:专车)?送机/,
  );
  if (ambiguous)
    issues.push(
      '摘要中的「' +
        ambiguous[0] +
        '」是起飞时间还是送机时间？请在摘要里写明。',
    );
  const oldNames = new Map<string, Set<string>>();
  const stale = new Set(priorHotelConflicts);
  if (config) {
    const restored = new Set<string>();
    for (const day of f.days ?? []) {
      if (
        day.noStay ||
        !day.hotels.length ||
        !day.overnight ||
        previous.days?.some((d) => d.number === day.number) ||
        patch?.days?.some((d) => d.number === day.number)
      )
        continue;
      const cities = config.cities.filter(
        (c) => c.status === 'enabled' && c.nameZh === day.overnight,
      );
      if (cities.length !== 1) continue;
      const options = config.hotels.filter((h) => h.cityId === cities[0].id);
      for (const hotel of day.hotels) {
        if (hotel.refId) continue;
        const full = statedHotel(
          source,
          day.overnight,
          hotel.name,
          options,
          day.hotels.length === 1 ? day.internal : '',
        );
        if (full) {
          hotel.name = full;
          restored.add(full);
        }
      }
    }
    if (restored.size)
      changes.push(
        '已按所选消息填入酒店全名「' + [...restored].join('」「') + '」。',
      );
  }
  const currentNames = new Set(
    f.days?.flatMap((d) => d.hotels.map((h) => h.name)),
  );
  const localCar = allLocalTripsByCar(source);
  const guide = guideForWholeTrip(source);
  const addedCars: number[] = [];
  const singleTransfers: number[] = [];
  const singleCars: number[] = [];
  const possibleDuplicates: number[] = [];
  const roomChanges: number[] = [];
  const checked = new Set<number>();
  const filledRooms: number[] = [];
  const modelDays = new Set<number>();
  const changed = new Map<string, number[]>();
  for (const day of f.days ?? []) {
    const edited = patch?.days?.find((d) => d.number === day.number);
    const before = previous.days?.find((d) => d.number === day.number);
    if (
      !edited &&
      (day.noStay ||
        (!day.hotels.length &&
          /(?:^|[，,；;。\s])(?:当[晚天])?(?:不住宿|不住店|无需住宿|不安排住宿)(?:$|[，,；;。\s])/.test(
            day.internal,
          )))
    ) {
      day.noStay = true;
      day.overnight = '';
    }
    if (
      !day.noStay ||
      (before &&
        (f.startDate !== previous.startDate ||
          f.plannedDays !== previous.plannedDays ||
          day.end !== before.end ||
          f.serviceDates?.join() !== previous.serviceDates?.join()))
    )
      delete day.confirmedNoStay;
    if (!edited && before !== day) {
      modelDays.add(day.number);
      if (day.internal !== before?.internal)
        day.internal = flightWording(day.internal, departures);
      if (guide && !day.guide && !before) day.guide = guide;
      if (!before) airportTime(day, f, source);
      day.via = [...new Set(day.via)].filter(
        (via) => via !== day.depart && via !== day.end,
      );
      // Keep an attraction in visits when the model repeats it as a city.
      if (config && day.via.length) {
        const matches = (
          item: { nameZh: string; nameEn: string },
          value: string,
        ) => item.nameZh === value || item.nameEn === value;
        const route = config.cities.filter(
          (c) => matches(c, day.depart) || matches(c, day.end),
        );
        day.via = day.via.filter((via) => {
          if (
            !via ||
            config.cities.some((c) => matches(c, via)) ||
            !day.visits.some((v) => v.name === via)
          )
            return true;
          const places = config.attractions.filter(
            (a) =>
              a.status === 'enabled' &&
              matches(a, via) &&
              route.some((c) => c.id === a.cityId),
          );
          if (places.length !== 1) return true;
          changes.push(
            'D' +
              day.number +
              ' 「' +
              via +
              '」已作为景点保留，不再列为途经城市',
          );
          return false;
        });
      }
      if (
        !before &&
        config &&
        !day.depart &&
        sameCityStart(
          day,
          f.days?.find((d) => d.number === day.number - 1),
          config,
          existingDates ?? f.serviceDates,
        )
      ) {
        day.depart = day.end;
        changes.push(
          '第 ' +
            day.number +
            ' 天前后两晚都住' +
            day.end +
            '，已填为出发城市，请核对。',
        );
      }
      if (!before && completeLocalTransfers(day, localCar))
        addedCars.push(day.number);
      // A model may list a generic car as an extra service, or as another leg.
      // Only fold otherwise empty duplicates for an unqualified, trip-wide car
      // request on the first extraction. Never remove manual, priced or distinct legs.
      if (
        !before &&
        localCar &&
        !/(?:分开|分别|另[加派租安排]|两辆|两段|额外|另外|独立用车|separate|another car|additional vehicle)/i.test(
          source,
        )
      ) {
        const genericCars = day.transport.filter(isLocalCar);
        const [cityCar] = genericCars;
        if (
          genericCars.length === 1 &&
          cityCar.fee === 'UNKNOWN' &&
          day.depart === cityCar.to &&
          day.end === cityCar.to &&
          !day.via.length &&
          day.visits.length &&
          day.transport.length === day.visits.length + 1 &&
          day.visits.every((visit) =>
            day.transport.some(
              (leg) =>
                isVisitRide(leg) &&
                leg.to === cityCar.to &&
                leg.fee === 'UNKNOWN' &&
                leg.name.replace(/^(?:专车|包车)(?:去|前往|到)/, '') ===
                  visit.name,
            ),
          )
        ) {
          day.transport = day.transport.filter((leg) => leg !== cityCar);
          singleCars.push(day.number);
        }
        const pickups = day.transport.filter(isPrivateTransfer);
        const [transfer] = pickups;
        if (pickups.length === 1 && transfer.fee === 'UNKNOWN') {
          const generic = day.transport.filter(
            (car) => isLocalCar(car) && car.to === transfer.to,
          );
          const extra = day.services.filter((item) =>
            /^(?:市内|市区)专车$/.test(item.name),
          );
          if (
            generic.length === 1 &&
            generic[0].fee === 'UNKNOWN' &&
            !day.visits.length &&
            !day.via.length &&
            day.transport.length === 2
          ) {
            day.transport = day.transport.filter((car) => car !== generic[0]);
            singleTransfers.push(day.number);
          }
          if (
            extra.length === 1 &&
            !extra[0].show &&
            !extra[0].manual &&
            !extra[0].description &&
            extra[0].fee === 'UNKNOWN' &&
            !day.visits.length &&
            day.depart === day.end &&
            !day.via.length &&
            transfer.to === day.end
          ) {
            day.services = day.services.filter((item) => item !== extra[0]);
            singleTransfers.push(day.number);
          }
        }
      }
    }
    if (
      day.transport.some(
        (ride) =>
          isVisitRide(ride) &&
          day.transport.some(
            (other) =>
              other.to === ride.to &&
              (isLocalCar(other) || isPrivateTransfer(other)),
          ),
      ) ||
      day.transport.some(
        (transfer) =>
          isPrivateTransfer(transfer) &&
          (day.transport.some(
            (car) => isLocalCar(car) && car.to === transfer.to,
          ) ||
            day.services.some((item) => /^(?:市内|市区)专车$/.test(item.name))),
      )
    )
      possibleDuplicates.push(day.number);
    for (const old of before?.hotels ?? []) {
      if (old.name && !currentNames.has(old.name)) {
        stale.add(old.name);
        if (
          day.internal.includes(old.name) &&
          !day.hotels.some((h) => h.name.includes(old.name))
        ) {
          changes.push(
            '第 ' +
              day.number +
              ' 天的内部备注仍有「' +
              old.name +
              '」，请核对。',
          );
        }
      }
    }
    if (!edited && before && before !== day) {
      for (const v of day.visits) {
        const matched = before.visits.filter((other) => other.name === v.name);
        if (matched.length === 1 && matched[0].refId && !v.manual)
          v.refId = matched[0].refId;
      }
    }
    for (const [i, h] of day.hotels.entries()) {
      const old = before?.hotels[i];
      if (
        old &&
        patch?.requirements === undefined &&
        f.requirements &&
        ((old.room &&
          old.room !== h.room &&
          f.requirements.includes(old.room) &&
          (!h.room || !f.requirements.includes(h.room))) ||
          (old.breakfast !== undefined &&
            old.breakfast !== h.breakfast &&
            /早餐|含早|不带早/.test(f.requirements)))
      )
        roomChanges.push(day.number);
      if (
        room &&
        !edited &&
        !before &&
        day.hotels.length === 1 &&
        (!h.room || /^(?:双人房|房型待定|待定|待确认|未定)$/.test(h.room))
      ) {
        h.room = room;
        filledRooms.push(day.number);
      } else if (room && singleRoom && !edited && !before) {
        const corrected = correctRoomLabel(h.room, room);
        if (corrected !== h.room) {
          h.room = corrected;
          filledRooms.push(day.number);
        }
      }
      if (!edited && !breakfastStated && old?.breakfast === undefined)
        delete h.breakfast;
      if (
        tier &&
        h.tier !== tier &&
        !edited &&
        (!old || !old.tier || old.tier === tier)
      ) {
        h.tier = tier;
        checked.add(day.number);
      }
      if (old?.name && old.name === h.name && old.tier === h.tier && !edited) {
        if (old.confirmedFor) h.confirmedFor = old.confirmedFor;
        if (old.refId) h.refId = old.refId;
      }
      if (old?.name && old.name !== h.name) {
        const change =
          '「' + old.name + '」改为「' + (h.name || '酒店待选') + '」';
        changed.set(change, [...(changed.get(change) ?? []), day.number]);
      }
      if (old?.name && old.name !== h.name && !currentNames.has(old.name)) {
        const replacements = oldNames.get(old.name) ?? new Set<string>();
        replacements.add(h.name);
        oldNames.set(old.name, replacements);
      }
    }
  }
  reconcileBreakfastSummary(f, patch, changes, issues);
  if (singleTransfers.length)
    changes.push(
      '第 ' +
        [...new Set(singleTransfers)].join('、') +
        ' 天的接送已安排专车，同城用车只记了一次。',
    );
  if (singleCars.length)
    changes.push(
      '第 ' + singleCars.join('、') + ' 天已逐段列出用车，未重复添加市内专车。',
    );
  if (possibleDuplicates.length)
    changes.push(
      '第 ' +
        possibleDuplicates.join('、') +
        ' 天有多段同城用车，请核对是否重复。',
    );
  if (roomChanges.length)
    changes.push(
      '第 ' +
        [...new Set(roomChanges)].join('、') +
        ' 天的房型或早餐已改，请核对需求摘要。',
    );
  if (addedCars.length)
    changes.push(
      '按全程用车要求，已补入第 ' +
        addedCars.join('、') +
        ' 天的市内专车，请核对',
    );
  for (const [text, days] of changed) {
    changes.push('第 ' + days.join('、') + ' 天，' + text);
  }
  if (filledRooms.length)
    changes.push(
      '按来信填写了第 ' + filledRooms.join('、') + ' 天的' + room + '。',
    );
  if (checked.size)
    changes.push(
      '已按明确的星级要求填写第 ' + [...checked].join('、') + ' 天的酒店档次',
    );
  for (const [old, values] of oldNames) {
    if (!f.requirements?.includes(old)) continue;
    const [next] = values;
    if (
      values.size === 1 &&
      next &&
      patch?.requirements === undefined &&
      !next.includes(old)
    ) {
      f.requirements = f.requirements.replaceAll(old, () => next);
      changes.push('需求摘要已同步改为「' + next + '」');
    } else if (!next?.includes(old)) {
      stale.add(old);
    }
  }
  const hotelConflicts = [...stale].filter(
    (name) =>
      !currentNames.has(name) &&
      f.requirements?.includes(name) &&
      ![...currentNames].some(
        (current) =>
          current.includes(name) &&
          f.requirements?.replaceAll(current, '').includes(name) === false,
      ),
  );
  for (const name of hotelConflicts)
    issues.push('需求摘要仍有「' + name + '」，请核对酒店名称');
  const origin =
    patch?.country === undefined && previous.country === undefined
      ? introducedCountry(source)
      : undefined;
  return { changes, issues, tier, hotelConflicts, modelDays, localCar, origin };
}

// Keep a single timeline for the preview and the saved itinerary. A visit in the
// departure city can precede intercity transport, unlike a visit at the destination.
export function arrangeEvents(
  day: Day,
  depart: string,
  visits: { id: string; city?: string }[],
  legs: { id: string; fromCityId: string; toCityId: string }[],
) {
  const events = [
    ...legs.map((leg, i) => ({
      id: leg.id,
      field: day.transport[i],
      leg,
      city: undefined,
    })),
    ...visits.map((visit, i) => ({
      id: visit.id,
      field: day.visits[i],
      leg: undefined,
      city: visit.city,
    })),
  ];
  const specified =
    events.every((e) => e.field.order !== undefined) &&
    new Set(events.map((e) => e.field.order)).size === events.length;
  if (specified) events.sort((a, b) => a.field.order! - b.field.order!);
  else {
    const position = (e: (typeof events)[number]) => {
      if (e.leg)
        return (
          legs.indexOf(e.leg) * 2 +
          (day.transport[legs.indexOf(e.leg)].dropoff ? 2 : 0)
        );
      const leave = legs.findIndex(
        (l) => l.fromCityId === e.city && l.toCityId !== e.city,
      );
      return leave < 0 ? legs.length * 2 - 1 : leave * 2 - 1;
    };
    events.sort((a, b) => position(a) - position(b));
  }
  const reached = new Set([depart]);
  const left = new Set<string>();
  let conflict = false;
  for (const [i, e] of events.entries()) {
    e.field.order = i + 1;
    const city = e.leg?.fromCityId ?? e.city;
    if (
      city &&
      (left.has(city) ||
        (!reached.has(city) &&
          legs.some((l) => l.toCityId === city && l.fromCityId !== city)))
    )
      conflict = true;
    if (e.leg) {
      const { fromCityId, toCityId } = e.leg;
      if (fromCityId !== toCityId) left.add(fromCityId);
      left.delete(toCityId);
      reached.add(toCityId);
    }
  }
  return { ids: events.map((e) => e.id), conflict };
}
