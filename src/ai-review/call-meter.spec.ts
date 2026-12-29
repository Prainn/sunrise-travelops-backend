import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Reflector } from '@nestjs/core';
import { measured, MeterFeature } from './call-meter';
import { WhatsappAssistantController } from './whatsapp-assistant.controller';
import { ReviewController } from './review.controller';
import { TripCardsController } from '../trip-cards/trip-cards.controller';

describe('AI 用量记录', () => {
  it('按接口声明区分语言、审查、WhatsApp 和行程卡用量', () => {
    const reflector = new Reflector();
    const declared = (target: object) =>
      Object.fromEntries(
        Object.entries(Object.getOwnPropertyDescriptors(target)).flatMap(
          ([key, descriptor]) => {
            const handler: unknown = descriptor.value;
            if (typeof handler !== 'function') return [];
            const feature = reflector.get(MeterFeature, handler);
            return feature ? [[key, feature]] : [];
          },
        ),
      );
    expect(declared(ReviewController.prototype)).toEqual({
      startLanguage: 'language',
      check: 'check',
      submitDocument: 'review',
      start: 'review',
    });
    expect(declared(WhatsappAssistantController.prototype)).toEqual({
      suggest: 'suggestion',
      translate: 'translation',
    });
    expect(declared(TripCardsController.prototype)).toEqual({
      generate: 'tripCard',
      publish: 'tripCard',
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it('连接中断后沿用同一调用编号补记，不重发供应商请求', async () => {
    const db = new DataSource({ type: 'postgres' });
    const write = jest
      .spyOn(db, 'query')
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce([]);
    const response = { usage: null, content: 'answer' };
    const run = jest.fn().mockResolvedValue(response);
    expect(await measured(db, 'test', { feature: 'assistant' }, run)).toBe(
      response,
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
  });
  it('补记仍失败时保留原始结果与错误，告警不含模型正文', async () => {
    const db = new DataSource({ type: 'postgres' });
    jest.spyOn(db, 'query').mockRejectedValue(new Error('storage'));
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const response = { usage: { total: 27 }, content: 'private text' };
    const call = { feature: 'knowledge' };
    expect(
      await measured(db, 'test', call, () => Promise.resolve(response)),
    ).toBe(response);
    const failure = new Error('private error');
    await expect(
      measured(db, 'test', call, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'success',
        usage: { total: 27 },
      }),
    );
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failure' }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });
});
