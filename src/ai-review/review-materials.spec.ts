import { Test } from '@nestjs/testing';
import {
  ReviewMaterials,
  type ImageProgress,
  type Material,
} from './review-materials';
import { MailService } from '../mail/mail.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { WhatsappDocuments } from '../media/media.whatsapp-documents';
import { MediaConfig } from '../media/media.config';

it('serializes image reads across reviews and releases its slot after extraction fails', async () => {
  const module = await Test.createTestingModule({
    providers: [
      ReviewMaterials,
      ...[MailService, WhatsappService, WhatsappDocuments, MediaConfig].map(
        (provide) => ({ provide, useValue: {} }),
      ),
    ],
  }).compile();
  const service = module.get(ReviewMaterials);
  const base: Material = {
    source: 'fixture',
    channel: 'email',
    threadId: 'thread',
    messageId: 'msg',
    at: '2026-12-01',
    speaker: '客户',
    text: '',
  };
  let enter!: () => void, release!: () => void, queued!: () => void;
  const started = new Promise<void>((r) => {
    enter = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const waiting = new Promise<void>((r) => {
    queued = r;
  });
  const reads: string[] = [];
  const make = (id: string) => ({
    rows: [],
    stamp: id,
    files: [
      {
        base,
        name: id + '.png',
        image: true,
        identity: id,
        read: async () => {
          reads.push(id);
          if (id === 'first') {
            enter();
            await gate;
          }
          throw new Error('fixture missing');
        },
      },
    ],
  });
  const observed: ImageProgress[] = [];
  try {
    const first = service.extract(make('first'), () => Promise.resolve());
    await started;
    const second = service.extract(make('second'), (p) => {
      observed.push(p);
      if (p.state === 'queued') queued();
      return Promise.resolve();
    });
    await waiting;
    expect(reads).toEqual(['first']);
    expect(observed.map((p) => p.state)).toEqual(['queued']);
    release();
    await Promise.all([first, second]);
    expect(reads).toEqual(['first', 'second']);
    expect(observed.map((p) => p.state)).toEqual([
      'queued',
      'recognizing',
      'done',
    ]);
    expect(observed.at(-1)).toEqual({
      state: 'done',
      total: 1,
      processed: 1,
      failed: 1,
    });
  } finally {
    release();
    await module.close();
  }
});
