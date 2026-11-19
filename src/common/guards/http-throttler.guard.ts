import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Global rate limiter for HTTP routes. `@Throttle()` on a handler overrides the default
 * (100/min per IP); registering ThrottlerModule alone does nothing without this guard.
 *
 * WebSocket (Socket.IO) contexts are skipped — the stock guard assumes an HTTP request/
 * response pair and would throw on gateway events.
 */
@Injectable()
export class HttpThrottlerGuard extends ThrottlerGuard {
  canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return Promise.resolve(true);
    return super.canActivate(context);
  }
}
