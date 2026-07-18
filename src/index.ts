#!/usr/bin/env bun
/**
 * YouTube Transcript MCP server — zero dependencies, yt-dlp backed.
 *
 * Replaces @kimtaeyoon83/mcp-server-youtube-transcript, which had two
 * independent defects: it emitted the pre-spec `{toolResult}` envelope
 * (rendered as `[object Object]` by the client) and its HTML scraper
 * returned 0 chars after YouTube changed its player response shape.
 *
 * yt-dlp is the extraction layer here precisely because it tracks those
 * changes upstream. Works on unlisted videos and auto-generated captions.
 */

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROTOCOL_VERSION = "2024-11-05";
const MAX_CHARS = 200_000;

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

/** Extract the 11-character video id from a URL, or accept a bare id. */
function parseVideoId(input: string): string {
  const trimmed = input.trim();
  if (/^[\w-]{11}$/.test(trimmed)) return trimmed;

  const patterns = [
    /[?&]v=([\w-]{11})/,
    /youtu\.be\/([\w-]{11})/,
    /\/(?:embed|shorts|live|v)\/([\w-]{11})/,
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match) return match[1];
  }
  throw new Error(`Could not parse a YouTube video id from: ${input}`);
}

/**
 * Language candidates in preference order. The old server hard-failed when
 * the requested language was absent; auto-captions are usually published
 * under `<lang>-orig` or only in the original audio language, so a single
 * exact match is the wrong contract.
 */
function languageCandidates(lang: string): string[] {
  const base = lang.split("-")[0];
  return [...new Set([lang, `${lang}-orig`, base, `${base}-orig`, "en-orig", "en"])];
}

async function runYtDlp(args: string[]): Promise<{ ok: boolean; stderr: string }> {
  const proc = Bun.spawn(["yt-dlp", ...args], { stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  return { ok: code === 0, stderr };
}

/**
 * Parse WebVTT into plain text.
 *
 * Auto-generated captions scroll: each cue repeats the tail of the previous
 * one with inline `<00:00:01.234><c>` karaoke tags. Stripping tags alone
 * leaves heavy duplication, so cues are deduped against a short window of
 * recently emitted lines rather than globally — a globally-seen set would
 * silently drop legitimately repeated sentences.
 */
function vttToText(vtt: string, withTimestamps: boolean): string {
  const lines = vtt.split(/\r?\n/);
  const recent: string[] = [];
  const out: string[] = [];
  let cueStart = "";

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line === "WEBVTT") continue;
    if (/^(Kind|Language|NOTE|STYLE|REGION):?/.test(line)) continue;
    if (/^\d+$/.test(line)) continue;

    const timing = line.match(/^(\d{2}:\d{2}:\d{2})\.\d{3}\s+-->/);
    if (timing) {
      cueStart = timing[1].startsWith("00:") ? timing[1].slice(3) : timing[1];
      continue;
    }

    const text = line
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, " ")
      .trim();

    if (!text || recent.includes(text)) continue;

    recent.push(text);
    if (recent.length > 4) recent.shift();
    out.push(withTimestamps ? `[${cueStart}] ${text}` : text);
  }

  return withTimestamps ? out.join("\n") : out.join(" ");
}

async function fetchTranscript(
  url: string,
  lang: string,
  withTimestamps: boolean,
): Promise<string> {
  const videoId = parseVideoId(url);
  const candidates = languageCandidates(lang);
  const dir = await mkdtemp(join(tmpdir(), "yt-transcript-"));

  try {
    const { ok, stderr } = await runYtDlp([
      "--skip-download",
      "--write-subs",
      "--write-auto-subs",
      "--sub-langs",
      candidates.join(","),
      "--sub-format",
      "vtt",
      "--no-warnings",
      "-o",
      join(dir, "%(id)s.%(ext)s"),
      `https://www.youtube.com/watch?v=${videoId}`,
    ]);

    const files = (await readdir(dir)).filter((f) => f.endsWith(".vtt"));

    if (!files.length) {
      if (!ok) throw new Error(`yt-dlp failed: ${stderr.trim().split("\n").slice(-3).join(" ")}`);
      throw new Error(
        `No captions available for ${videoId} in any of: ${candidates.join(", ")}. ` +
          `The video may have captions disabled entirely.`,
      );
    }

    // Honour the caller's language preference over yt-dlp's download order.
    const chosen =
      candidates.map((c) => files.find((f) => f.includes(`.${c}.`))).find(Boolean) ?? files[0];

    const text = vttToText(await readFile(join(dir, chosen), "utf-8"), withTimestamps);
    if (!text.trim()) throw new Error(`Caption file for ${videoId} parsed to empty text.`);

    const actualLang = chosen.replace(`${videoId}.`, "").replace(".vtt", "");
    const header = `# Transcript ${videoId} (${actualLang}, ${text.length} chars)\n\n`;

    return text.length > MAX_CHARS
      ? `${header}${text.slice(0, MAX_CHARS)}\n\n[truncated at ${MAX_CHARS} chars]`
      : header + text;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const TOOLS = [
  {
    name: "get_transcript",
    description:
      "Extract the transcript of a YouTube video (works on unlisted videos and " +
      "auto-generated captions). Falls back across related language codes when " +
      "the requested one is unavailable.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "YouTube video URL or bare 11-character video ID" },
        lang: {
          type: "string",
          description: "Preferred language code, e.g. 'en' or 'de'. Defaults to 'en'.",
          default: "en",
        },
        timestamps: {
          type: "boolean",
          description: "Prefix each line with its MM:SS start time. Defaults to false.",
          default: false,
        },
      },
      required: ["url"],
    },
  },
];

function send(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
}

async function handle(req: JsonRpcRequest): Promise<void> {
  const { id, method, params = {} } = req;

  // Notifications carry no id and must never receive a response.
  if (id === undefined || id === null) return;

  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "youtube-transcript", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "tools/list") {
    send({ id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const { name, arguments: args = {} } = params as {
      name?: string;
      arguments?: Record<string, unknown>;
    };

    if (name !== "get_transcript") {
      send({ id, error: { code: -32601, message: `Unknown tool: ${name}` } });
      return;
    }

    try {
      const text = await fetchTranscript(
        String(args.url ?? ""),
        String(args.lang ?? "en"),
        Boolean(args.timestamps),
      );
      // Spec-shaped envelope. The predecessor emitted `{toolResult}` here,
      // which is why every successful call still rendered as `[object Object]`.
      send({ id, result: { content: [{ type: "text", text }] } });
    } catch (error) {
      send({
        id,
        result: {
          content: [{ type: "text", text: `Error: ${(error as Error).message}` }],
          isError: true,
        },
      });
    }
    return;
  }

  send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      void handle(JSON.parse(line) as JsonRpcRequest);
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
    }
  }
});

process.stdin.on("end", () => process.exit(0));
