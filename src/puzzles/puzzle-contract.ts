import { AnalyzerError, isUciMove, readSettings } from '../analysis/analysis-contract.js';

export const puzzleVersion = 1;

export const searchSettings = readSettings({ depth: 12, time_seconds: 0.25 });

export interface PuzzleThresholds {
  min_improvement_cp: number;
  min_margin_cp: number;
}

const rejectionReasons = [
  'invalid_position', 'illegal_played_move', 'illegal_recommended_move', 'identical_moves',
  'recommendation_changed', 'insufficient_improvement', 'ambiguous_solution',
] as const;

export type PuzzleRejection = typeof rejectionReasons[number];
export type PuzzleValidation =
  | { kind: 'accepted'; solution: string; variation: string[]; engineVersion: string }
  | { kind: 'rejected'; reason: PuzzleRejection };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readValidation(value: unknown, recommendation: string): PuzzleValidation {
  if (isRecord(value) && value.version === puzzleVersion) {
    if (value.status === 'accepted' && isUciMove(value.solution) && value.solution === recommendation &&
        Array.isArray(value.principal_variation) && value.principal_variation.every(isUciMove) &&
        value.principal_variation[0] === value.solution && typeof value.engine_version === 'string' &&
        /^[\x20-\x7e]{1,120}$/.test(value.engine_version) && value.engine_version.trim()) {
      return {
        kind: 'accepted', solution: value.solution, variation: value.principal_variation,
        engineVersion: value.engine_version,
      };
    }
    const reason = rejectionReasons.find((reason) => value.reason === reason);
    if (value.status === 'rejected' && reason) return { kind: 'rejected', reason };
  }
  throw new AnalyzerError('invalid_analyzer_output');
}

export function readLegality(value: unknown): boolean {
  if (isRecord(value) && value.version === puzzleVersion && typeof value.legal === 'boolean') return value.legal;
  throw new AnalyzerError('invalid_analyzer_output');
}
