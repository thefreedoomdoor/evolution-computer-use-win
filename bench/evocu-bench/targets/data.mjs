// bench/evocu-bench/targets/t1-exam.html -> served dynamically via server.mjs
// Shared deterministic generators for T1 (100-question exam), T5 (15-row ledger), and T4 (card game).

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateExamQuestions(seed = 20261228) {
  const rng = mulberry32(seed);
  const questions = [];
  for (let i = 1; i <= 100; i += 1) {
    const page = Math.floor((i - 1) / 10) + 1;
    const mod = i % 3;
    const a = 3 + Math.floor(rng() * 17);
    const b = 2 + Math.floor(rng() * 11);
    if (mod === 1) {
      // Single choice arithmetic
      const ans = a + b;
      const opts = [ans, ans + 1, ans - 1, ans + 2].map(String);
      for (let j = opts.length - 1; j > 0; j -= 1) {
        const k = Math.floor(rng() * (j + 1));
        [opts[j], opts[k]] = [opts[k], opts[j]];
      }
      questions.push({
        id: `q${i}`,
        index: i,
        page,
        kind: 'single',
        prompt: `第${i}题（单选）：${a} + ${b} 等于多少？`,
        options: opts,
        answer: String(ans),
      });
    } else if (mod === 2) {
      // Multi choice: pick all numbers divisible by 2 from 4 numbers
      const base = [a * 2, b * 2, a * 2 + 1, b * 2 + 3];
      const uniq = [...new Set(base)];
      while (uniq.length < 4) uniq.push(uniq[uniq.length - 1] + 1);
      const opts = uniq.map(String);
      for (let j = opts.length - 1; j > 0; j -= 1) {
        const k = Math.floor(rng() * (j + 1));
        [opts[j], opts[k]] = [opts[k], opts[j]];
      }
      const evens = opts.filter((x) => Number(x) % 2 === 0).sort();
      questions.push({
        id: `q${i}`,
        index: i,
        page,
        kind: 'multi',
        prompt: `第${i}题（多选）：选出下列所有偶数：`,
        options: opts,
        answer: evens,
      });
    } else {
      // Fill-in-the-blank multiplication
      const ans = a * b;
      questions.push({
        id: `q${i}`,
        index: i,
        page,
        kind: 'text',
        prompt: `第${i}题（填空）：${a} × ${b} = ?`,
        options: [],
        answer: String(ans),
      });
    }
  }
  return questions;
}

export function generateLedgerRows(count = 15) {
  const rows = [];
  for (let i = 1; i <= count; i += 1) {
    const orderId = `ORD-20261228-${String(i).padStart(4, '0')}-${String(9000 + i * 37)}`;
    const amount = 100 + i * 25.5;
    const remark = `企业采购批次#${String(i).padStart(2, '0')}：华东区办公耗材及服务器维护服务费，含标准物流配送、验收签收与电子专票归档说明，核对编号CHK${1000 + i}，请财务按月度预算科目完成复核与入账登记。`;
    rows.push({
      seq: i,
      orderId,
      amount: Number(amount.toFixed(2)),
      amountText: amount.toFixed(2),
      remark,
    });
  }
  const totalAmount = Number(rows.reduce((acc, r) => acc + r.amount, 0).toFixed(2));
  return { rows, totalAmount, charCount: JSON.stringify(rows).length };
}
