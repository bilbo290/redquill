# Redquill

A local writing app for stories kept as `.html` files. The folder tree and outline sit on the left, the rich-text page in the middle and an AI chat on the right. Every file stays a clean `.html` you can open in Firefox Reader Mode.

## Run it

1. Put your AI provider's key in `.env` after `AI_API_KEY=` (a local model needs none). `.env.example` lists the settings.
2. Double-click **Story Editor.cmd**, or run `npm start`. The app opens at http://localhost:4317.

While changing the code, run `npm run dev` and use http://localhost:5173 instead.

## Switching to a local model

In `.env`, point it at any OpenAI-compatible server and restart. Local servers need no key:

```
AI_BASE_URL=http://localhost:11434/v1   # Ollama
AI_MODEL=qwen3:14b
AI_CONTEXT_TOKENS=8192                  # the context size your model runs with
```

The model has to support tool calling for edit suggestions to work. Without it the chat still answers questions.

Set `AI_CONTEXT_TOKENS` to the context length the model really runs with (Ollama's `num_ctx`, LM Studio's Context Length). If it is set too high, the server silently cuts the start of each request, and the AI forgets its instructions. To fit inside the limit:

- When the chat gets too long, the oldest messages are folded into a short summary (you'll see "Summarizing older messages…"). They stay faded in the chat, and "Messages above are summarized for the AI" shows what the AI still knows about them. The summary is saved with the chat, and **New chat** starts without it.
- Old chapter reads and long old rewrites are left out of what the AI is sent.
- A chapter too long to send whole is cut to the part around your cursor or selection. The AI can ask for other paragraphs when it needs them.
- The little bar in the chat header shows how full the last request was. Hover it for details.

## How it saves

- It saves by itself about a second after you stop typing. Ctrl+S saves straight away.
- Only what is inside `<article>` is edited. The file's `<head>`, `<nav>` links and anything else stay as they were.
- The first time it overwrites a file in each run, it copies the old version to `.history/` next to it.
- The editor keeps headings, bold, italics, quotes, lists, images and scene breaks (`<p class="break">* * *</p>`). It drops other tags and styling, which is another reason the backup exists.

## The AI

The AI sees the open chapter, where your cursor or selection is, and `story-bible.md` if the folder has one. It can also read and search your other chapters to keep things consistent. It can't write files: every edit is a suggestion you accept or reject.

Its edits show up in the chapter itself like track changes: removed words struck through in red, new words in green, with Accept and Reject at the end of the paragraph. The same edit also appears as a card in the chat. Ctrl+Z undoes an accepted edit. A suggestion you haven't decided on expires when you close the chapter or reload the page.

Select some text and right-click it to ask about just that passage: Rewrite, Tighten, More vivid, Fix grammar, or "Ask something else…" to write your own request. With nothing selected, right-click gives the browser's normal menu.

Chats are saved in a hidden `.chats` folder inside the story folder. Pick an older one from the list at the top of the chat. To delete them, delete the files in that folder.

The chat runs on [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), which handles the tool calls, retries, saved chats and when to summarize. Its own file and command tools are switched off. The version is pinned in `package.json` because `server/chat.ts` works around pi's fixed 4,096-token safety margin, so rerun a long chat at a small context after upgrading it.
