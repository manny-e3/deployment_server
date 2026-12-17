-- AlterTable
ALTER TABLE `User` ADD COLUMN `mfaEnabled` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `mfaEnabledAt` DATETIME(3) NULL,
    ADD COLUMN `mfaLastUsedStep` INTEGER NULL,
    ADD COLUMN `mfaPendingSecretEnc` TEXT NULL,
    ADD COLUMN `mfaRecoveryCodes` JSON NULL,
    ADD COLUMN `mfaSecretEnc` TEXT NULL,
    ADD COLUMN `platformRole` ENUM('READONLY', 'SUPPORT', 'OWNER') NULL;

-- AlterTable
ALTER TABLE `AuditLog` ADD COLUMN `actorType` ENUM('USER', 'API_TOKEN', 'SYSTEM') NOT NULL DEFAULT 'USER',
    ADD COLUMN `isPlatformAction` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `organizationId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `PlatformNote` (
    `id` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `authorId` VARCHAR(191) NULL,
    `body` TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `PlatformNote_organizationId_createdAt_idx`(`organizationId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `AuditLog_organizationId_createdAt_idx` ON `AuditLog`(`organizationId`, `createdAt`);

-- CreateIndex
CREATE INDEX `AuditLog_action_createdAt_idx` ON `AuditLog`(`action`, `createdAt`);

-- AddForeignKey
ALTER TABLE `AuditLog` ADD CONSTRAINT `AuditLog_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PlatformNote` ADD CONSTRAINT `PlatformNote_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PlatformNote` ADD CONSTRAINT `PlatformNote_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;


-- ---- Backfill ----

-- Existing super admins become platform owners.
UPDATE `User` SET `platformRole` = 'OWNER' WHERE `isSuperAdmin` = true;

-- Audit entries belong to the acting user's workspace...
UPDATE `AuditLog` a JOIN `User` u ON a.`userId` = u.`id`
SET a.`organizationId` = u.`organizationId`
WHERE a.`organizationId` IS NULL;

-- ...entries without a user (webhooks, the worker) to the deployment's workspace...
UPDATE `AuditLog` a
JOIN `Deployment` d ON a.`entity` = 'deployment' AND a.`entityId` = d.`id`
JOIN `Target` t ON d.`targetId` = t.`id`
JOIN `Project` p ON t.`projectId` = p.`id`
SET a.`organizationId` = p.`organizationId`
WHERE a.`organizationId` IS NULL;

UPDATE `AuditLog` SET `actorType` = 'SYSTEM' WHERE `userId` IS NULL;
UPDATE `AuditLog` SET `actorType` = 'API_TOKEN' WHERE JSON_EXTRACT(`details`, '$.apiTokenId') IS NOT NULL;

-- ...and platform actions to the workspace (or user's workspace) they acted on.
UPDATE `AuditLog` SET `isPlatformAction` = true WHERE `action` LIKE 'platform.%';

UPDATE `AuditLog` a JOIN `Organization` o ON a.`entity` = 'organization' AND a.`entityId` = o.`id`
SET a.`organizationId` = o.`id`
WHERE a.`isPlatformAction` = true;

UPDATE `AuditLog` a JOIN `User` u ON a.`entity` = 'user' AND a.`entityId` = u.`id`
SET a.`organizationId` = u.`organizationId`
WHERE a.`isPlatformAction` = true;
