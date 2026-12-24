import { callContext } from '../../ai-review/call-meter';
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable } from 'rxjs';

@Injectable()
export class HttpLogContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      const http = context.switchToHttp();
      const request = http.getRequest<Request>();
      const response = http.getResponse<Response>();
      response.locals.httpLogSource = {
        context: context.getClass().name,
        handler: context.getHandler().name,
        params: request.params,
        query:
          context.getClass().name.startsWith('Whatsapp') ||
          context.getClass().name === 'AssistantController'
            ? undefined
            : request.query,
        body: [
          'TripCardsController',
          'GuestTripController',
          'AssistantController',
          'InspectionAlertController',
          'OperationLogsController',
          'WhatsappController',
          'WhatsappAssistantController',
          'WhatsappIngressController',
        ].includes(context.getClass().name)
          ? undefined
          : (request.body as unknown),
      };
      const handler = context.getHandler().name;
      const feature: Record<string, string> = {
        ReviewController:
          handler === 'startLanguage'
            ? 'language'
            : handler === 'check'
              ? 'check'
              : 'review',
        WhatsappAssistantController:
          handler === 'translate' ? 'translation' : 'suggestion',
        TripCardsController: 'tripCard',
      };
      const name = feature[context.getClass().name];
      if (name)
        return new Observable((subscriber) =>
          callContext.run(
            {
              feature: name,
              userId: (request as Request & { user?: { id: string } }).user?.id,
            },
            () => next.handle().subscribe(subscriber),
          ),
        );
    }
    return next.handle();
  }
}
