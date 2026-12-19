// The AI chat, run by pi (https://github.com/earendil-works/pi).
//
// pi owns the conversation: the tool loop, retries, summarizing old messages and
// saving chats to disk. This file tells it about stories: which tools it has,
// what goes into each request, and how its events become the chat panel's stream.
//
// Chats are saved as .jsonl files in a hidden .chats folder inside the story folder.
process.env.PI_OFFLINE ??= '1'; // no update checks or model list downloads from pi.dev

import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from 'ai';
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type SessionEntry, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { InMemoryCredentialStore, normalizeContext, retryAssistantCall, type Model } from '@earendil-works/pi-ai';
import { Hono } from 'hono';
import path from 'node:path';
import { clipTokens, estimateTokens, windowChapter } from './context';
import { splitThoughts, ThoughtFilter } from './thoughts';
import { READS, storyTools, type OpenChapter, type StoryFiles } from './tools';

export type ChatConfig = StoryFiles & {
  baseUrl: string;
  model: string;
  apiKey: string;
  /** The model's context window, in tokens. */
  contextTokens: number;
  /** Tokens kept free for the reply, including hidden thinking. */
  reserveTokens: number;
  root: () => string;
  bible: () => Promise<{ name: string; text: string } | null>;
};
type Part = Record<string, any>;
type Msg = Record<string, any>;
type Decisions = Record<string, 'accepted' | 'rejected'>;

const INSTRUCTIONS = `You are a writing partner inside a fiction editor. The author is working on the chapter shown below.

The chapter is given as numbered blocks like [b12] <p>…</p>. To change the text, call the tools; every call becomes a suggestion the author accepts or rejects in the editor.
- Never paste a rewritten paragraph into your reply when it is meant for the document: use replace_block or insert_after instead.
- Change only what was asked. Keep the author's voice, tense, point of view and language (if the story is in Thai, write Thai).
- Use only these tags in html: p, h1, h2, h3, em, strong, blockquote, ul, ol, li. One <p> per paragraph, never <br>. A scene break is <p class="break">* * *</p>.
- Prefer several small suggestions over one huge one. To write new text after the cursor, use insert_after with the cursor's block id.
- When text is selected and the author asks to change "this" or "the selection", change only the selected words. replace_block replaces the whole block, so its html must repeat the rest of that block unchanged.
- For questions, feedback or brainstorming, just answer in plain text without calling tools.
- After suggesting edits, reply with one or two short sentences saying what you suggested. No markdown headings.`;

const SUMMARY_PROMPT = `You keep notes for an AI writing partner that helps an author with a fiction chapter. Update the notes with the new part of the conversation, so the partner can carry on without seeing it.
Keep: what the author asked for and their wishes about style and voice; decisions about characters, plot, setting and tone; which passages were changed and whether suggestions were accepted or rejected; ideas and questions still open.
Drop: small talk and the exact wording of long passages.
Write short bullet points, at most 200 words, in the language the author writes in. Reply with the notes only.`;

const MAX_TURNS = 8; // a model stuck calling tools is told to answer after this many

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.filter((p: Part) => p.type === 'text').map((p: Part) => p.text).join('\n') : '';
const stripTags = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

/** Turn provider errors into one readable line. */
function friendlyError(e: unknown): string {
  let msg = (e as Error)?.message || String(e);
  const status = Number(/\b(4\d\d|5\d\d)\b/.exec(msg)?.[1]);
  const inner = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(msg)?.[1];
  if (inner) { try { msg = JSON.parse(`"${inner}"`); } catch {} }
  if (status === 429 || status === 503 || status === 529) return `The model is busy or rate-limited right now. Wait a moment and try again. (${msg})`;
  if (status === 401 || status === 403) return `The API key was refused. Check AI_API_KEY in .env. (${msg})`;
  if (status === 404) return `Model not found: check AI_MODEL in .env. (${msg})`;
  if (/ECONNREFUSED|fetch failed|connection error/i.test(msg)) return `Can't reach the AI server. Is it running? Check AI_BASE_URL in .env. (${msg})`;
  return msg;
}

/** What the open chapter looks like right now. Sent with every request, never saved in the chat. */
type Scene = OpenChapter & { context: string; partial: boolean };
type Chat = { id: string; root: string; session: AgentSession; settings: SettingsManager; scene: Scene; turns: number; summaryError: string };

export async function createChat(cfg: ChatConfig) {
  const app = new Hono();
  app.onError((err, c) => c.json({ error: err.message }, 400));

  const BUDGET = Math.max(1024, cfg.contextTokens - cfg.reserveTokens);
  const MAX_OUT = cfg.contextTokens >= 32768 ? Math.max(cfg.reserveTokens, Math.min(16384, Math.round(cfg.contextTokens / 4))) : cfg.reserveTokens;

  // pi always keeps 4096 tokens clear of the context limit when it sets max_tokens. With an
  // 8K model that leaves nothing for the reply (max_tokens: 1), so tell pi the window is that much
  // bigger and reserve the same amount again: it still summarizes at exactly BUDGET.
  const PI_MARGIN = 4096;
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  runtime.registerProvider('story', {
    name: 'story', baseUrl: cfg.baseUrl, api: 'openai-completions', apiKey: 'none',
    models: [{
      id: cfg.model, name: cfg.model, reasoning: false, input: ['text'],
      contextWindow: cfg.contextTokens + PI_MARGIN, maxTokens: MAX_OUT,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: 'max_tokens', supportsStrictMode: false },
    }],
  });
  if (cfg.apiKey) await runtime.setRuntimeApiKey('story', cfg.apiKey);
  const model = runtime.getModel('story', cfg.model) as Model<any>;
  if (!model) throw new Error(`pi could not set up the model ${cfg.model}`);

  const tools = storyTools(cfg, Math.round(BUDGET * 0.3));
  const NO_CHAPTER: Scene = { blocks: '', changed: new Set(), context: '', partial: false };
  const ALL_TOOLS = tools(() => NO_CHAPTER).map((t) => t.name);
  const toolTokens = (names: string[]) =>
    estimateTokens(JSON.stringify(tools(() => NO_CHAPTER).filter((t) => names.includes(t.name)).map((t) => [t.name, t.description, t.parameters])));

  // ---------- summaries ----------

  async function summarize(previous: string, msgs: Msg[], decisions: Decisions, signal?: AbortSignal) {
    const room = Math.max(400, BUDGET - estimateTokens(SUMMARY_PROMPT) - estimateTokens(previous) - 300);
    const chunks: string[] = [];
    let cur = '';
    for (const line of msgs.map((m) => transcript(m, decisions)).filter(Boolean).map((l) => clipTokens(l, room))) {
      if (cur && estimateTokens(`${cur}\n${line}`) > room) { chunks.push(cur); cur = ''; }
      cur = cur ? `${cur}\n${line}` : line;
    }
    if (cur) chunks.push(cur);
    let notes = previous;
    for (const chunk of chunks) {
      const text = `${notes ? `Notes so far:\n${notes}\n\n` : ''}New part of the conversation:\n${chunk}`;
      const ask = normalizeContext({ systemPrompt: SUMMARY_PROMPT, messages: [{ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }] });
      const res = await retryAssistantCall(
        () => runtime.completeSimple(model, ask, { signal, cacheRetention: 'none' }),
        { enabled: true, maxRetries: 4, baseDelayMs: 2000 }, signal,
      );
      if (res.stopReason === 'error' || res.stopReason === 'aborted') throw new Error(res.errorMessage || 'The summary was interrupted.');
      const out = splitThoughts(textOf(res.content)).trim();
      if (out) notes = clipTokens(out, Math.round(BUDGET * 0.2));
    }
    if (!notes) throw new Error('The model returned an empty summary.');
    return notes;
  }

  // ---------- hooks into pi ----------

  const hooks = (chat: () => Chat) => (pi: ExtensionAPI) => {
    pi.on('before_agent_start', () => {
      const news = undeliveredDecisions(chat().session.sessionManager);
      return {
        systemPrompt: INSTRUCTIONS,
        ...(news ? { message: { customType: 'decisions', content: news.text, display: false, details: { ids: news.ids } } } : {}),
      };
    });
    // Old turns lose their bulky parts: hidden thinking, chapter reads and long rewrites
    pi.on('context', (e) => ({ messages: slim(e.messages as Msg[]) as any }));
    // Keep <thought>…</thought> out of the saved chat
    pi.on('message_end', (e) => {
      const m = e.message as Msg;
      if (m.role !== 'assistant' || !m.content.some((p: Part) => p.type === 'text' && /<(thought|think)>/.test(p.text))) return;
      const content = m.content
        .map((p: Part) => (p.type === 'text' ? { ...p, text: splitThoughts(p.text) } : p))
        .filter((p: Part) => p.type !== 'text' || p.text.trim());
      return { message: { ...m, content } as any };
    });
    pi.on('tool_call', () => {
      if (chat().turns > MAX_TURNS) return { block: true, reason: 'That is enough tool calls for one answer. Reply to the author now, without calling tools.' };
    });
    pi.on('before_provider_request', (e) => shapeRequest(e.payload as any, chat().scene));
    pi.on('session_before_compact', async (e) => {
      const p = e.preparation;
      try {
        const msgs = [...p.messagesToSummarize, ...p.turnPrefixMessages] as Msg[];
        const summary = await summarize(p.previousSummary ?? '', msgs, decisionsOf(chat().session.sessionManager), e.signal);
        return { compaction: { summary, firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore } };
      } catch (err) {
        chat().summaryError = friendlyError(err);
        console.error('[ai] could not summarize older messages:', chat().summaryError);
        return { cancel: true };
      }
    });
  };

  /** Last step before a request leaves: add the chapter, and keep to what simple local servers accept. */
  function shapeRequest(payload: any, scene: Scene) {
    const messages: any[] = [];
    for (const m of payload.messages as any[]) {
      const flat = Array.isArray(m.content) && m.content.every((p: Part) => p.type === 'text') ? { ...m, content: textOf(m.content) } : { ...m };
      const last = messages[messages.length - 1];
      // many local chat templates refuse two author messages in a row
      if (last?.role === 'user' && flat.role === 'user' && typeof last.content === 'string' && typeof flat.content === 'string') last.content += `\n\n${flat.content}`;
      else messages.push(flat);
    }
    if (messages[0]?.role === 'system' && messages[0].content.startsWith(INSTRUCTIONS.slice(0, 60))) messages[0].content += `\n\n${scene.context}`;
    const used = estimateTokens(JSON.stringify(messages)) + estimateTokens(JSON.stringify(payload.tools ?? []));
    // our estimate runs high, so a full request still gets its whole reserve
    const free = cfg.contextTokens - Math.min(used, BUDGET);
    return { ...payload, messages, max_tokens: Math.min(MAX_OUT, free) };
  }

  // ---------- saved chats ----------

  const chats = new Map<string, Promise<Chat>>();
  const dirOf = (root: string) => path.join(root, '.chats');
  const savedChats = async () => (await SessionManager.listAll(dirOf(cfg.root()))).filter((s) => s.messageCount > 0);

  function openChat(id: string): Promise<Chat> {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id ?? '')) throw new Error('That is not a chat id');
    const root = cfg.root();
    const key = `${root}|${id}`;
    const open = chats.get(key);
    if (open) { chats.delete(key); chats.set(key, open); return open; } // most recent last
    const p = loadChat(id, root);
    chats.set(key, p);
    p.catch(() => chats.delete(key));
    // keep the few most recent ones in memory; the rest are on disk
    for (const [k, old] of [...chats].slice(0, -4)) old.then((c) => { if (c.session.isIdle) { chats.delete(k); c.session.dispose(); } }, () => {});
    return p;
  }

  async function loadChat(id: string, root: string): Promise<Chat> {
    const saved = (await savedChats()).find((s) => s.id === id);
    const manager = saved ? SessionManager.open(saved.path, dirOf(root), root) : SessionManager.create(root, dirOf(root), { id });
    const settings = SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: cfg.reserveTokens + PI_MARGIN, keepRecentTokens: Math.round(BUDGET * 0.2) },
      retry: { enabled: true, maxRetries: 4, baseDelayMs: 2000 },
    });
    let chat!: Chat;
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: dirOf(root), settingsManager: settings, systemPrompt: INSTRUCTIONS,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [hooks(() => chat)],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: root, agentDir: dirOf(root), model, thinkingLevel: 'off', modelRuntime: runtime, resourceLoader: loader,
      // Only the story tools: pi's own file tools can read and change anything on the computer
      tools: ALL_TOOLS, customTools: tools(() => chat.scene),
      sessionManager: manager, settingsManager: settings,
    });
    chat = { id, root, session, settings, scene: NO_CHAPTER, turns: 0, summaryError: '' };
    return chat;
  }

  app.get('/api/chats', async (c) =>
    c.json((await savedChats())
      .sort((a, b) => +b.modified - +a.modified)
      .map((s) => ({ id: s.id, title: (s.name || s.firstMessage).replace(/\s+/g, ' ').slice(0, 80), modified: s.modified }))));

  app.get('/api/chats/:id', async (c) => {
    const { session } = await openChat(c.req.param('id'));
    const m = session.sessionManager;
    return c.json({ messages: toUI(m.getBranch()), decisions: decisionsOf(m), compact: compactState(m) });
  });

  // Accepted or rejected suggestions: saved with the chat, and told to the AI with the next message
  app.post('/api/chats/:id/decisions', async (c) => {
    const decisions = await c.req.json<Decisions>();
    const { session } = await openChat(c.req.param('id'));
    session.sessionManager.appendCustomEntry('decision', decisions);
    return c.json({ ok: true });
  });

  // ---------- sending a message ----------

  type Body = { id: string; text: string; retry?: boolean; file?: string | null; blocks?: string; selection?: string; docKey?: number };

  function sceneOf(body: Body, bible: { name: string; text: string } | null): Scene {
    // Fixed shares of the budget, so the chat always has room left
    const blocks = body.blocks || '';
    const selection = clipTokens(body.selection || '', Math.round(BUDGET * 0.1));
    const chapter = body.file ? windowChapter(blocks, selection, Math.round(BUDGET * 0.4)) : null;
    return {
      blocks,
      changed: new Set(),
      partial: Boolean(chapter?.partial),
      context: [
        bible ? `<story_bible file="${bible.name}">\n${clipTokens(bible.text.slice(0, 20000), Math.round(BUDGET * 0.15))}\n</story_bible>` : '',
        chapter ? `<chapter file="${body.file}">\n${chapter.text || '(empty)'}\n</chapter>` : '<chapter>No chapter is open.</chapter>',
        selection ? `<cursor>\n${selection}\n</cursor>` : '',
      ].filter(Boolean).join('\n\n'),
    };
  }

  app.post('/api/chat', async (c) => {
    const body = await c.req.json<Body>();
    if (!body.text?.trim()) throw new Error('Type a message first');
    const chat = await openChat(body.id);
    const { session } = chat;
    if (!session.isIdle) await session.abort(); // the previous answer was stopped or its window closed
    chat.scene = sceneOf(body, await cfg.bible());
    chat.turns = 0;
    chat.summaryError = '';
    // read_blocks only helps when part of the chapter is hidden
    const names = ALL_TOOLS.filter((t) => chat.scene.partial || t !== 'read_blocks');
    session.setActiveToolsByName(names);
    if (body.retry) {
      const lastUser = session.sessionManager.getBranch().filter(isUser).at(-1);
      if (lastUser) await session.navigateTree(lastUser.id);
    }

    const { signal } = c.req.raw;
    const stop = () => void session.abort();
    signal.addEventListener('abort', stop);

    const stream = createUIMessageStream({
      onError: friendlyError,
      execute: async ({ writer }) => {
        const write = (x: Part) => writer.write(x as any);
        write({ type: 'start', messageMetadata: { docKey: body.docKey } });
        const bridge = streamToUI(chat, write, cfg.contextTokens);
        const unsubscribe = session.subscribe(bridge.on);
        try {
          // Make room first. pi also does this by itself between tool calls, but only after it has seen
          // the size of a reply: it can't know yet that a longer chapter is open now.
          const fixed = estimateTokens(INSTRUCTIONS + chat.scene.context) + toolTokens(names) + estimateTokens(body.text) + 20;
          const size = () => fixed + slim(conversation(session), 1).reduce((n, m) => n + costOf(m), 0);
          keepFor(chat, BUDGET - fixed);
          if (size() > BUDGET && conversation(session).some((m) => m.role === 'user')) {
            await session.compact().catch((e) => {
              if (chat.summaryError) throw new Error(`Older messages have to be summarized to make room, and that failed. ${chat.summaryError}`);
              if (!/nothing to compact|already compacted/i.test(String(e?.message)) && !signal.aborted) throw e;
            });
          }
          if (signal.aborted) return;
          write({
            type: 'data-context', transient: true,
            data: { used: size(), limit: cfg.contextTokens, partialChapter: chat.scene.partial, summarized: Boolean(compactState(session.sessionManager)) },
          });
          await session.prompt(body.text, { expandPromptTemplates: false });
          bridge.finish();
        } finally {
          unsubscribe();
          signal.removeEventListener('abort', stop);
        }
      },
    });
    return createUIMessageStreamResponse({ stream });
  });

  /**
   * How much of the recent chat stays word for word when the rest is summarized: about 40% of the room.
   * pi counts 4 characters per token, which is far too few for Thai, so scale by our own count.
   */
  function keepFor(chat: Chat, room: number) {
    const msgs = conversation(chat.session);
    const chars = msgs.reduce((n, m) => n + JSON.stringify(m.content ?? '').length, 0);
    const ours = msgs.reduce((n, m) => n + costOf(m), 0);
    const scale = ours ? Math.min(1, chars / 4 / ours) : 1;
    const keepRecentTokens = Math.max(60, Math.round(Math.max(300, room * 0.4) * scale));
    chat.settings.applyOverrides({ compaction: { enabled: true, reserveTokens: cfg.reserveTokens + PI_MARGIN, keepRecentTokens } });
  }

  return app;
}

// ---------- pi events → the chat panel's stream ----------

function streamToUI(chat: Chat, write: (x: Part) => void, limit: number) {
  let filter = new ThoughtFilter();
  let n = 0;
  let textId = '';
  let last: Msg | null = null;
  let said = false;
  let input = 0;
  const started = new Set<string>();
  const say = (t: string) => {
    if (!t || (!textId && !t.trim())) return;
    if (!textId) write({ type: 'text-start', id: (textId = `t${++n}`) });
    write({ type: 'text-delta', id: textId, delta: t });
    said = true;
  };
  const endText = () => {
    say(filter.end());
    if (textId) write({ type: 'text-end', id: textId });
    textId = '';
    filter = new ThoughtFilter();
  };
  const startTool = (id?: string, name?: string) => {
    if (!id || !name || started.has(id)) return;
    started.add(id);
    write({ type: 'tool-input-start', toolCallId: id, toolName: name });
  };
  const status = (data: string) => write({ type: 'data-status', data, transient: true });

  return {
    on(e: any) {
      if (e.type === 'turn_start') write({ type: 'start-step' });
      if (e.type === 'turn_end') { write({ type: 'finish-step' }); if (chat.turns > MAX_TURNS + 2) void chat.session.abort(); }
      if (e.type === 'message_update') {
        const a = e.assistantMessageEvent;
        const call = a.partial?.content?.[a.contentIndex];
        if (a.type === 'text_delta') say(filter.push(a.delta));
        if (a.type === 'text_end') endText();
        if (a.type === 'toolcall_start') startTool(call?.id, call?.name);
        if (a.type === 'toolcall_delta') {
          startTool(call?.id, call?.name);
          if (started.has(call?.id)) write({ type: 'tool-input-delta', toolCallId: call.id, inputTextDelta: a.delta });
        }
        if (a.type === 'toolcall_end') {
          startTool(a.toolCall.id, a.toolCall.name);
          write({ type: 'tool-input-available', toolCallId: a.toolCall.id, toolName: a.toolCall.name, input: a.toolCall.arguments });
          said = true;
        }
      }
      if (e.type === 'message_end' && e.message.role === 'assistant') {
        endText();
        last = e.message;
        if (e.message.stopReason !== 'error') chat.turns++; // a busy model being retried is not a step
        const u = e.message.usage;
        input = (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0) || input;
      }
      if (e.type === 'tool_execution_end') {
        if (e.isError) write({ type: 'tool-output-error', toolCallId: e.toolCallId, errorText: textOf(e.result?.content) || 'This step failed.' });
        else write({ type: 'tool-output-available', toolCallId: e.toolCallId, output: { note: 'done' } });
      }
      if (e.type === 'compaction_start') status('Summarizing older messages to make room…');
      if (e.type === 'compaction_end') {
        status('');
        if (e.result) write({ type: 'data-compact', data: compactState(chat.session.sessionManager), transient: true });
      }
      if (e.type === 'auto_retry_start') status('The model is busy. Trying again…');
      if (e.type === 'auto_retry_end') status('');
    },
    finish() {
      if (last?.stopReason === 'error') {
        console.error('[ai]', last.errorMessage);
        throw new Error(last.errorMessage || 'The model returned an error.');
      }
      if (last?.stopReason === 'length' && !said) throw new Error('The model used up its reply space before it answered. Set a higher AI_RESERVE_TOKENS in .env.');
      write({ type: 'finish', messageMetadata: input ? { inputTokens: input, limit } : undefined });
    },
  };
}

// ---------- reading a saved chat ----------

type Reader = Pick<SessionManager, 'getBranch' | 'getEntries'>;
const isUser = (e: SessionEntry) => e.type === 'message' && e.message.role === 'user';
const conversation = (s: AgentSession) => (s.messages as Msg[]).filter((m) => m.role !== 'system');

function decisionsOf(m: Reader): Decisions {
  return Object.assign({}, ...m.getEntries().map((e) => (e.type === 'custom' && e.customType === 'decision' ? e.data : null)));
}

/** Suggestions decided since the last message, as a note for the AI. */
function undeliveredDecisions(m: Reader) {
  const branch = m.getBranch();
  const told = new Set(branch.flatMap((e) => (e.type === 'custom_message' && e.customType === 'decisions' ? (e.details as { ids: string[] }).ids : [])));
  const decisions = decisionsOf(m);
  const lines: string[] = [];
  const ids: string[] = [];
  for (const e of branch) {
    if (e.type !== 'message' || e.message.role !== 'assistant') continue;
    for (const p of e.message.content as Part[]) {
      if (p.type !== 'toolCall' || !decisions[p.id] || told.has(p.id)) continue;
      ids.push(p.id);
      lines.push(`${decisions[p.id]}: ${p.name} ${p.arguments?.id ?? ''}`.trim());
    }
  }
  return ids.length ? { ids, text: `(Since your last reply, the author decided on your suggestions. ${lines.join('; ')}.)` } : null;
}

/** The latest summary, and how many of the author's messages it covers. */
function compactState(m: Reader) {
  const branch = m.getBranch();
  const at = branch.findLastIndex((e) => e.type === 'compaction');
  const c = branch[at];
  if (c?.type !== 'compaction') return null;
  const kept = branch.findIndex((e) => e.id === c.firstKeptEntryId);
  const before = branch.slice(0, kept < 0 ? at : kept).filter(isUser).length;
  // the cut can land inside an answer: then that turn is still partly visible to the AI
  return { users: kept >= 0 && !isUser(branch[kept]) ? Math.max(0, before - 1) : before, summary: c.summary };
}

function toUI(branch: SessionEntry[]): UIMessage[] {
  const out: UIMessage[] = [];
  const calls = new Map<string, Part>();
  for (const e of branch) {
    if (e.type !== 'message') continue;
    const m = e.message as Msg;
    if (m.role === 'user') out.push({ id: e.id, role: 'user', parts: [{ type: 'text', text: textOf(m.content) }] });
    if (m.role === 'assistant' && m.stopReason !== 'error') {
      let ui = out.at(-1);
      if (ui?.role !== 'assistant') out.push((ui = { id: e.id, role: 'assistant', parts: [] }));
      for (const p of m.content as Part[]) {
        if (p.type === 'text' && p.text.trim()) ui.parts.push({ type: 'text', text: p.text, state: 'done' });
        if (p.type === 'toolCall') {
          const part: Part = { type: `tool-${p.name}`, toolCallId: p.id, state: 'output-error', input: p.arguments, errorText: 'This step was interrupted.' };
          calls.set(p.id, part);
          ui.parts.push(part as any);
        }
      }
    }
    if (m.role === 'toolResult') {
      const part = calls.get(m.toolCallId);
      if (!part) continue;
      if (m.isError) part.errorText = textOf(m.content);
      else { part.state = 'output-available'; part.output = { note: 'done' }; delete part.errorText; }
    }
  }
  return out;
}

// ---------- keeping requests small ----------

const costOf = (m: Msg) => {
  if (m.role === 'compactionSummary') return estimateTokens(m.summary) + 40;
  const calls = (Array.isArray(m.content) ? m.content : []).filter((p: Part) => p.type === 'toolCall').map((p: Part) => [p.name, p.arguments]);
  return estimateTokens(textOf(m.content) + (calls.length ? JSON.stringify(calls) : '')) + 12;
};

/** Drop hidden thinking everywhere; in all but the last `recent` turns, shrink chapter reads and long rewrites. */
function slim(messages: Msg[], recent = 2): Msg[] {
  const users = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  const from = users.at(-recent) ?? 0;
  return messages.map((m, i) => {
    const old = i < from;
    if (m.role === 'toolResult' && old && READS.includes(m.toolName)) return { ...m, content: [{ type: 'text', text: 'Removed to save space. Read it again if you need it.' }] };
    if (m.role !== 'assistant') return m;
    return {
      ...m,
      content: m.content.filter((p: Part) => p.type !== 'thinking').map((p: Part) =>
        old && p.type === 'toolCall' && typeof p.arguments?.html === 'string' ? { ...p, arguments: { ...p.arguments, html: clipTokens(p.arguments.html, 60) } } : p),
    };
  });
}

/** One message as plain lines, for the summary. */
function transcript(m: Msg, decisions: Decisions) {
  if (m.role === 'user') return `Author: ${textOf(m.content).trim()}`;
  if (m.role !== 'assistant') return '';
  const out: string[] = [];
  for (const p of m.content as Part[]) {
    if (p.type === 'text' && p.text.trim()) out.push(`AI: ${p.text.trim()}`);
    if (p.type !== 'toolCall') continue;
    const verdict = decisions[p.id] ? ` (${decisions[p.id]})` : '';
    const text = clipTokens(stripTags(String(p.arguments?.html ?? '')), 200);
    if (p.name === 'replace_block') out.push(`AI suggested rewriting [${p.arguments?.id}] as: "${text}"${verdict}`);
    if (p.name === 'insert_after') out.push(`AI suggested adding after [${p.arguments?.id}]: "${text}"${verdict}`);
    if (p.name === 'delete_block') out.push(`AI suggested deleting [${p.arguments?.id}]${verdict}`);
    if (p.name === 'read_chapter') out.push(`AI read the chapter ${p.arguments?.path}`);
  }
  return out.join('\n');
}
