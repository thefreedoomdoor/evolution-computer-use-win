export interface ExamQuestion {
  id: string;
  index: number;
  page: number;
  kind: 'single' | 'multi' | 'text';
  prompt: string;
  options: string[];
  answer: string | string[];
}

export interface LedgerRow {
  seq: number;
  orderId: string;
  amount: number;
  amountText: string;
  remark: string;
}

export function mulberry32(seed: number): () => number;
export function generateExamQuestions(seed?: number): ExamQuestion[];
export function generateLedgerRows(count?: number): { rows: LedgerRow[]; totalAmount: number; charCount: number };
