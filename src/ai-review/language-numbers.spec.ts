import { numberDifference } from './language-numbers';

describe('WhatsApp 单条消息数字核对', () => {
  it('序号紧接日期、月份、英文数量和重复的日号', () => {
    expect(
      numberDifference(
        '关于2段动车：\n1.一等座不足4张，购买二等座\n2.尽量安排2个靠窗座位\n3.12月29日提前30-60分钟\n22号导游，22号确认',
        'For the two train journeys:\n1) Fewer than four first-class tickets remain. Book second class.\n2) Try for two window seats.\n3. On December 29, arrive 30–60 minutes early.\nGuide on the 22nd, confirm on the 22nd.',
      ),
    ).toBeNull();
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
    expect(numberDifference(input, result)).toBeNull(),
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
    expect(numberDifference(input, result)).not.toBeNull(),
  );
});
