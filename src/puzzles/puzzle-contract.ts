import { AnalyzerError } from '../analysis/analysis-contract.js';

export const puzzleVersion = 1;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readLegality(value: unknown): boolean {
  if (isRecord(value) && value.version === puzzleVersion && typeof value.legal === 'boolean')
    return value.legal;
  throw new AnalyzerError('invalid_analyzer_output');
}
