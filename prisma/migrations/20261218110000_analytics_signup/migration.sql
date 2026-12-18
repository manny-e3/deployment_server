-- Website analytics: visits that ended in a sign-up (the time only, not who).
ALTER TABLE `AnalyticsSession` ADD COLUMN `signedUpAt` DATETIME(3) NULL;
