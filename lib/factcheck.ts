import { getUsdKrwRate } from "./cache";
import {
  BLOCKED_SOURCE_DOMAINS,
  TRUSTED_SOURCE_DOMAINS,
  TRUSTED_SOURCE_DOMAINS_STRICT,
  sanitizeBlockedSources,
} from "./sources";
import { openaiSearch, openaiStream } from "./openai";

const HAIKU = "claude-haiku-5-5";
const OPUS = "claude-opus-5-5";

const PRICE: Record<string, { in: number; out: number }> = {
  [HAIKU]: { in: 0.1, out: 0.5 },
  [OPUS]: { in: 4, out: 20 },
};

type Effort = "low" | "medium" | "high";

// 요청 공통 헤더. Opus 거절(refusal) 시 서버가 다른 모델로 자동 재시도하도록 fallback 베타를 켠다.
function claudeHeaders(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "server-side-fallback-2026-07-01",
  };
}

function claudeBody(
  model: string,
  system: string,
  messages: unknown[],
  maxTokens: number,
  effort: Effort,
  tools?: unknown[],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    system,
    messages,
    output_config: { effort },
  };
  if (model === OPUS) body.fallbacks = "default";
  if (tools) body.tools = tools;
  return body;
}

// 서버 측 검색 루프가 길어지면 pause_turn으로 끊겨 돌아온다. 그대로 이어 보내 끝까지 받는다.
const MAX_CONTINUATIONS = 8;

// 이 시간이 지나면 '확인 필요' 추가 검증을 생략한다.
const RETRY_DEADLINE_MS = 140_000;
const WEB_SEARCH_USD = 0.01; // $10 / 1,000 검색

const FACTCHECK_SYSTEM = `원고에서 수치/통계, 인명, 날짜, 사건, 기관명을 추출하고 web_search로 검증하십시오. 검색 결과 요약만으로 판단이 어려우면 web_fetch로 해당 페이지 원문을 열어 확인하십시오(도구가 있을 때).

절대 규칙:
- 모든 출력은 반드시 한국어로 작성. 외국어 원문 그대로 출력 금지. 고유명사만 원어 병기 가능.
- "미확인" 사용 금지. 확인 안 되면 "확인 필요"로 쓸 것.
- 마크다운 표 절대 사용 금지. 목록이나 문단으로 정리.

검색 규칙:
- 가장 중요한 팩트부터 우선 검증.
- 공신력 있는 출처만 사용: 정부·공공기관·공식 통계, 학술 논문·학술 출판사·대학, 국제기구·연구소, 통신사·주요 언론사, 위키백과(wikipedia.org, 언어판 무관). 우선순위는 1차 출처(정부·공식기관·통계·논문) > 주요 언론사 > 위키백과. 검색어는 영어로 작성하되 결과는 한국어로 번역.
- 다음 출처는 절대 사용 금지: 나무위키(namu.wiki)와 그 미러·파생 위키, 위키백과 미러(wikiwand 등), 팬덤 위키(fandom·wikia), 밀리터리 취미·밀덕 사이트와 군사 위키류, 네이버 블로그·포스트·카페·지식iN, 다음 카페·블로그, 티스토리·브런치 등 개인 블로그, 레딧·디시인사이드 등 커뮤니티.
- 출처는 실제로 web_search 결과로 받은 페이지의 URL만 인용. 열어 보지 않은 출처나 기관·출판사 이름만 대는 것 금지.
- "영문 위키백과 및 신뢰할 수 있는 학술 기관 등의 출처를 기반으로 작성" 같은 링크 없는 뭉뚱그린 출처 표기 금지. 항목마다 구체적 URL을 달 것.
- 신뢰할 수 있는 출처를 못 찾으면 억지로 인용하지 말고 "확인 필요"로 두고 (출처 없음)이라고 쓸 것.

검증 판단 기준:
- 날짜 비교 시 숫자를 직접 대조. 1939는 1940보다 앞.
- 대략적 표현이 범위 안이면 "확인됨"
- 명백히 다를 때만 "확인 필요"

출처는 마크다운 링크로 포함:

✅ **확인됨** | 유형 | 팩트 요소
한국어 검증 내용 (출처: [제목](URL))

⚠️ **확인 필요** | 유형 | 팩트 요소
한국어 검증 내용 (출처: [제목](URL))`;

const FACTCHECK_FORMAT_SYSTEM = `팩트체크 결과를 정리하십시오.
- 한국어로만 작성. 외국어 원문 출력 금지.
- 마크다운 표 절대 사용 금지. 목록이나 문단으로 정리.
- "미확인" 대신 "확인 필요" 사용.
- 출처 URL은 마크다운 링크로 반드시 유지. 원본의 URL을 절대 삭제하지 마십시오.
- 각 검증 항목 끝에 반드시 (출처: [제목](URL)) 형식으로 출처를 표시하십시오. URL이 없으면 (출처 없음)이라고 쓰십시오.
- 외국어 본문은 한국어로 번역하되, URL 링크는 원본 그대로 유지하십시오.
- 링크 없는 뭉뚱그린 출처 표기("영문 위키백과 및 학술 기관 등을 기반으로 작성" 등)를 새로 만들지 마십시오.
- 출처 URL은 원본에 있는 URL(특히 [검색으로 실제 확인한 출처] 목록)만 사용. 없는 URL을 지어내지 마십시오.`;

interface CostAccumulator {
  usd: number;
  input_tokens: number;
  output_tokens: number;
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  server_tool_use?: { web_search_requests?: number };
}

async function callClaude(
  apiKey: string,
  model: string,
  system: string,
  messages: { role: string; content: unknown }[],
  maxTokens: number,
  acc: CostAccumulator,
  effort: Effort,
  tools?: unknown[],
): Promise<string> {
  const convo: { role: string; content: unknown }[] = [...messages];
  const content: ContentBlock[] = [];

  for (let turn = 0; ; turn++) {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: claudeHeaders(apiKey),
      body: JSON.stringify(claudeBody(model, system, convo, maxTokens, effort, tools)),
    });

    const data = await resp.json();
    if (data.error) {
      const msg = data.error.message || "Anthropic API 오류";
      if (tools && resp.status === 400 && isDomainFilterRejection(msg)) throw new SearchFilterError(msg);
      throw new Error(msg);
    }

    const usage: ClaudeUsage = data.usage ?? {};
    const price = PRICE[model] ?? { in: 0, out: 0 };
    const inTok = usage.input_tokens ?? 0;
    const outTok = usage.output_tokens ?? 0;
    acc.input_tokens += inTok;
    acc.output_tokens += outTok;
    acc.usd += (inTok * price.in + outTok * price.out) / 1_000_000;
    acc.usd += (usage.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD;

    const blocks: ContentBlock[] = data.content ?? [];
    if (blocks.some(isFilterTooLargeError)) throw new SearchFilterError("request_too_large");
    content.push(...blocks);

    if (data.stop_reason === "refusal") {
      throw new Error("모델이 이 원고의 검증을 거절했습니다. 다른 엔진으로 시도해 주십시오.");
    }
    if (data.stop_reason !== "pause_turn" || turn >= MAX_CONTINUATIONS) break;
    // 멈춘 응답을 그대로 assistant 턴으로 붙여 이어서 실행
    convo.push({ role: "assistant", content: data.content });
  }

  const text = content
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");

  // 본문에 URL이 빠져도 정리 단계에서 실제 출처를 쓸 수 있도록, 모델이 인용한 검색 결과를 붙인다.
  const cited = new Map<string, string>();
  for (const b of content) {
    for (const c of b.citations ?? []) {
      if (c.url && !cited.has(c.url)) cited.set(c.url, c.title || c.url);
    }
  }
  if (cited.size === 0) return text;
  const list = [...cited].map(([url, title]) => `- [${title}](${url})`).join("\n");
  return `${text}\n\n[검색으로 실제 확인한 출처]\n${list}`;
}

interface ContentBlock {
  type: string;
  text?: string;
  citations?: { url?: string; title?: string }[];
  content?: { type?: string; error_code?: string } | unknown[];
}

function isFilterTooLargeError(b: ContentBlock): boolean {
  return (
    b.type === "web_search_tool_result" &&
    !Array.isArray(b.content) &&
    b.content?.error_code === "request_too_large"
  );
}

// 허용 목록 검색이 API에서 거부됐을 때(도메인 형식 400, 목록 과대) 대체 목록으로 재시도하기 위한 오류.
class SearchFilterError extends Error {}

function isDomainFilterRejection(message: string): boolean {
  return /domain/i.test(message);
}

async function callClaudeStream(
  apiKey: string,
  model: string,
  system: string,
  messages: { role: string; content: string }[],
  maxTokens: number,
  acc: CostAccumulator,
  onTextDelta: (text: string) => void,
  effort: Effort,
): Promise<string> {
  const body = { ...claudeBody(model, system, messages, maxTokens, effort), stream: true };

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: claudeHeaders(apiKey),
    body: JSON.stringify(body),
  });

  if (!resp.ok || !resp.body) {
    let errText = `Anthropic ${resp.status}`;
    try {
      const j = await resp.json();
      if (j?.error?.message) errText = j.error.message;
    } catch {}
    throw new Error(errText);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let sseBuf = "";
  let full = "";
  let inTok = 0;
  let outTok = 0;
  let webReq = 0;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    sseBuf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = sseBuf.indexOf("\n\n")) !== -1) {
      const rawEvent = sseBuf.slice(0, idx);
      sseBuf = sseBuf.slice(idx + 2);
      const dataLine = rawEvent.split("\n").find((l) => l.startsWith("data:"));
      if (!dataLine) continue;
      const dataStr = dataLine.slice(5).trim();
      if (!dataStr) continue;
      let p: {
        type?: string;
        delta?: { type?: string; text?: string };
        message?: { usage?: ClaudeUsage };
        usage?: ClaudeUsage;
      };
      try {
        p = JSON.parse(dataStr);
      } catch {
        continue;
      }
      if (p.type === "content_block_delta" && p.delta?.type === "text_delta") {
        const t = p.delta.text || "";
        if (t) {
          full += t;
          onTextDelta(t);
        }
      } else if (p.type === "message_start" && p.message?.usage) {
        inTok = p.message.usage.input_tokens ?? 0;
        outTok = p.message.usage.output_tokens ?? 0;
      } else if (p.type === "message_delta" && p.usage) {
        if (typeof p.usage.output_tokens === "number") outTok = p.usage.output_tokens;
        const w = p.usage.server_tool_use?.web_search_requests;
        if (typeof w === "number") webReq = w;
      }
    }
  }

  const price = PRICE[model] ?? { in: 0, out: 0 };
  acc.input_tokens += inTok;
  acc.output_tokens += outTok;
  acc.usd += (inTok * price.in + outTok * price.out) / 1_000_000;
  acc.usd += webReq * WEB_SEARCH_USD;

  return full;
}

// 검색 도메인 필터 단계: 허용 목록 → 공공 접미사 뺀 허용 목록 → (최후) 차단 목록.
const SEARCH_FILTERS: Record<string, string[]>[] = [
  { allowed_domains: TRUSTED_SOURCE_DOMAINS },
  { allowed_domains: TRUSTED_SOURCE_DOMAINS_STRICT },
  { blocked_domains: BLOCKED_SOURCE_DOMAINS },
];

// 검색 결과 페이지 원문까지 읽을 수 있도록 web_fetch도 함께 준다(같은 도메인 필터 적용).
const webSearchTool = (maxUses: number, level = 0) => [
  {
    type: "web_search_20260318",
    name: "web_search",
    max_uses: maxUses,
    ...SEARCH_FILTERS[level],
  },
  {
    type: "web_fetch_20260318",
    name: "web_fetch",
    max_uses: Math.ceil(maxUses / 2),
    ...SEARCH_FILTERS[level],
  },
];

async function withSearchFallback<T>(
  maxUses: number,
  run: (tools: unknown[]) => Promise<T>,
): Promise<T> {
  for (let level = 0; ; level++) {
    try {
      return await run(webSearchTool(maxUses, level));
    } catch (e) {
      if (!(e instanceof SearchFilterError) || level >= SEARCH_FILTERS.length - 1) throw e;
      console.warn(`[factcheck] 검색 도메인 필터 거부(${e.message}) → 대체 목록으로 재시도`);
    }
  }
}

// hybrid: 웹 검색·판정은 OpenAI(한국 언론 기사 검색이 잘 됨), 결과 정리·종합은 Claude.
export type Provider = "hybrid" | "claude" | "openai";

/** 기본 엔진. FACTCHECK_PROVIDER=claude|openai 로 한쪽만 쓰게 바꿀 수 있다. */
export const DEFAULT_PROVIDER: Provider =
  process.env.FACTCHECK_PROVIDER === "claude" || process.env.FACTCHECK_PROVIDER === "openai"
    ? process.env.FACTCHECK_PROVIDER
    : "hybrid";

type Msg = { role: string; content: string };

// 검색·정리 호출을 엔진별로 감싼다. tier "format"은 결과 정리(품질 우선), "light"는 대화·종합.
interface Engine {
  search(system: string, user: string, maxTokens: number, maxSearches: number, acc: CostAccumulator): Promise<string>;
  stream(
    system: string,
    messages: Msg[],
    maxTokens: number,
    acc: CostAccumulator,
    onDelta: (text: string) => void,
    opts: { tier: "format" | "light"; maxSearches?: number },
  ): Promise<string>;
}

function claudeEngine(): Engine {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY 미설정");
  return {
    // 검색·판정은 Opus가 직접 한다(예전 Haiku 검색이 검증 품질을 깎던 원인).
    search: (system, user, maxTokens, maxSearches, acc) =>
      withSearchFallback(maxSearches, (tools) =>
        callClaude(apiKey, OPUS, system, [{ role: "user", content: user }], maxTokens, acc, "high", tools),
      ),
    stream: async (system, messages, maxTokens, acc, onDelta, { tier, maxSearches }) => {
      if (maxSearches !== undefined) {
        // 검색이 끼는 대화는 pause_turn 이어받기가 필요해 비스트리밍으로 받고 한 번에 내보낸다.
        const text = await withSearchFallback(maxSearches, (tools) =>
          callClaude(apiKey, OPUS, system, messages, maxTokens, acc, "medium", tools),
        );
        onDelta(text);
        return text;
      }
      return tier === "format"
        ? callClaudeStream(apiKey, OPUS, system, messages, maxTokens, acc, onDelta, "low")
        : callClaudeStream(apiKey, HAIKU, system, messages, maxTokens, acc, onDelta, "medium");
    },
  };
}

const openaiEngine: Engine = {
  search: (system, user, maxTokens, maxSearches, acc) =>
    openaiSearch(system, user, maxTokens, maxSearches, acc),
  stream: (system, messages, maxTokens, acc, onDelta, { maxSearches }) =>
    openaiStream(system, messages, maxTokens, acc, onDelta, maxSearches),
};

function hybridEngine(): Engine {
  const claude = claudeEngine();
  return {
    search: openaiEngine.search,
    stream: (system, messages, maxTokens, acc, onDelta, opts) =>
      opts.maxSearches !== undefined
        ? openaiEngine.stream(system, messages, maxTokens, acc, onDelta, opts)
        : claude.stream(system, messages, maxTokens, acc, onDelta, opts),
  };
}

function engineFor(provider: Provider): Engine {
  if (provider === "openai") return openaiEngine;
  if (provider === "claude") return claudeEngine();
  return hybridEngine();
}

export interface FactcheckResult {
  markdown: string;
  retried: boolean;
  cost: { input_tokens: number; output_tokens: number; cost_usd: number; cost_krw: number };
}

export interface StreamHandlers {
  onStatus: (text: string) => void;
  onDelta: (text: string) => void;
}

export async function runFactcheckStream(
  text: string,
  title: string,
  h: StreamHandlers,
  provider: Provider = DEFAULT_PROVIDER,
): Promise<FactcheckResult> {
  const engine = engineFor(provider);
  const startedAt = Date.now();

  const heading = title.trim() || "원고 팩트 검증 결과";
  const acc: CostAccumulator = { usd: 0, input_tokens: 0, output_tokens: 0 };

  // 1단계: 팩트 추출 + 웹 검색 검증
  h.onStatus("웹에서 사실 확인 중…");
  const raw = await engine.search(
    FACTCHECK_SYSTEM,
    `다음 원고의 팩트 요소를 추출하고 웹 검색으로 검증해주십시오. 원고 처음부터 끝까지 빠짐없이 모든 팩트 요소를 다루십시오(앞부분만 하고 끝내지 말 것):\n\n${text}`,
    32000,
    20,
    acc,
  );

  // 2단계: 결과 정리 (스트리밍)
  h.onStatus("결과 정리 중…");
  let markdown = await engine.stream(
    FACTCHECK_FORMAT_SYSTEM,
    [{ role: "user", content: `"## ${heading}"를 제목으로 다음 팩트체크 결과를 정리해주십시오:\n\n${raw}` }],
    12000,
    acc,
    h.onDelta,
    { tier: "format" },
  );

  // 3단계: "확인 필요" 항목 1회 추가 검증
  let retried = false;
  const unverified = markdown
    .split(/\r?\n/)
    .filter((l) => l.includes("확인 필요"))
    .join("\n");

  // 서버 실행 제한(300초) 안에 저장까지 끝내도록, 1차 검증이 오래 걸렸으면 추가 검증은 건너뛴다.
  const hasTime = Date.now() - startedAt < RETRY_DEADLINE_MS;
  if (unverified.trim() && hasTime) {
    h.onStatus("'확인 필요' 항목 추가 검증 중…");
    const retryRaw = await engine.search(
      FACTCHECK_SYSTEM,
      `아래 팩트 요소만 집중 검증하십시오.\n\n검증 대상:\n${unverified}\n\n원고:\n${text}`,
      16000,
      12,
      acc,
    );
    h.onStatus("추가 검증 결과 정리 중…");
    h.onDelta("\n\n");
    const retryFmt = await engine.stream(
      FACTCHECK_FORMAT_SYSTEM,
      [{ role: "user", content: `"## 추가 검증 결과"를 제목으로 다음 팩트체크 결과를 정리해주십시오:\n\n${retryRaw}` }],
      8000,
      acc,
      h.onDelta,
      { tier: "format" },
    );
    markdown = `${markdown}\n\n${retryFmt}`;
    retried = true;
  }

  const usdKrw = await getUsdKrwRate();
  return {
    markdown: sanitizeBlockedSources(markdown),
    retried,
    cost: {
      input_tokens: acc.input_tokens,
      output_tokens: acc.output_tokens,
      cost_usd: +acc.usd.toFixed(4),
      cost_krw: Math.round(acc.usd * usdKrw),
    },
  };
}

const CHAT_SYSTEM = `당신은 원고 팩트체크를 돕는 대화형 어시스턴트입니다. 아래에 원본 원고와 1차 팩트체크 결과가 주어집니다. 사용자가 추가로 묻는 사실·주장에 대해 web_search로 검증하고 답하십시오.

절대 규칙:
- 모든 출력은 반드시 한국어로 작성. 외국어 원문 그대로 출력 금지. 고유명사만 원어 병기 가능.
- "미확인" 사용 금지. 확인 안 되면 "확인 필요"로 쓸 것.
- 마크다운 표 절대 사용 금지. 목록이나 문단으로 정리.

검색·출처 규칙:
- 새로운 사실 주장은 web_search로 검증. 검색어는 영어로 작성하되 결과는 한국어로 번역.
- 공신력 있는 출처만 사용: 정부·공공기관·공식 통계, 학술 논문·학술 출판사·대학, 국제기구·연구소, 통신사·주요 언론사, 위키백과(wikipedia.org, 언어판 무관). 우선순위는 1차 출처(정부·공식기관·통계·논문) > 주요 언론사 > 위키백과.
- 다음 출처는 절대 사용 금지: 나무위키(namu.wiki)와 그 미러·파생 위키, 위키백과 미러(wikiwand 등), 팬덤 위키(fandom·wikia), 밀리터리 취미·밀덕 사이트와 군사 위키류, 네이버 블로그·포스트·카페·지식iN, 다음 카페·블로그, 티스토리·브런치 등 개인 블로그, 레딧·디시인사이드 등 커뮤니티.
- 출처는 실제로 web_search 결과로 받은 페이지의 URL만 인용. 열어 보지 않은 출처나 기관·출판사 이름만 대는 것 금지.
- "영문 위키백과 및 신뢰할 수 있는 학술 기관 등의 출처를 기반으로 작성" 같은 링크 없는 뭉뚱그린 출처 표기 금지. 항목마다 구체적 URL을 달 것.
- 사실 검증 항목 끝에는 반드시 (출처: [제목](URL)) 형식으로 출처를 표시. 신뢰할 출처가 없으면 (출처 없음)이라고 쓸 것.
- 검증이 아닌 일반 안내·요약은 출처 없이 간결하게 답해도 됨.

판단 기준:
- 날짜·수치는 직접 대조. 대략적 표현이 범위 안이면 "확인됨", 명백히 다를 때만 "확인 필요".`;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ChatResult {
  markdown: string;
  cost: { input_tokens: number; output_tokens: number; cost_usd: number; cost_krw: number };
}

export async function runFactcheckChatStream(
  originalText: string,
  resultMarkdown: string,
  messages: ChatMessage[],
  onDelta: (text: string) => void,
  provider: Provider = DEFAULT_PROVIDER,
): Promise<ChatResult> {
  const engine = engineFor(provider);

  const acc: CostAccumulator = { usd: 0, input_tokens: 0, output_tokens: 0 };
  const contextBlock = `${
    originalText.trim() ? `[원본 원고]\n${originalText.trim()}\n\n` : ""
  }[1차 팩트체크 결과]\n${resultMarkdown.trim()}`;
  const system = `${CHAT_SYSTEM}\n\n${contextBlock}`;

  const reply = await engine.stream(
    system,
    messages.map((m) => ({ role: m.role, content: m.content })),
    16000,
    acc,
    onDelta,
    { tier: "light", maxSearches: 5 },
  );

  const usdKrw = await getUsdKrwRate();
  return {
    markdown: sanitizeBlockedSources(reply),
    cost: {
      input_tokens: acc.input_tokens,
      output_tokens: acc.output_tokens,
      cost_usd: +acc.usd.toFixed(4),
      cost_krw: Math.round(acc.usd * usdKrw),
    },
  };
}

const SYNTHESIS_SYSTEM = `1차 팩트체크 결과와 이후 대화로 추가 검증한 내용을 하나의 완성된 최종 보고서로 종합하십시오. 새로 웹 검색을 하지 말고, 주어진 내용만으로 정리·통합하십시오.

절대 규칙:
- 모든 출력은 반드시 한국어로 작성. 외국어 원문 그대로 출력 금지.
- 마크다운 표 절대 사용 금지. 목록이나 문단으로 정리.
- "미확인" 사용 금지. "확인 필요" 사용.
- 모든 출처 링크(마크다운 [제목](URL))는 절대 삭제하지 말고 그대로 유지. 각 검증 항목 끝에 (출처: [제목](URL)) 형식 유지, 출처가 없으면 (출처 없음).

종합 규칙:
- 1차 결과와 대화에서 같은 사실이 중복되면 더 정확하고 최신인 내용으로 통합하고 중복은 제거.
- 대화에서 새로 확인된 사실은 보고서의 알맞은 위치에 자연스럽게 통합.
- 대화 중 1차 결과의 판정이 바뀐 부분이 있으면 최종 판정으로 갱신.
- 맨 위 제목(## ...)은 유지하거나 자연스럽게 다듬되, 전체는 하나의 정돈된 보고서 형태로.`;

export async function runSynthesisStream(
  originalText: string,
  resultMarkdown: string,
  messages: ChatMessage[],
  onDelta: (text: string) => void,
  provider: Provider = DEFAULT_PROVIDER,
): Promise<ChatResult> {
  const engine = engineFor(provider);

  const acc: CostAccumulator = { usd: 0, input_tokens: 0, output_tokens: 0 };
  const convo = messages
    .map((m) => `${m.role === "user" ? "질문" : "답변"}: ${m.content}`)
    .join("\n\n");
  const userMsg = `${
    originalText.trim() ? `[원본 원고]\n${originalText.trim()}\n\n` : ""
  }[1차 팩트체크 결과]\n${resultMarkdown.trim()}\n\n[추가 대화 검증]\n${convo}\n\n위 내용을 하나의 완성된 최종 보고서로 종합해주십시오.`;

  const md = await engine.stream(
    SYNTHESIS_SYSTEM,
    [{ role: "user", content: userMsg }],
    8000,
    acc,
    onDelta,
    { tier: "light" },
  );

  const usdKrw = await getUsdKrwRate();
  return {
    markdown: sanitizeBlockedSources(md),
    cost: {
      input_tokens: acc.input_tokens,
      output_tokens: acc.output_tokens,
      cost_usd: +acc.usd.toFixed(4),
      cost_krw: Math.round(acc.usd * usdKrw),
    },
  };
}
