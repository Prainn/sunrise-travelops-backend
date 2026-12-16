import { GuestReplyRemindersService } from './guest-reply-reminders.service';
import type {
  DataSource,
  EntityManager,
  TransactionCommitEvent,
} from 'typeorm';
import type { FeishuService } from '../feishu/feishu.service';
import { InquiryRemindersService } from '../inquiries/inquiry-reminders.service';
import { LedgerNotificationsService } from '../ledgers/ledger-notifications.service';
import { MailNotificationsService } from '../mail/mail-notifications.service';
import { WhatsappNotificationsService } from '../whatsapp/whatsapp-notifications.service';
import { NotificationDigestsService } from './notification-digests.service';
import { NotificationPoller, wakeAfterCommit } from './notification-poller';

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

function database() {
  return { subscribers: [] } as unknown as DataSource;
}

test('idle workers respect their individual intervals and stop cleanly', async () => {
  const db = database();
  const feishu = { configured: true } as FeishuService;
  const workers = [
    new WhatsappNotificationsService(db, feishu),
    new MailNotificationsService(db, feishu),
    new LedgerNotificationsService(db, feishu),
    new NotificationDigestsService(db, feishu),
    new InquiryRemindersService(db, feishu),
    new GuestReplyRemindersService(db, feishu),
  ];
  const drains = workers.map((worker) =>
    jest.spyOn(worker, 'drain').mockResolvedValue(false),
  );
  workers.forEach((worker) => worker.onModuleInit());
  await jest.advanceTimersByTimeAsync(4999);
  expect(drains.every((d) => !d.mock.calls.length)).toBe(true);
  await jest.advanceTimersByTimeAsync(55001);
  expect(drains.map((d) => d.mock.calls.length)).toEqual([12, 6, 4, 2, 1, 0]);
  await jest.advanceTimersByTimeAsync(240000);
  expect(drains[5]).toHaveBeenCalledTimes(1);
  await Promise.all(workers.map((worker) => worker.onModuleDestroy()));
  expect(db.subscribers).toHaveLength(0);
  expect(jest.getTimerCount()).toBe(0);
});

test('only the matching channel wakes once after outer commit, never on rollback', async () => {
  const db = database();
  const runner = { isTransactionActive: true };
  const manager = { connection: db, queryRunner: runner } as EntityManager;
  const event = { queryRunner: runner } as TransactionCommitEvent;
  const drain = jest.fn().mockResolvedValue(false);
  const poller = new NotificationPoller(10000, drain, jest.fn(), 'mail');
  poller.start(db);
  wakeAfterCommit(manager, 'mail');
  poller.afterTransactionCommit(event);
  await jest.advanceTimersByTimeAsync(10);
  expect(drain).not.toHaveBeenCalled();
  runner.isTransactionActive = false;
  poller.afterTransactionRollback(event);
  wakeAfterCommit(manager, 'whatsapp');
  poller.afterTransactionCommit(event);
  await jest.advanceTimersByTimeAsync(10);
  expect(drain).not.toHaveBeenCalled();
  runner.isTransactionActive = true;
  wakeAfterCommit(manager, 'mail');
  wakeAfterCommit(manager, 'mail');
  runner.isTransactionActive = false;
  poller.afterTransactionCommit(event);
  await jest.advanceTimersByTimeAsync(1);
  expect(drain).toHaveBeenCalledTimes(1);
  await poller.stop();
});

test('a throttled digest continues in one second, then sleeps after an empty check', async () => {
  const query = jest
    .fn()
    .mockResolvedValueOnce([{ ok: true }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ throttled: true }])
    .mockResolvedValueOnce([{ ok: true }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([]);
  const transaction = jest.fn(
    (run: (m: { query: typeof query }) => Promise<unknown>) => run({ query }),
  );
  const service = new NotificationDigestsService(
    { transaction } as unknown as DataSource,
    {} as FeishuService,
  );
  service.onModuleInit();
  await jest.advanceTimersByTimeAsync(30999);
  expect(transaction).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(transaction).toHaveBeenCalledTimes(2);
  await jest.advanceTimersByTimeAsync(29999);
  expect(transaction).toHaveBeenCalledTimes(2);
  await service.onModuleDestroy();
});

test('requests during a slow pass coalesce and shutdown waits without rescheduling', async () => {
  let finish!: (busy: boolean) => void;
  const drain = jest.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const poller = new NotificationPoller(5000, drain, jest.fn());
  poller.start();
  await jest.advanceTimersByTimeAsync(5000);
  poller.request();
  poller.request();
  await jest.advanceTimersByTimeAsync(20000);
  expect(drain).toHaveBeenCalledTimes(1);
  finish(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(drain).toHaveBeenCalledTimes(2);
  const stopped = poller.stop();
  finish(true);
  await stopped;
  expect(jest.getTimerCount()).toBe(0);
});
