// bench/evocu-bench/ab/t7.ts
// Seeds the T7 '创建研发工单' procedure into <EVOCU_DATA_DIR>/procedures/ before each run and inspects backups.

import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createProcedureLibrary } from '../../../src/procedures/library.ts';
import { buildT6TicketProcedure } from '../tasks/t6-bm25-replay.ts';
import type { T7ProcedureFiles } from './grade.ts';
import { T7_BACKUP_RE, T7_PROCEDURE } from './types.ts';

export function t7ProceduresDir(dataDir: string): string {
  return join(dataDir, 'procedures');
}

export function t7ProcedureFolder(dataDir: string): string {
  return join(t7ProceduresDir(dataDir), T7_PROCEDURE.category);
}

/** Resets the library and seeds the v1 ticket procedure (category 工单协作 / name 创建研发工单). */
export function seedT7Procedure(dataDir: string): { file: string; path: string } {
  const root = t7ProceduresDir(dataDir);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, T7_PROCEDURE.category), { recursive: true });
  const library = createProcedureLibrary(root);
  const procedure = buildT6TicketProcedure();
  library.save(JSON.stringify(procedure));
  if (procedure.category !== T7_PROCEDURE.category || procedure.name !== T7_PROCEDURE.name) {
    throw new Error(`T7 seed procedure drifted: ${procedure.category}/${procedure.name}`);
  }
  return { file: join(root, procedure.category, `${procedure.name}.json`), path: `${procedure.category}/${procedure.name}` };
}

/** Lists the category folder after a run: current file plus procedure_save backups (<name>.v<n>.json). */
export function inspectT7Procedures(dataDir: string): T7ProcedureFiles {
  const folder = t7ProcedureFolder(dataDir);
  let files: string[] = [];
  try {
    files = readdirSync(folder).sort();
  } catch {
    files = [];
  }
  return {
    folder,
    files,
    backups: files.filter((name) => T7_BACKUP_RE.test(name)).sort(),
    currentExists: existsSync(join(folder, `${T7_PROCEDURE.name}.json`)),
  };
}
