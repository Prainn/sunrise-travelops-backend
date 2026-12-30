import { z } from 'zod';
import { consecutiveServiceDays } from '../website/website-service-dates';
import type { Fields } from './form-preview';

export const entryPrompt = `任务：和计调一起填写询盘和行程。根据已有资料，直接向计调询问填表还缺的必要信息。
输入：summary 是历史摘要，messages 是按时间排列的对话，user 是计调，assistant 是助手。hasCustomerName 表示本地已有称呼。询盘需要客户称呼、客源国家或地区、服务日期或天数、客户需求。行程草稿可按已有安排填写。
输出：JSON {language:回复语言 zh 或 en, questions:给计调的问题数组}，没有问题时返回空数组。`;

export const entryFields = z.object({
  language: z.enum(['zh', 'en']),
  questions: z.array(z.string()),
});

export function entryReply({
  language,
  questions,
}: z.infer<typeof entryFields>) {
  return questions.length
    ? questions.join('\n')
    : language === 'en'
      ? 'You can preview the form now.'
      : '可以预览表单了。';
}

// Only first-pass model dates are normalized. Explicit manual selections and
// calendars inherited from an existing inquiry retain their original mode.
export function normalizeServiceDates(f: Fields) {
  if (!f.serviceDates?.length) return;
  const dates = [...f.serviceDates].sort();
  if (
    (f.plannedDays && f.plannedDays !== dates.length) ||
    (f.startDate && f.startDate !== dates[0]) ||
    !dates.every((_, i) => !i || consecutiveServiceDays(dates, i + 1))
  )
    return;
  f.startDate = dates[0];
  f.plannedDays = dates.length;
  f.serviceDates = null;
}
