import { TRUSTED_SOURCE_DOMAINS, TRUSTED_SOURCE_DOMAINS_STRICT } from "./sources";

// OpenAI Responses API 호출부. 웹 검색은 내장 web_search 도구 사용.
export const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-5";

// USD / 1M 토큰. 모델을 바꾸면 OPENAI_PRICE_IN / OPENAI_PRICE_OUT 환경변수로 맞출 것.
const PRICE_IN = Number(process.env.OPENAI_PRICE_IN) || 1.25;
const PRICE_OUT = Number(process.env.OPENAI_PRICE_OUT) || 10;
const WEB_SEARCH_USD = 0.01; // $10 / 1,000 검색

export interface CostAccumulator {
  usd: number;
  input_tokens: number;
  output_tokens: number;
}

// OpenAI web_search의 allowed_domains는 최대 100개 → 우선순위 낮은 항목을 빼서 맞춘다.
const OPENAI_DROP = new Set([
  "ssrn.com", "arxiv.org", "af.mil", "bls.gov", "census.gov", "cia.gov", "mk.co.kr", "hankyung.com",
]);
const MAX_DOMAINS = 100;
const trim = (list: string[]) => list.filter((d) => !OPENAI_DROP.has(d)).slice(0, MAX_DOMAINS);

// 검색 도메인 필터 단계: 허용 목록 → 공공 접미사 뺀 허용 목록 → (최후) 필터 없음(렌더 단계 필터만).
const SEARCH_FILTERS: (string[] | null)[] = [
  trim(TRUSTED_SOURCE_DOMAINS),
  trim(TRUSTED_SOURCE_DOMAINS_STRICT),
  null,
];

class SearchFilterError extends Error {}

function webSearchTool(level: number) {
  const domains = SEARCH_FILTERS[level];
  return domains ? [{ type: "web_search", filters: { allowed_domains: domains } }] : [{ type: "web_search" }];
}

interface ResponseItem {
  type: string;
  content?: {
    type: string;
    text?: string;
    annotations?: { type: string; url?: string; title?: string }[];
  }[];
}

interface ResponseBody {
  output?: ResponseItem[];
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string } | null;
  status?: string;
  incomplete_details?: { reason?: string } | null;
}

function addCost(acc: CostAccumulator, r: ResponseBody) {
  const inTok = r.usage?.input_tokens ?? 0;
  const outTok = r.usage?.output_tokens ?? 0;
  const searches = (r.output ?? []).filter((o) => o.type === "web_search_call").length;
  acc.input_tokens += inTok;
  acc.output_tokens += outTok;
  acc.usd += (inTok * PRICE_IN + outTok * PRICE_OUT) / 1_000_000 + searches * WEB_SEARCH_USD;
}

function textOf(r: ResponseBody): string {
  return (r.output ?? [])
    .filter((o) => o.type === "message")
    .flatMap((o) => o.content ?? [])
    .filter((c) => c.type === "output_text")
    .map((c) => c.text ?? "")
    .join("");
}

function citedSources(r: ResponseBody): Map<string, string> {
  const cited = new Map<string, string>();
  for (const o of r.output ?? []) {
    for (const c of o.content ?? []) {
      for (const a of c.annotations ?? []) {
        if (a.type === "url_citation" && a.url && !cited.has(a.url)) cited.set(a.url, a.title || a.url);
      }
    }
  }
  return cited;
}

function apiKey(): string {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY 미설정");
  return key;
}

async function post(body: Record<string, unknown>): Promise<Response> {
  return fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey()}` },
    body: JSON.stringify(body),
  });
}

async function failure(resp: Response, withSearch: boolean): Promise<Error> {
  let msg = `OpenAI ${resp.status}`;
  try {
    const j = await resp.json();
    if (j?.error?.message) msg = j.error.message;
  } catch {}
  if (withSearch && resp.status === 400 && /domain/i.test(msg)) return new SearchFilterError(msg);
  return new Error(msg);
}

async function withSearchFallback<T>(run: (tools: unknown[]) => Promise<T>): Promise<T> {
  for (let level = 0; ; level++) {
    try {
      return await run(webSearchTool(level));
    } catch (e) {
      if (!(e instanceof SearchFilterError) || level >= SEARCH_FILTERS.length - 1) throw e;
      console.warn(`[factcheck] OpenAI 검색 도메인 필터 거부(${e.message}) → 대체 목록으로 재시도`);
    }
  }
}

type Msg = { role: string; content: string };

/** 웹 검색 + 비스트리밍. 본문 뒤에 실제 인용된 출처 목록을 붙여 돌려준다. */
export async function openaiSearch(
  system: string,
  userMessage: string,
  maxTokens: number,
  maxSearches: number,
  acc: CostAccumulator,
): Promise<string> {
  const r = await withSearchFallback(async (tools) => {
    const resp = await post({
      model: OPENAI_MODEL,
      instructions: system,
      input: userMessage,
      tools,
      max_tool_calls: maxSearches,
      max_output_tokens: maxTokens,
      reasoning: { effort: "medium" },
    });
    if (!resp.ok) throw await failure(resp, true);
    return (await resp.json()) as ResponseBody;
  });
  addCost(acc, r);
  if (r.error?.message) throw new Error(r.error.message);

  const text = textOf(r);
  const cited = citedSources(r);
  if (cited.size === 0) return text;
  const list = [...cited].map(([url, title]) => `- [${title}](${url})`).join("\n");
  return `${text}\n\n[검색으로 실제 확인한 출처]\n${list}`;
}

/** 스트리밍. maxSearches를 주면 웹 검색 도구를 붙인다. */
export async function openaiStream(
  system: string,
  messages: Msg[],
  maxTokens: number,
  acc: CostAccumulator,
  onDelta: (text: string) => void,
  maxSearches?: number,
): Promise<string> {
  const withSearch = maxSearches !== undefined;
  const run = async (tools?: unknown[]) => {
    const body: Record<string, unknown> = {
      model: OPENAI_MODEL,
      instructions: system,
      input: messages,
      max_output_tokens: maxTokens,
      reasoning: { effort: withSearch ? "medium" : "low" },
      stream: true,
    };
    if (tools) {
      body.tools = tools;
      body.max_tool_calls = maxSearches;
    }
    const resp = await post(body);
    if (!resp.ok || !resp.body) throw await failure(resp, withSearch);
    return readStream(resp.body, acc, onDelta);
  };
  return withSearch ? withSearchFallback(run) : run();
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
  acc: CostAccumulator,
  onDelta: (text: string) => void,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let full = "";
  let final: ResponseBody | null = null;
  let failMsg: string | null = null;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
      if (!dataLine) continue;
      let p: { type?: string; delta?: string; response?: ResponseBody; message?: string };
      try {
        p = JSON.parse(dataLine.slice(5).trim());
      } catch {
        continue;
      }
      if (p.type === "response.output_text.delta" && p.delta) {
        full += p.delta;
        onDelta(p.delta);
      } else if (
        (p.type === "response.completed" || p.type === "response.incomplete") &&
        p.response
      ) {
        final = p.response;
      } else if (p.type === "response.failed") {
        final = p.response ?? null;
        failMsg = p.response?.error?.message || "OpenAI 응답 실패";
      } else if (p.type === "error") {
        failMsg = p.message || "OpenAI 스트림 오류";
      }
    }
  }

  if (final) addCost(acc, final);
  if (failMsg && !full) throw new Error(failMsg);
  return full;
}
