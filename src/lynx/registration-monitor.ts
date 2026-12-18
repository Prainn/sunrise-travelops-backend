import {
  Injectable,
  Logger,
  NestMiddleware,
  OnModuleDestroy,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

function emptyWindow() {
  return { requests: 0, conflicts: 0, throttled: 0, invalid: 0, errors: 0 };
}

// Observe the final response, including rejections by the global throttle guard.
@Injectable()
export class RegistrationMonitor implements NestMiddleware, OnModuleDestroy {
  private readonly logger = new Logger(RegistrationMonitor.name);
  private counts = emptyWindow();
  private timer?: NodeJS.Timeout;

  use(_req: Request, res: Response, next: NextFunction) {
    res.once('finish', () => {
      this.timer ??= setTimeout(() => this.flush(), 60_000).unref();
      const c = this.counts;
      c.requests++;
      if (res.statusCode === 409) c.conflicts++;
      else if (res.statusCode === 429) c.throttled++;
      else if (res.statusCode >= 500) c.errors++;
      else if (res.statusCode >= 400) c.invalid++;
    });
    next();
  }

  private flush() {
    this.timer = undefined;
    const c = this.counts;
    this.counts = emptyWindow();
    if (
      c.conflicts ||
      c.throttled ||
      c.errors ||
      c.invalid >= 10 ||
      c.requests >= 120
    )
      this.logger.warn({ event: 'whatsapp_registration_anomaly', ...c });
  }

  onModuleDestroy() {
    clearTimeout(this.timer);
    this.flush();
  }
}
