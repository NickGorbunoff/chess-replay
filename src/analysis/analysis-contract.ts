export const contractVersion = 2;

export type AnalysisScope = 'both' | 'white' | 'black';
export type PlayerColor = Exclude<AnalysisScope, 'both'>;

const settingsRules = {
  depth: { default: 12, max: 50, integer: true },
  time_seconds: { default: 0.25, max: 60, integer: false },
  timeout_seconds: { default: 5, max: 60, integer: false },
  threshold_cp: { default: 150, max: 10_000, integer: true },
  max_positions: { default: 100, max: 1_000, integer: true },
  threads: { default: 1, max: 16, integer: true },
  hash_mb: { default: 16, max: 1_024, integer: true },
};

export type AnalysisSettings = Record<keyof typeof settingsRules, number>;

export type Evaluation =
  { kind: 'cp'; value: number; winning: null } | { kind: 'mate'; value: number; winning: boolean };

export interface TrainingLine {
  move: string;
  evaluation: Evaluation;
  variation: string[];
}

export interface TrainingAssessment {
  lines: TrainingLine[];
  accepted_moves: string[];
}

export interface MistakeCandidate {
  ply: number;
  moveNumber: number;
  color: PlayerColor;
  fen: string;
  playedMove: string;
  bestMove: string;
  bestEvaluation: Evaluation;
  playedEvaluation: Evaluation;
  centipawnLoss: number | null;
  principalVariation: string[];
  training: TrainingAssessment;
}

export interface AnalyzerResult {
  engineVersion: string;
  positions: number;
  mistakes: MistakeCandidate[];
}

export type AnalyzerErrorCode =
  | 'analyzer_unavailable'
  | 'analyzer_timeout'
  | 'analyzer_failed'
  | 'invalid_pgn'
  | 'invalid_analyzer_output'
  | 'analyzer_output_limit'
  | 'analyzer_input_limit'
  | 'analysis_cancelled';

export class AnalyzerError extends Error {
  constructor(
    readonly code: AnalyzerErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = 'AnalyzerError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integer(value: unknown, min: number, max = 2_147_483_647): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function readSettings(value: unknown, useDefaults = true): AnalysisSettings {
  if (!isRecord(value) || Object.keys(value).some((key) => !Object.hasOwn(settingsRules, key))) {
    throw new Error('settings must be an object containing supported settings');
  }
  const values = value;

  function setting(key: keyof AnalysisSettings): number {
    const rule = settingsRules[key];
    const raw = useDefaults && !Object.hasOwn(values, key) ? rule.default : values[key];
    if (
      typeof raw !== 'number' ||
      !Number.isFinite(raw) ||
      raw <= 0 ||
      raw > rule.max ||
      (rule.integer && !Number.isInteger(raw))
    ) {
      throw new Error(
        `${key} must be a positive ${rule.integer ? 'integer' : 'number'} up to ${rule.max}`,
      );
    }
    return raw;
  }

  return {
    depth: setting('depth'),
    time_seconds: setting('time_seconds'),
    timeout_seconds: setting('timeout_seconds'),
    threshold_cp: setting('threshold_cp'),
    max_positions: setting('max_positions'),
    threads: setting('threads'),
    hash_mb: setting('hash_mb'),
  };
}

export function readAnalysisRequest(value: unknown): {
  scope: AnalysisScope;
  settings: AnalysisSettings;
} {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'scope' && key !== 'settings')) {
    throw new Error('Expected an object with optional scope and settings');
  }
  const scope = value.scope === undefined ? 'both' : value.scope;
  if (scope !== 'both' && scope !== 'white' && scope !== 'black') {
    throw new Error('scope must be both, white, or black');
  }
  return { scope, settings: readSettings(value.settings === undefined ? {} : value.settings) };
}

function invalidOutput(): never {
  throw new AnalyzerError('invalid_analyzer_output');
}

export function readEvaluation(value: unknown): Evaluation {
  if (!isRecord(value) || !integer(value.value, -2_147_483_647)) return invalidOutput();
  if (value.kind === 'cp' && value.winning === null) {
    return { kind: 'cp', value: value.value, winning: null };
  }
  if (
    value.kind === 'mate' &&
    typeof value.winning === 'boolean' &&
    (value.value === 0 || value.value > 0 === value.winning)
  ) {
    return { kind: 'mate', value: value.value, winning: value.winning };
  }
  return invalidOutput();
}

export function isUciMove(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(value) &&
    value.slice(0, 2) !== value.slice(2, 4)
  );
}

function validFen(value: unknown, color: PlayerColor, moveNumber: number): value is string {
  if (typeof value !== 'string' || value.length > 128) return false;
  const [board, turn, castling, ep, halfmoves, fullmoves, ...extra] = value.split(' ');
  if (board === undefined || ep === undefined || halfmoves === undefined || fullmoves === undefined)
    return false;
  const ranks = board.split('/');
  return (
    extra.length === 0 &&
    ranks.length === 8 &&
    ranks.every(
      (rank) =>
        /^[prnbqkPRNBQK1-8]+$/.test(rank) &&
        [...rank].reduce((width, char) => width + (Number(char) || 1), 0) === 8,
    ) &&
    turn === (color === 'white' ? 'w' : 'b') &&
    (castling === '-' || (!!castling && /^K?Q?k?q?$/.test(castling))) &&
    (ep === '-' || /^[a-h][36]$/.test(ep)) &&
    /^\d+$/.test(halfmoves) &&
    /^[1-9]\d*$/.test(fullmoves) &&
    Number(fullmoves) === moveNumber
  );
}

export function readTraining(value: unknown, playedMove: string): TrainingAssessment {
  if (
    !isRecord(value) ||
    !Array.isArray(value.lines) ||
    value.lines.length > 5 ||
    !Array.isArray(value.accepted_moves) ||
    !value.accepted_moves.every(isUciMove)
  )
    return invalidOutput();

  const lines = value.lines.map((line: unknown) => {
    if (
      !isRecord(line) ||
      !isUciMove(line.move) ||
      !Array.isArray(line.variation) ||
      !line.variation.every(isUciMove) ||
      line.variation[0] !== line.move
    )
      return invalidOutput();
    return {
      move: line.move,
      evaluation: readEvaluation(line.evaluation),
      variation: line.variation,
    };
  });
  const moves = new Set(lines.map((line) => line.move));
  if (
    moves.size !== lines.length ||
    (moves.size && !moves.has(playedMove)) ||
    new Set(value.accepted_moves).size !== value.accepted_moves.length ||
    value.accepted_moves.some((move) => move === playedMove || !moves.has(move))
  )
    return invalidOutput();

  return { lines, accepted_moves: value.accepted_moves };
}

function readCandidate(
  value: unknown,
  scope: AnalysisScope,
  settings: AnalysisSettings,
): MistakeCandidate {
  if (!isRecord(value)) return invalidOutput();
  const {
    ply,
    move_number: moveNumber,
    color,
    fen,
    played_move: playedMove,
    best_move: bestMove,
    centipawn_loss: centipawnLoss,
    principal_variation: variation,
  } = value;
  if (
    !integer(ply, 1) ||
    !integer(moveNumber, 1) ||
    (color !== 'white' && color !== 'black') ||
    (scope !== 'both' && scope !== color) ||
    !validFen(fen, color, moveNumber) ||
    !isUciMove(playedMove) ||
    !isUciMove(bestMove) ||
    bestMove === playedMove ||
    !Array.isArray(variation) ||
    !variation.every(isUciMove) ||
    variation[0] !== bestMove ||
    JSON.stringify(readSettings(value.settings, false)) !== JSON.stringify(settings)
  )
    return invalidOutput();
  const bestEvaluation = readEvaluation(value.best_evaluation);
  const playedEvaluation = readEvaluation(value.played_evaluation);
  if (centipawnLoss !== null && !integer(centipawnLoss, settings.threshold_cp))
    return invalidOutput();
  const bothCp = bestEvaluation.kind === 'cp' && playedEvaluation.kind === 'cp';
  if (
    bothCp
      ? centipawnLoss !== bestEvaluation.value - playedEvaluation.value
      : centipawnLoss !== null
  )
    return invalidOutput();

  return {
    ply,
    moveNumber,
    color,
    fen,
    playedMove,
    bestMove,
    bestEvaluation,
    playedEvaluation,
    centipawnLoss,
    principalVariation: variation,
    training: readTraining(value.training, playedMove),
  };
}

export function parseAnalyzerOutput(
  text: string,
  scope: AnalysisScope,
  settings: AnalysisSettings,
): AnalyzerResult {
  try {
    const payload: unknown = JSON.parse(text);
    if (
      !isRecord(payload) ||
      payload.version !== contractVersion ||
      !integer(payload.analyzed_positions, 0, settings.max_positions) ||
      typeof payload.engine_version !== 'string' ||
      !/^[\x20-\x7e]{1,120}$/.test(payload.engine_version) ||
      !payload.engine_version.trim() ||
      !Array.isArray(payload.mistakes) ||
      payload.mistakes.length > payload.analyzed_positions ||
      JSON.stringify(readSettings(payload.settings, false)) !== JSON.stringify(settings)
    )
      return invalidOutput();

    const mistakes = payload.mistakes.map((value: unknown) =>
      readCandidate(value, scope, settings),
    );
    if (
      mistakes.some((mistake, index) => {
        const previous = mistakes[index - 1];
        return previous !== undefined && previous.ply >= mistake.ply;
      })
    ) {
      return invalidOutput();
    }
    return {
      engineVersion: payload.engine_version,
      positions: payload.analyzed_positions,
      mistakes,
    };
  } catch (error) {
    if (error instanceof AnalyzerError) throw error;
    throw new AnalyzerError('invalid_analyzer_output', { cause: error });
  }
}
