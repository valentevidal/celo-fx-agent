/**
 * Minimal fake Telegraf bot + ctx for behavioral tests. registerXxxHandlers()
 * functions only call bot.on/command/action/start to register callbacks —
 * this records them instead of connecting to Telegram, so tests can invoke
 * the real handler functions directly.
 */

export interface FakeReply {
  text: string;
  extra?: any;
}

export interface FakeCtx {
  chat: { id: number };
  from: { id: number; username?: string };
  message?: {
    text?: string;
    document?: {
      file_id: string;
      file_name?: string;
      mime_type?: string;
      file_size?: number;
    };
    photo?: Array<{
      file_id: string;
      file_size?: number;
      width?: number;
      height?: number;
    }>;
  };
  botInfo: { username: string };
  telegram: {
    getFileLink(fileId: string): Promise<URL>;
  };
  match?: RegExpMatchArray;
  replies: FakeReply[];
  reply(text: string, extra?: any): Promise<any>;
  editMessageText(text: string, extra?: any): Promise<any>;
  answerCbQuery(text?: string): Promise<any>;
  sendChatAction(action: string): Promise<any>;
}

export function createCtx(opts: {
  chatId?: number;
  text?: string;
  botUsername?: string;
} = {}): FakeCtx {
  const replies: FakeReply[] = [];
  const ctx: FakeCtx = {
    chat: { id: opts.chatId ?? 1 },
    from: { id: opts.chatId ?? 1 },
    botInfo: { username: opts.botUsername ?? 'settleysendbot' },
    telegram: {
      getFileLink: async (fileId: string) => new URL(`https://telegram.test/file/${fileId}`),
    },
    replies,
    reply: async (text: string, extra?: any) => {
      replies.push({ text, extra });
      return { message_id: replies.length };
    },
    editMessageText: async (text: string, extra?: any) => {
      replies.push({ text, extra });
      return { message_id: replies.length };
    },
    answerCbQuery: async () => undefined,
    sendChatAction: async () => undefined,
  };
  if (opts.text !== undefined) ctx.message = { text: opts.text };
  return ctx;
}

export function lastReplyText(ctx: FakeCtx): string {
  return ctx.replies[ctx.replies.length - 1]?.text ?? '';
}

export function allReplyText(ctx: FakeCtx): string {
  return ctx.replies.map((r) => r.text).join('\n');
}

type Handler = (ctx: any) => Promise<void> | void;

export function createFakeBot() {
  const onHandlers = new Map<string, Handler>();
  const commandHandlers = new Map<string, Handler>();
  const actionHandlers: Array<{ matcher: string | RegExp; handler: Handler }> = [];
  let startHandler: Handler | undefined;

  const bot: any = {
    on(event: string, handler: Handler) {
      onHandlers.set(event, handler);
      return bot;
    },
    command(name: string, handler: Handler) {
      commandHandlers.set(name, handler);
      return bot;
    },
    action(matcher: string | RegExp, handler: Handler) {
      actionHandlers.push({ matcher, handler });
      return bot;
    },
    start(handler: Handler) {
      startHandler = handler;
      return bot;
    },
  };

  async function triggerText(ctx: FakeCtx): Promise<void> {
    const handler = onHandlers.get('text');
    if (!handler) throw new Error('No text handler registered');
    await handler(ctx);
  }

  async function triggerDocument(ctx: FakeCtx): Promise<void> {
    const handler = onHandlers.get('document');
    if (!handler) throw new Error('No document handler registered');
    await handler(ctx);
  }

  async function triggerPhoto(ctx: FakeCtx): Promise<void> {
    const handler = onHandlers.get('photo');
    if (!handler) throw new Error('No photo handler registered');
    await handler(ctx);
  }

  async function triggerCommand(name: string, ctx: FakeCtx): Promise<void> {
    const handler = commandHandlers.get(name);
    if (!handler) throw new Error(`No command handler registered for /${name}`);
    await handler(ctx);
  }

  async function triggerAction(name: string, ctx: FakeCtx): Promise<void> {
    for (const { matcher, handler } of actionHandlers) {
      if (typeof matcher === 'string') {
        if (matcher === name) {
          await handler(ctx);
          return;
        }
      } else {
        const m = name.match(matcher);
        if (m) {
          (ctx as any).match = m;
          await handler(ctx);
          return;
        }
      }
    }
    throw new Error(`No action handler matched "${name}"`);
  }

  async function triggerStart(ctx: FakeCtx): Promise<void> {
    if (!startHandler) throw new Error('No start handler registered');
    await startHandler(ctx);
  }

  return { bot, triggerText, triggerDocument, triggerPhoto, triggerCommand, triggerAction, triggerStart };
}
