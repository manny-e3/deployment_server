-- CreateTable
CREATE TABLE `AnalyticsSession` (
    `id` VARCHAR(40) NOT NULL,
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastSeenAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `landingPath` VARCHAR(500) NOT NULL,
    `referrerHost` VARCHAR(255) NULL,
    `referrerPath` VARCHAR(500) NULL,
    `channel` ENUM('SEARCH', 'SOCIAL', 'CAMPAIGN', 'REFERRAL', 'DIRECT') NOT NULL,
    `source` VARCHAR(100) NULL,
    `medium` VARCHAR(100) NULL,
    `campaign` VARCHAR(191) NULL,
    `ip` VARCHAR(45) NULL,
    `country` VARCHAR(2) NULL,
    `region` VARCHAR(100) NULL,
    `city` VARCHAR(100) NULL,
    `deviceType` VARCHAR(16) NULL,
    `browser` VARCHAR(40) NULL,
    `os` VARCHAR(40) NULL,
    `language` VARCHAR(16) NULL,
    `screen` VARCHAR(16) NULL,
    `pageViews` INTEGER NOT NULL DEFAULT 0,

    INDEX `AnalyticsSession_startedAt_idx`(`startedAt`),
    INDEX `AnalyticsSession_channel_startedAt_idx`(`channel`, `startedAt`),
    INDEX `AnalyticsSession_country_startedAt_idx`(`country`, `startedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AnalyticsPageView` (
    `id` VARCHAR(191) NOT NULL,
    `sessionId` VARCHAR(40) NOT NULL,
    `path` VARCHAR(500) NOT NULL,
    `title` VARCHAR(300) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AnalyticsPageView_createdAt_idx`(`createdAt`),
    INDEX `AnalyticsPageView_path_createdAt_idx`(`path`, `createdAt`),
    INDEX `AnalyticsPageView_sessionId_createdAt_idx`(`sessionId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `AnalyticsPageView` ADD CONSTRAINT `AnalyticsPageView_sessionId_fkey` FOREIGN KEY (`sessionId`) REFERENCES `AnalyticsSession`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
