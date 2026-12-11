export interface FactcheckCost {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  cost_krw: number;
}

export interface FactcheckRecord {
  id: string;
  title: string;
  markdown: string;
  createdAt: string;
  dateKst: string;
  timeKst: string;
  retried: boolean;
  synthesized?: boolean;
  /** 검증에 쓴 엔진. 없으면 예전 레코드(Claude). */
  provider?: "hybrid" | "claude" | "openai";
  cost: FactcheckCost;
}

export interface RecentSummary {
  id: string;
  createdAt: string;
  dateKst: string;
  title: string;
  preview: string;
  costKrw: number;
}
