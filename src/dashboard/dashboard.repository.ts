import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { exerciseFingerprint } from '../puzzles/puzzles.repository.js';

@Injectable()
export class DashboardRepository {
  constructor(private readonly database: DatabaseService) {}

  async summary(username: string) {
    const [row] = await this.database.client.$queryRaw<{ games: number; puzzles: number }[]>`
      SELECT
        (SELECT count(*)::int FROM "Game" g
          WHERE g."whiteUsername" = ${username} OR g."blackUsername" = ${username}) AS games,
        (SELECT count(*)::int FROM "Puzzle" p
          JOIN "Mistake" m ON m.id = p."mistakeId"
          JOIN "Analysis" a ON a.id = m."analysisId"
          JOIN "Game" g ON g.id = a."gameId"
          WHERE p.status IN ('READY', 'REVIEW') AND p.fingerprint = ${exerciseFingerprint}
            AND ((p.color = 'WHITE' AND g."whiteUsername" = ${username})
              OR (p.color = 'BLACK' AND g."blackUsername" = ${username}))) AS puzzles`;
    if (!row) throw new Error('Dashboard summary query returned no aggregate row');
    return row;
  }
}
