BEGIN;

-- Prevent archive writes between the duplicate check, backfill, and trigger installation.
LOCK TABLE "Game" IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
    conflict_url text;
    conflict_ids uuid[];
BEGIN
    SELECT "sourceUrl", array_agg("id" ORDER BY "id")
    INTO conflict_url, conflict_ids
    FROM "Game"
    WHERE "provider" = 'chess.com'
    GROUP BY "sourceUrl"
    HAVING count(*) > 1
    ORDER BY "sourceUrl"
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'Cannot add Chess.com game aliases: duplicate canonical URL %', conflict_url
            USING DETAIL = format('Conflicting Game IDs: %s', conflict_ids),
                  HINT = 'Review the affected games and linked analyses. Resolve only after approval, then retry the migration. See README.';
    END IF;
END $$;

CREATE TABLE "ChessComGameUrl" (
    "url" TEXT NOT NULL,
    "gameId" UUID NOT NULL,
    CONSTRAINT "ChessComGameUrl_pkey" PRIMARY KEY ("url"),
    CONSTRAINT "ChessComGameUrl_gameId_fkey" FOREIGN KEY ("gameId") REFERENCES "Game"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ChessComGameUrl_gameId_idx" ON "ChessComGameUrl"("gameId");

INSERT INTO "ChessComGameUrl" ("url", "gameId")
SELECT "sourceUrl", "id" FROM "Game" WHERE "provider" = 'chess.com';

-- Register primary URLs even when the game is created outside the importer.
CREATE FUNCTION register_chesscom_game_url() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF OLD."provider" = 'chess.com' AND NEW."provider" <> OLD."provider" THEN
            RAISE EXCEPTION 'Cannot change the provider of an existing Chess.com game';
        END IF;
    END IF;
    IF NEW."provider" = 'chess.com' THEN
        INSERT INTO "ChessComGameUrl" ("url", "gameId")
        VALUES (NEW."sourceUrl", NEW."id")
        ON CONFLICT ("url") DO NOTHING;

        IF NOT FOUND AND NOT EXISTS (
            SELECT 1 FROM "ChessComGameUrl" WHERE "url" = NEW."sourceUrl" AND "gameId" = NEW."id"
        ) THEN
            RAISE unique_violation USING
                MESSAGE = 'Chess.com game URL belongs to another Game',
                CONSTRAINT = 'ChessComGameUrl_pkey';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER "Game_register_chesscom_url"
AFTER INSERT OR UPDATE OF "provider", "sourceUrl" ON "Game"
FOR EACH ROW EXECUTE FUNCTION register_chesscom_game_url();

COMMIT;
