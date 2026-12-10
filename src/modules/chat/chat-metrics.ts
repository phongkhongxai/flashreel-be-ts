import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { tap } from 'rxjs';

@Injectable()
export class ChatMetrics implements NestInterceptor {
  private readonly logger = new Logger(ChatMetrics.name);

  intercept(context: ExecutionContext, next: CallHandler) {
    const start = performance.now();
    const operation = context.getHandler().name;
    const record = (outcome: 'success' | 'error') => {
      const durationMs = Math.round(performance.now() - start);
      this.logger.log({ operation, durationMs, outcome });
    };
    return next
      .handle()
      .pipe(
        tap({
          complete: () => record('success'),
          error: () => record('error'),
        }),
      );
  }
}
