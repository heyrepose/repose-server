import {
  Logger,
  UsePipes,
  ValidationPipe,
  forwardRef,
  Inject,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import type { AppConfig } from '../../config/configuration';
import {
  extractSocketToken,
  resolveJwtVerifyOptions,
} from '../../common/auth/jwt-verify.util';
import { AuthEvents } from '../auth/auth.events';
import type { JwtPayload } from '../auth/strategies/jwt.strategy';
import { TokensService } from '../auth/tokens.service';
import { ChatService } from './chat.service';
import {
  SocketReadDto,
  SocketSendMessageDto,
  SocketSubscribeDto,
} from './dto/chat.dto';

const SENDS_PER_MINUTE = 30;

@WebSocketGateway({
  namespace: '/chat',
  cors: { origin: true, credentials: true },
})
export class ChatGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(ChatGateway.name);

  @WebSocketServer()
  server!: Namespace;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly tokens: TokensService,
    @Inject(forwardRef(() => ChatService))
    private readonly chat: ChatService,
  ) {}

  afterInit(server: Namespace): void {
    server.use((client, next) => {
      this.authenticate(client).then(
        () => next(),
        (err: Error) => {
          this.logger.debug(`Socket auth failed: ${err.message}`);
          next(new Error('Invalid or expired token'));
        },
      );
    });
  }

  /** Same rules as the REST guard, revoked tokens included. */
  private async authenticate(client: Socket): Promise<void> {
    // Browsers always send Origin; the mobile app sends none.
    const origin = client.handshake.headers.origin;
    const allowed = this.config
      .get('CORS_ORIGINS', { infer: true })
      .split(',')
      .map((o) => o.trim().replace(/\/$/, ''));
    if (origin && !allowed.includes(origin)) throw new Error('origin not allowed');

    const token = extractSocketToken(client.handshake);
    if (!token) throw new Error('missing access token');

    const opts = resolveJwtVerifyOptions(this.config);
    const payload = await this.jwt.verifyAsync<JwtPayload>(token, {
      secret: opts.secret,
      algorithms: opts.algorithms,
    });
    if (!payload?.sub || payload.typ) throw new Error('not a shop token');

    // Fails open on a Redis outage, like JwtStrategy.
    const revoked = await this.tokens
      .isAccessTokenRevoked(payload.sub, payload.iat)
      .catch(() => false);
    if (revoked) throw new Error('token revoked');

    client.data.userId = payload.sub;
  }

  async handleConnection(client: Socket): Promise<void> {
    await client.join(`user:${client.data.userId as string}`);
  }

  @OnEvent(AuthEvents.AccessRevoked)
  onAccessRevoked({ userId }: { userId: string }): void {
    this.server?.in(`user:${userId}`).disconnectSockets(true);
  }

  handleDisconnect(client: Socket): void {
    const userId = client.data?.userId as string | undefined;
    if (userId) {
      this.logger.debug(`Socket disconnected user=${userId} sid=${client.id}`);
    }
  }

  private readonly sends = new Map<string, number[]>();

  /** The same ceiling as sending over REST. */
  private assertSendRate(userId: string): void {
    const now = Date.now();
    const recent = (this.sends.get(userId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= SENDS_PER_MINUTE) {
      throw new WsException('Too many messages. Please wait a moment.');
    }
    this.sends.set(userId, [...recent, now]);
  }

  emitToUser(userId: string, event: string, payload: unknown): void {
    if (!this.server) return;
    this.server.to(`user:${userId}`).emit(event, payload);
  }

  isUserOnline(userId: string): boolean {
    const room = this.server?.adapter.rooms.get(`user:${userId}`);
    return !!room && room.size > 0;
  }

  /** Once per socket, even for one that is in the chat room and a user room. */
  emitMessage(
    message: { conversationId: string },
    participantIds: string[],
  ): void {
    this.server
      ?.to([
        `conversation:${message.conversationId}`,
        ...participantIds.map((id) => `user:${id}`),
      ])
      .emit('message:new', message);
  }

  @SubscribeMessage('conversation:subscribe')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async onSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: SocketSubscribeDto,
  ) {
    const userId = client.data.userId as string;
    await this.chat.requireParticipant(userId, dto.conversationId);
    await client.join(`conversation:${dto.conversationId}`);
    return { ok: true, conversationId: dto.conversationId };
  }

  @SubscribeMessage('message:send')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async onSend(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: SocketSendMessageDto,
  ) {
    const userId = client.data.userId as string;
    this.assertSendRate(userId);
    const { message, recipientId, senderName } = await this.chat.createMessage(
      userId,
      dto.conversationId,
      { body: dto.body, attachmentUrl: dto.attachmentUrl },
    );

    this.emitMessage(message, [recipientId, userId]);

    if (!this.isUserOnline(recipientId)) {
      await this.chat.notifyOfflineRecipient(
        recipientId,
        senderName,
        dto.conversationId,
      );
    }

    return message;
  }

  @SubscribeMessage('message:read')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async onRead(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: SocketReadDto,
  ) {
    const userId = client.data.userId as string;
    await this.chat.markReadUpTo(userId, dto.conversationId, dto.upToMessageId);
    const ack = {
      conversationId: dto.conversationId,
      readerId: userId,
      upToMessageId: dto.upToMessageId,
    };
    this.server.to(`conversation:${dto.conversationId}`).emit('message:read_ack', ack);
    return ack;
  }

  @SubscribeMessage('typing:start')
  onTypingStart(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: string },
  ) {
    this.relayTyping(client, 'typing:start', body?.conversationId);
  }

  @SubscribeMessage('typing:stop')
  onTypingStop(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: string },
  ) {
    this.relayTyping(client, 'typing:stop', body?.conversationId);
  }

  /** Joining the room already proved membership, so typing needs no query. */
  private relayTyping(
    client: Socket,
    event: 'typing:start' | 'typing:stop',
    conversationId?: string,
  ): void {
    const room = `conversation:${conversationId}`;
    if (!conversationId || !client.rooms.has(room)) return;
    client
      .to(room)
      .emit(event, { conversationId, userId: client.data.userId as string });
  }
}
