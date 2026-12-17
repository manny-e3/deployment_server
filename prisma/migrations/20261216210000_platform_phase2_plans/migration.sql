-- AlterTable
ALTER TABLE `Organization` ADD COLUMN `limits` JSON NULL,
    ADD COLUMN `plan` ENUM('FREE', 'TRIAL', 'PRO', 'ENTERPRISE') NOT NULL DEFAULT 'TRIAL',
    ADD COLUMN `suspendedAt` DATETIME(3) NULL,
    ADD COLUMN `suspendedReason` VARCHAR(500) NULL,
    ADD COLUMN `trialEndsAt` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `UsageSnapshot` (
    `id` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `day` DATE NOT NULL,
    `members` INTEGER NOT NULL,
    `projects` INTEGER NOT NULL,
    `servers` INTEGER NOT NULL,
    `deploys` INTEGER NOT NULL,
    `deploysFailed` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `UsageSnapshot_organizationId_day_key`(`organizationId`, `day`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `UsageSnapshot` ADD CONSTRAINT `UsageSnapshot_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill: workspaces that existed before plans keep working exactly as before (no limits).
UPDATE `Organization` SET `plan` = 'ENTERPRISE';

-- Backfill: suspended workspaces get a suspension time (the reason is unknown).
UPDATE `Organization` SET `suspendedAt` = `updatedAt` WHERE `isActive` = false;
