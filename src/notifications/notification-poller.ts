import type {
  DataSource,
  EntityManager,
  EntitySubscriberInterface,
  QueryRunner,
  TransactionCommitEvent,
  TransactionRollbackEvent,
} from 'typeorm';

type Channel = 'mail' | 'whatsapp';

// The database queue remains authoritative. Only wake the worker in the
// process that committed the delivery, without waiting for Feishu in the request.
export function wakeAfterCommit(manager: EntityManager, channel: Channel) {
  for (const subscriber of manager.connection.subscribers) {
    if (
      subscriber instanceof NotificationPoller &&
      subscriber.channel === channel
    )
      subscriber.request(manager.queryRunner);
  }
}

export class NotificationPoller implements EntitySubscriberInterface {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = true;
  private requested = false;
  private readonly pending = new WeakSet<QueryRunner>();
  private db?: DataSource;

  constructor(
    private readonly idleMs: number,
    // A full batch or an active digest needs another pass in one second.
    private readonly drain: () => Promise<boolean>,
    private readonly onError: () => void,
    readonly channel?: Channel,
  ) {}

  start(db?: DataSource) {
    if (!this.stopped) return;
    this.stopped = false;
    this.requested = false;
    this.db = db;
    db?.subscribers.push(this);
    this.schedule(this.idleMs);
  }

  request(runner?: QueryRunner) {
    if (runner?.isTransactionActive) {
      this.pending.add(runner);
      return;
    }
    if (this.requested || this.stopped) return;
    this.requested = true;
    if (!this.running) this.schedule(0);
  }

  afterTransactionCommit({ queryRunner }: TransactionCommitEvent) {
    if (!queryRunner.isTransactionActive && this.pending.delete(queryRunner))
      this.request();
  }

  afterTransactionRollback({ queryRunner }: TransactionRollbackEvent) {
    if (!queryRunner.isTransactionActive) this.pending.delete(queryRunner);
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.requested = false;
      this.running = this.drain()
        .catch(this.onError)
        .then((busy) => {
          this.running = undefined;
          this.schedule(this.requested ? 0 : busy ? 1000 : this.idleMs);
        });
    }, delay);
    this.timer.unref();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    const subscribers = this.db?.subscribers;
    const index = subscribers?.indexOf(this) ?? -1;
    if (subscribers && index >= 0) subscribers.splice(index, 1);
    await this.running;
  }
}
