DELETE FROM candles
WHERE ts > 100000000000
  AND EXISTS (
    SELECT 1 FROM candles AS twin
    WHERE twin.symbol = candles.symbol
      AND twin.period = candles.period
      AND twin.ts = candles.ts / 1000
  );
--> statement-breakpoint
UPDATE candles SET ts = ts / 1000 WHERE ts > 100000000000;
--> statement-breakpoint
DELETE FROM intraday_points
WHERE ts > 100000000000
  AND EXISTS (
    SELECT 1 FROM intraday_points AS twin
    WHERE twin.symbol = intraday_points.symbol
      AND twin.ts = intraday_points.ts / 1000
  );
--> statement-breakpoint
UPDATE intraday_points SET ts = ts / 1000 WHERE ts > 100000000000;
--> statement-breakpoint
UPDATE quotes SET quote_ts = quote_ts / 1000 WHERE quote_ts > 100000000000;
